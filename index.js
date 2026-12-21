const express = require("express");
const admin = require("firebase-admin");
const OpenAI = require("openai");
const multer = require("multer");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const ffmpegPath = require("ffmpeg-static");

const app = express();

app.use(express.json({ limit: "2mb" }));

// Firebase Admin
const serviceAccount = JSON.parse(
  process.env.FIREBASE_SERVICE_ACCOUNT
);

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
  databaseURL:
    "https://funchat-a1250-default-rtdb.asia-southeast1.firebasedatabase.app/"
});

const db = admin.database();

// OpenAI moderation
const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY
});

// Cloudinary credentials
const CLOUD_NAME = "a5va7jaw";
const CLOUD_API_KEY = process.env.CLOUDINARY_API_KEY;
const CLOUD_API_SECRET = process.env.CLOUDINARY_API_SECRET;

// Upload limits
const MAX_FILE_SIZE = 15 * 1024 * 1024;
const MAX_VIDEO_SECONDS = 60;
const MAX_VIDEO_FRAMES = 5;

// Multer
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_FILE_SIZE,
    files: 1
  }
});

app.get("/", (req, res) => {
  res.send("FunChat Server is running");
});

// Verify Firebase user
async function verifyUser(req) {
  const header = req.headers.authorization || "";

  if (!header.startsWith("Bearer ")) {
    throw new Error("Authentication token missing");
  }

  return await admin.auth().verifyIdToken(
    header.substring(7)
  );
}

// Authentication middleware
async function requireAuth(req, res, next) {
  try {
    req.user = await verifyUser(req);
    next();
  } catch (error) {
    res.status(401).json({
      success: false,
      error: "Please login again."
    });
  }
}

// Validate Cloudinary URL
function validCloudinaryUrl(url) {
  if (typeof url !== "string") return false;

  try {
    const parsed = new URL(url);

    return (
      parsed.protocol === "https:" &&
      parsed.hostname === "res.cloudinary.com" &&
      parsed.pathname.startsWith("/" + CLOUD_NAME + "/")
    );
  } catch (e) {
    return false;
  }
}

// Check accepted friendship
async function areFriends(uid1, uid2) {
  if (uid1 === uid2) return true;

  const first = await db
    .ref("friends/" + uid1 + "/" + uid2)
    .once("value");

  const second = await db
    .ref("friends/" + uid2 + "/" + uid1)
    .once("value");

  return first.exists() && second.exists();
}

// Check required server configuration
function checkModerationConfig() {
  if (!process.env.OPENAI_API_KEY) {
    throw new Error("AI moderation is not configured.");
  }

  if (!CLOUD_API_KEY || !CLOUD_API_SECRET) {
    throw new Error("Cloudinary server credentials are missing.");
  }

  if (!ffmpegPath) {
    throw new Error("Video processing is unavailable.");
  }
}

// OpenAI text and image moderation
async function moderateContent(caption, imageBuffers) {
  checkModerationConfig();

  const input = [];

  if (caption && caption.trim()) {
    input.push({
      type: "text",
      text: caption.trim()
    });
  }

  for (const imageBuffer of imageBuffers || []) {
    input.push({
      type: "image_url",
      image_url: {
        url:
          "data:image/jpeg;base64," +
          imageBuffer.toString("base64")
      }
    });
  }

  if (input.length === 0) {
    return;
  }

  const result = await openai.moderations.create({
    model: "omni-moderation-latest",
    input: input
  });

  const moderation = result.results &&
    result.results[0];

  if (!moderation) {
    throw new Error("AI moderation returned no result.");
  }

  if (moderation.flagged) {
    throw new Error(
      "This content is not allowed on FunChat."
    );
  }
}

// Run FFmpeg and collect output
function runProcess(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args);

    const stdout = [];
    const stderr = [];

    child.stdout.on("data", data => stdout.push(data));
    child.stderr.on("data", data => stderr.push(data));

    child.on("error", reject);

    child.on("close", code => {
      resolve({
        code: code,
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr).toString("utf8")
      });
    });
  });
}

// Extract video duration
async function getVideoDuration(filePath) {
  const result = await runProcess(
    ffmpegPath,
    ["-i", filePath]
  );

  const match = result.stderr.match(
    /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/
  );

  if (!match) {
    throw new Error("Unable to read video duration.");
  }

  const duration =
    Number(match[1]) * 3600 +
    Number(match[2]) * 60 +
    Number(match[3]);

  if (
    !Number.isFinite(duration) ||
    duration <= 0 ||
    duration > MAX_VIDEO_SECONDS
  ) {
    throw new Error(
      "Video must be 60 seconds or shorter."
    );
  }

  return duration;
}

// Extract selected frames from video
async function extractVideoFrames(videoBuffer) {
  const tempFile = path.join(
    os.tmpdir(),
    "funchat_" + crypto.randomUUID() + ".mp4"
  );

  try {
    fs.writeFileSync(tempFile, videoBuffer);

    const duration = await getVideoDuration(tempFile);

    const frames = [];

    for (let i = 0; i < MAX_VIDEO_FRAMES; i++) {
      const seconds =
        duration * ((i + 0.5) / MAX_VIDEO_FRAMES);

      const result = await runProcess(
        ffmpegPath,
        [
          "-ss", String(seconds),
          "-i", tempFile,
          "-frames:v", "1",
          "-vf", "scale=512:-2",
          "-f", "image2pipe",
          "-vcodec", "mjpeg",
          "pipe:1"
        ]
      );

      if (
        result.code !== 0 ||
        !result.stdout ||
        result.stdout.length === 0
      ) {
        throw new Error(
          "Unable to extract video frames."
        );
      }

      frames.push(result.stdout);
    }

    return frames;

  } finally {
    try {
      if (fs.existsSync(tempFile)) {
        fs.unlinkSync(tempFile);
      }
    } catch (ignored) {}
  }
}

// Validate basic media file signatures
function validateMediaFile(file, mediaType) {
  if (!file || !file.buffer) {
    throw new Error("Media file is missing.");
  }

  const b = file.buffer;

  if (mediaType === "image") {
    const jpeg =
      b.length >= 3 &&
      b[0] === 0xff &&
      b[1] === 0xd8 &&
      b[2] === 0xff;

    const png =
      b.length >= 8 &&
      b[0] === 0x89 &&
      b[1] === 0x50 &&
      b[2] === 0x4e &&
      b[3] === 0x47;

    const webp =
      b.length >= 12 &&
      b.toString("ascii", 0, 4) === "RIFF" &&
      b.toString("ascii", 8, 12) === "WEBP";

    if (!jpeg && !png && !webp) {
      throw new Error("Invalid image file.");
    }

  } else if (mediaType === "video") {
    const mp4 =
      b.length >= 12 &&
      b.toString("ascii", 4, 8) === "ftyp";

    const webm =
      b.length >= 4 &&
      b[0] === 0x1a &&
      b[1] === 0x45 &&
      b[2] === 0xdf &&
      b[3] === 0xa3;

    if (!mp4 && !webm) {
      throw new Error("Invalid video file.");
    }

  } else {
    throw new Error("Unsupported media type.");
  }
}

// Create Cloudinary signature
function createCloudinarySignature(params) {
  const keys = Object.keys(params).sort();

  const signString = keys
    .map(key => key + "=" + params[key])
    .join("&");

  return crypto
    .createHash("sha1")
    .update(signString + CLOUD_API_SECRET)
    .digest("hex");
}

// Upload approved media to Cloudinary
async function uploadToCloudinary(file, mediaType) {
  checkModerationConfig();

  const resourceType =
    mediaType === "video" ? "video" : "image";

  const timestamp = Math.floor(Date.now() / 1000);

  const params = {
    folder: "funchat",
    timestamp: timestamp
  };

  const signature =
    createCloudinarySignature(params);

  const form = new FormData();

  form.append(
    "file",
    new Blob([file.buffer], {
      type: file.mimetype || "application/octet-stream"
    }),
    file.originalname || "funchat_media"
  );

  form.append("api_key", CLOUD_API_KEY);
  form.append("timestamp", String(timestamp));
  form.append("folder", "funchat");
  form.append("signature", signature);

  const response = await fetch(
    "https://api.cloudinary.com/v1_1/" +
      CLOUD_NAME + "/" + resourceType + "/upload",
    {
      method: "POST",
      body: form
    }
  );

  const data = await response.json();

  if (!response.ok || !data.secure_url) {
    console.error("Cloudinary upload error:", data);

    throw new Error("Cloudinary upload failed.");
  }

  if (!validCloudinaryUrl(data.secure_url)) {
    throw new Error("Invalid Cloudinary response.");
  }

  return data.secure_url;
}

// Create and save one-time moderation approval
async function createModerationApproval(uid, mediaUrl, mediaType) {
  const token = crypto.randomUUID();

  const approval = {
    mediaUrl: mediaUrl,
    mediaType: mediaType,
    expiresAt: Date.now() + (30 * 60 * 1000)
  };

  await db
    .ref("moderationApprovals/" + uid + "/" + token)
    .set(approval);

  return token;
}

async function consumeModerationApprovals(
  uid,
  mediaUrls,
  mediaTypes,
  approvalTokens
) {
  const approvalsRef = db.ref(
    "moderationApprovals/" + uid
  );

  const result = await approvalsRef.transaction(
    (current) => {
      if (!current) return;

      const now = Date.now();

      for (let i = 0; i < approvalTokens.length; i++) {
        const token = approvalTokens[i];
        const approval = current[token];

        if (
          !approval ||
          approval.expiresAt <= now ||
          approval.mediaUrl !== mediaUrls[i] ||
          approval.mediaType !== mediaTypes[i]
        ) {
          return;
        }
      }

      // Consume all tokens together
      for (const token of approvalTokens) {
        delete current[token];
      }

      return current;
    },
    undefined,
    false
  );

  return result.committed;
}

// Moderate first, upload second
app.post(
  "/moderate-upload",
  requireAuth,
  upload.single("file"),
  async (req, res) => {
    try {
      const mediaType = String(
        req.body.mediaType || ""
      ).toLowerCase();

      const caption = String(
        req.body.caption || ""
      );

      if (caption.length > 2000) {
        return res.status(400).json({
          success: false,
          error: "Caption is too long."
        });
      }

      validateMediaFile(req.file, mediaType);

      let frames = [];

      if (mediaType === "image") {
        frames = [req.file.buffer];
      } else {
        frames = await extractVideoFrames(
          req.file.buffer
        );
      }

      // No upload before successful moderation
      await moderateContent(caption, frames);

      const secureUrl = await uploadToCloudinary(
        req.file,
        mediaType
      );

      const approvalToken = await createModerationApproval(
        req.user.uid,
        secureUrl,
        mediaType
      );

      return res.json({
        success: true,
        approved: true,
        mediaUrl: secureUrl,
        mediaType: mediaType,
        approvalToken: approvalToken
      });

    } catch (error) {
      console.error("Moderation/upload error:", error);

      return res.status(400).json({
        success: false,
        approved: false,
        error:
          error.message ||
          "Safety check or upload failed."
      });
    }
  }
);

// Publish approved post into the existing feedPosts path
app.post(
  "/publish-feed-post",
  requireAuth,
  async (req, res) => {
    try {
      const uid = req.user.uid;

      const mediaUrls = req.body.mediaUrls;
      const mediaTypes = req.body.mediaTypes;

      const caption = String(
        req.body.caption || ""
      );

      const fantasyFlag =
        req.body.isFantasy === true;

      const thumbnailUrl = String(
        req.body.thumbnailUrl || ""
      );
      const thumbnailApprovalToken = String(
        req.body.thumbnailApprovalToken || ""
      );

      if (
        !Array.isArray(mediaUrls) ||
        !Array.isArray(mediaTypes) ||
        !Array.isArray(req.body.approvalTokens) ||
        mediaUrls.length === 0 ||
        mediaUrls.length !== mediaTypes.length ||
        mediaUrls.length !== req.body.approvalTokens.length ||
        mediaUrls.length > 10
      ) {
        return res.status(400).json({
          success: false,
          error: "Invalid post media or approval tokens."
        });
      }

      const approvalTokens = req.body.approvalTokens;

      for (const token of approvalTokens) {
        if (
          typeof token !== "string" ||
          !/^[0-9a-f-]{36}$/i.test(token)
        ) {
          return res.status(400).json({
            success: false,
            error: "Invalid moderation approval."
          });
        }
      }

      if (caption.length > 2000) {
        return res.status(400).json({
          success: false,
          error: "Caption is too long."
        });
      }

      const now = Date.now();

      for (let i = 0; i < mediaUrls.length; i++) {
        if (!validCloudinaryUrl(mediaUrls[i])) {
          throw new Error("Invalid media URL.");
        }

        if (
          mediaTypes[i] !== "image" &&
          mediaTypes[i] !== "video"
        ) {
          throw new Error("Invalid media type.");
        }
      }

      let thumbRef = null;
      if (thumbnailUrl) {
        if (!validCloudinaryUrl(thumbnailUrl)) {
          throw new Error("Invalid thumbnail URL.");
        }

        if (
          typeof thumbnailApprovalToken !== "string" ||
          !/^[0-9a-f-]{36}$/i.test(thumbnailApprovalToken)
        ) {
          return res.status(400).json({
            success: false,
            error: "Invalid thumbnail approval token."
          });
        }

        thumbRef = db.ref("moderationApprovals/" + uid + "/" + thumbnailApprovalToken);
        const thumbSnap = await thumbRef.once("value");
        const thumbApproval = thumbSnap.val();

        if (
          !thumbApproval ||
          thumbApproval.mediaUrl !== thumbnailUrl ||
          thumbApproval.mediaType !== "image" ||
          Number(thumbApproval.expiresAt || 0) < now
        ) {
          throw new Error("Invalid or expired thumbnail approval.");
        }
      }

      // Check caption again before publishing
      await moderateContent(caption, []);

      // Consume one-time moderation approvals
      const tokensConsumed = await consumeModerationApprovals(
        uid,
        mediaUrls,
        mediaTypes,
        approvalTokens
      );

      if (!tokensConsumed) {
        return res.status(403).json({
          success: false,
          error: "Media approval is invalid, expired, or already used. Please upload again."
        });
      }

      const profileSnapshot = await db
        .ref("publicProfiles/" + uid)
        .once("value");

      const profile = profileSnapshot.val() || {};

      const postRef = db.ref("feedPosts").push();
      const postId = postRef.key;
      const createdAt = Date.now();

      const items = [];

      for (let i = 0; i < mediaUrls.length; i++) {
        items.push({
          url: mediaUrls[i],
          mediaUrl: mediaUrls[i],
          type: mediaTypes[i],
          mediaType: mediaTypes[i]
        });
      }

      const post = {
        postId: postId,
        uid: uid,
        fullName: profile.fullName || "FunChat User",
        username: profile.username || "",
        profilePhotoUrl: profile.profilePhotoUrl || "",
        mediaUrl: mediaUrls[0],
        mediaType: mediaTypes[0],
        mediaUrls: mediaUrls,
        mediaTypes: mediaTypes,
        mediaItems: items,
        caption: caption,
        isFantasy: fantasyFlag,
        fantasy: fantasyFlag,
        category: fantasyFlag ? "fantasy" : "",
        createdAt: createdAt
      };

      if (thumbnailUrl) {
        post.thumbnailUrl = thumbnailUrl;
      }

      await postRef.set(post);

      // Consume thumbnail approval after successful publish
      if (thumbRef) {
        try {
          await thumbRef.remove();
        } catch (ignored) {}
      }

      return res.json({
        success: true,
        postId: postId,
        post: post
      });

    } catch (error) {
      console.error("Publish feed post error:", error);

      return res.status(400).json({
        success: false,
        error: error.message ||
          "Unable to publish post."
      });
    }
  }
);

// Send incoming call notification
app.post("/send-incoming-call", async (req, res) => {
  try {
    const {
      callId,
      callerUid,
      callerName,
      callType,
      receiverUid
    } = req.body;

    if (!callId || !callerUid || !receiverUid) {
      return res.status(400).json({
        error: "Missing call details"
      });
    }

    const snapshot = await db
      .ref("userFcmTokens/" + receiverUid)
      .once("value");

    const tokenData = snapshot.val();
    const token = tokenData ? tokenData.token : null;

    if (!token) {
      return res.status(404).json({
        error: "Receiver FCM token not found"
      });
    }

    const message = {
      token: token,
      data: {
        type: "incoming_call",
        callId: String(callId),
        callerUid: String(callerUid),
        callerName: String(callerName || "FunChat User"),
        callType: String(callType || "voice")
      },
      android: {
        priority: "high"
      }
    };

    const messageId = await admin.messaging().send(message);

    await db.ref("activeCalls/" + callId).set({
      receiverUid: String(receiverUid)
    });

    res.json({
      success: true,
      messageId: messageId
    });

  } catch (error) {
    console.error("Incoming call error:", error);

    res.status(500).json({
      error: error.message
    });
  }
});

// Notify receiver when caller ends call
app.post("/send-call-ended", async (req, res) => {
  try {
    const { callId } = req.body;

    if (!callId) {
      return res.status(400).json({
        error: "Missing callId"
      });
    }

    const callSnapshot = await db
      .ref("activeCalls/" + callId)
      .once("value");

    const callData = callSnapshot.val();

    if (!callData || !callData.receiverUid) {
      return res.status(404).json({
        error: "Active call or receiver not found"
      });
    }

    const receiverUid = callData.receiverUid;

    const tokenSnapshot = await db
      .ref("userFcmTokens/" + receiverUid)
      .once("value");

    const tokenData = tokenSnapshot.val();
    const token = tokenData ? tokenData.token : null;

    if (!token) {
      return res.status(404).json({
        error: "Receiver FCM token not found"
      });
    }

    const message = {
      token: token,
      data: {
        type: "call_ended",
        callId: String(callId)
      },
      android: {
        priority: "high"
      }
    };

    const messageId = await admin.messaging().send(message);

    await db.ref("activeCalls/" + callId).remove();

    res.json({
      success: true,
      messageId: messageId
    });

  } catch (error) {
    console.error("Call ended notification error:", error);

    res.status(500).json({
      error: error.message
    });
  }
});

// Legacy endpoint disabled to prevent unmoderated publishing
app.post("/create-post", requireAuth, (req, res) => {
  res.status(410).json({
    success: false,
    error: "Please use the moderated FunChat publishing system."
  });
});

// Get only the logged-in user's feed
app.get("/get-feed", async (req, res) => {
  try {
    const user = await verifyUser(req);

    const snapshot = await db
      .ref("userFeeds/" + user.uid)
      .orderByChild("createdAt")
      .limitToLast(50)
      .once("value");

    const posts = [];

    snapshot.forEach(child => {
      posts.push(child.val());
    });

    posts.sort((a, b) => b.createdAt - a.createdAt);

    res.json({
      success: true,
      posts: posts
    });

  } catch (error) {
    console.error("Get feed error:", error);

    res.status(401).json({
      error: error.message
    });
  }
});

// Update profile photo
app.post("/update-profile-photo", async (req, res) => {
  try {
    const user = await verifyUser(req);
    const uid = user.uid;

    const { profilePhotoUrl } = req.body;

    if (!validCloudinaryUrl(profilePhotoUrl)) {
      return res.status(400).json({
        error: "Invalid Cloudinary profile photo URL"
      });
    }

    const profileSnapshot = await db
      .ref("publicProfiles/" + uid)
      .once("value");

    if (!profileSnapshot.exists()) {
      return res.status(404).json({
        error: "Public profile not found"
      });
    }

    const updatedAt = Date.now();

    const updates = {};

    updates["publicProfiles/" + uid + "/profilePhotoUrl"] =
      profilePhotoUrl;

    updates["publicProfiles/" + uid + "/profilePhotoUploaded"] =
      true;

    updates["publicProfiles/" + uid + "/updatedAt"] =
      updatedAt;

    updates["users/" + uid + "/profilePhotoUrl"] =
      profilePhotoUrl;

    updates["users/" + uid + "/profilePhotoUploaded"] =
      true;

    updates["users/" + uid + "/updatedAt"] =
      updatedAt;

    await db.ref().update(updates);

    console.log("PROFILE PHOTO SAVED:", {
      uid: uid,
      updatedAt: updatedAt
    });

    res.json({
      success: true,
      uid: uid,
      profilePhotoUrl: profilePhotoUrl
    });

  } catch (error) {
    console.error("Profile photo error:", error);

    res.status(500).json({
      error: error.message
    });
  }
});

// Upload error handler
app.use((error, req, res, next) => {
  console.error("Server request error:", error);

  res.status(400).json({
    success: false,
    error:
      error.message ||
      "Request failed."
  });
});

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log("FunChat Server running on port " + PORT);
  console.log("AI moderation route enabled");
  console.log("Cloudinary server upload enabled");
});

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

// In-memory moderation approval store
const moderationApprovals = new Map();

// Periodic cleanup for expired in-memory approvals
setInterval(() => {
  const now = Date.now();
  for (const [token, approval] of moderationApprovals.entries()) {
    if (!approval || approval.expiresAt <= now) {
      moderationApprovals.delete(token);
    }
  }
}, 5 * 60 * 1000);

// Multer
const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: MAX_FILE_SIZE,
        files: 1,
        fields: 2,
        fieldSize: 64 * 1024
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
  console.log("AUTH REQUEST:", req.method, req.path);

  try {
    req.user = await verifyUser(req);

    console.log("AUTH SUCCESS:", req.path, req.user.uid);

    next();

  } catch (error) {
    console.error("AUTH FAILED:", req.path, error.message);

    res.status(401).json({
      success: false,
      error: "Please login again."
    });
  }
}

// Common FCM push notification helper (call, message, friend_request, friend_accepted, like, comment, reply)
async function sendPushNotification(targetUid, dataPayload, priority = "high") {
  const cleanTargetUid = String(targetUid || "").trim();
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(cleanTargetUid)) {
    throw new Error("Invalid target user ID.");
  }

  const tokenSnap = await db
    .ref("userFcmTokens/" + cleanTargetUid + "/token")
    .once("value");

  const fcmToken = tokenSnap.val();
  if (!fcmToken) {
    return { sent: false, reason: "Receiver has no FCM token" };
  }

  const stringData = {};
  for (const [key, value] of Object.entries(dataPayload || {})) {
    if (value !== undefined && value !== null) {
      stringData[key] = String(value);
    }
  }

  const messageId = await admin.messaging().send({
    token: fcmToken,
    data: stringData,
    android: { priority: priority }
  });

  return { sent: true, messageId };
}

// Common social notification guard (self-check + block check + sender name)
async function prepareSocialNotification(senderUid, targetUid, fallbackBody) {
  const cleanTargetUid = String(targetUid || "").trim();
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(cleanTargetUid)) {
    return { ok: false, status: 400, error: "Invalid target user ID." };
  }

  if (senderUid === cleanTargetUid) {
    return { ok: true, skip: true, reason: "Self action" };
  }

  const [blockSnap, reverseBlockSnap, senderSnap] = await Promise.all([
    db.ref("blockedUsers/" + cleanTargetUid + "/" + senderUid).once("value"),
    db.ref("blockedUsers/" + senderUid + "/" + cleanTargetUid).once("value"),
    db.ref("publicProfiles/" + senderUid).once("value")
  ]);

  const isBlocked =
    (blockSnap.exists() && blockSnap.val() && blockSnap.val().blocked === true) ||
    (reverseBlockSnap.exists() && reverseBlockSnap.val() && reverseBlockSnap.val().blocked === true);

  if (isBlocked) {
    return { ok: false, status: 403, error: "Notification blocked." };
  }

  const sender = senderSnap.val() || {};
  const senderName = String(sender.fullName || sender.username || "Someone").substring(0, 80);

  return {
    ok: true,
    skip: false,
    targetUid: cleanTargetUid,
    senderName: senderName,
    body: fallbackBody(senderName)
  };
}

// Secure block user
app.post("/block-user", requireAuth, async (req, res) => {
  try {
    const currentUid = req.user.uid;
    const targetUid = String(req.body.targetUid || "").trim();

    if (!targetUid) {
      return res.status(400).json({
        success: false,
        error: "Target user ID is required."
      });
    }

    if (currentUid === targetUid) {
      return res.status(400).json({
        success: false,
        error: "You cannot block yourself."
      });
    }

    await admin.auth().getUser(targetUid);

    const now = Date.now();

    const blockData = {
      blocked: true,
      blockedUid: targetUid,
      updatedAt: now
    };

    const reverseData = {
      blocked: true,
      blockedByUid: currentUid,
      updatedAt: now
    };

    const updates = {};

    updates[`blockedUsers/${currentUid}/${targetUid}`] = blockData;
    updates[`users/${currentUid}/blockedUsers/${targetUid}`] = blockData;
    updates[`users/${targetUid}/blockedBy/${currentUid}`] = reverseData;

    await db.ref().update(updates);

    return res.json({
      success: true,
      message: "User blocked successfully."
    });

  } catch (error) {
    console.error("Block user error:", error.message);

    return res.status(500).json({
      success: false,
      error: "Unable to block user."
    });
  }
});

// Secure unblock user
app.post("/unblock-user", requireAuth, async (req, res) => {
  try {
    const currentUid = req.user.uid;
    const targetUid = String(req.body.targetUid || "").trim();

    if (!targetUid) {
      return res.status(400).json({
        success: false,
        error: "Target user ID is required."
      });
    }

    if (currentUid === targetUid) {
      return res.status(400).json({
        success: false,
        error: "Invalid target user."
      });
    }

    const updates = {};

    updates[`blockedUsers/${currentUid}/${targetUid}`] = null;
    updates[`users/${currentUid}/blockedUsers/${targetUid}`] = null;
    updates[`users/${targetUid}/blockedBy/${currentUid}`] = null;

    await db.ref().update(updates);

    return res.json({
      success: true,
      message: "User unblocked successfully."
    });

  } catch (error) {
    console.error("Unblock user error:", error.message);

    return res.status(500).json({
      success: false,
      error: "Unable to unblock user."
    });
  }
});

// Secure block status check
app.post("/check-block-status", requireAuth, async (req, res) => {
  try {
    const currentUid = req.user.uid;
    const otherUid = String(req.body.otherUid || "").trim();

    if (!otherUid) {
      return res.status(400).json({
        success: false,
        error: "Target user ID is required."
      });
    }

    if (currentUid === otherUid) {
      return res.status(400).json({
        success: false,
        error: "Invalid target user."
      });
    }

    const [myBlockSnap, myUserBlockSnap, otherBlockSnap] =
      await Promise.all([
        db.ref(`blockedUsers/${currentUid}/${otherUid}`).once("value"),
        db.ref(`users/${currentUid}/blockedUsers/${otherUid}`).once("value"),
        db.ref(`blockedUsers/${otherUid}/${currentUid}`).once("value")
      ]);

    const isActive = (value) => {
      return value !== null &&
             typeof value === "object" &&
             value.blocked === true;
    };

    const blockedByMe =
      isActive(myBlockSnap.val()) ||
      isActive(myUserBlockSnap.val());

    const blockedByOther =
      isActive(otherBlockSnap.val());

    return res.json({
      success: true,
      blockedByMe: blockedByMe,
      blockedByOther: blockedByOther
    });

  } catch (error) {
    console.error("Check block status error:", error.message);

    return res.status(500).json({
      success: false,
      error: "Unable to check block status."
    });
  }
});

// Validate Cloudinary URL
function validCloudinaryUrl(url) {
  if (typeof url !== "string") return false;

  try {
    const parsed = new URL(url);

    return (
      parsed.protocol === "https:" &&
      parsed.hostname === "res.cloudinary.com" &&
      parsed.port === "" &&
      parsed.username === "" &&
      parsed.password === "" &&
      parsed.search === "" &&
      parsed.hash === "" &&
      /^\/a5va7jaw\/(image|video)\/upload\/.+/.test(
        parsed.pathname
      )
    );
  } catch (error) {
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

// Detect image MIME type from buffer magic bytes
function detectImageMimeType(buffer) {
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
    return "image/jpeg";
  }

  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return "image/png";
  }

  if (
    buffer.length >= 12 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "image/webp";
  }

  throw new Error("Unsupported image format.");
}

// OpenAI text and per-frame image moderation
async function moderateContent(caption, imageBuffers) {
    checkModerationConfig();

    if (caption && caption.trim()) {
        const textResult = await openai.moderations.create({
            model: "omni-moderation-latest",
            input: caption.trim()
        });

        if (
            !textResult.results ||
            textResult.results.length !== 1 ||
            typeof textResult.results[0].flagged !== "boolean"
        ) {
            throw new Error("AI text moderation response is invalid.");
        }

        if (textResult.results[0].flagged) {
            throw new Error("This content is not allowed on FunChat.");
        }
    }

    for (const imageBuffer of imageBuffers || []) {
        const mimeType = detectImageMimeType(imageBuffer);

        const imageData =
            "data:" + mimeType + ";base64," +
            imageBuffer.toString("base64");

        const imageResult = await openai.moderations.create({
            model: "omni-moderation-latest",
            input: [
                {
                    type: "image_url",
                    image_url: {
                        url: imageData
                    }
                }
            ]
        });

        if (
            !imageResult.results ||
            imageResult.results.length !== 1 ||
            typeof imageResult.results[0].flagged !== "boolean"
        ) {
            throw new Error("AI image moderation response is invalid.");
        }

        if (imageResult.results[0].flagged) {
            throw new Error("This content is not allowed on FunChat.");
        }
    }
}

// Run FFmpeg safely with timeout and output limits
function runProcess(
  command,
  args,
  timeoutMs = 20000,
  maxOutputBytes = 8 * 1024 * 1024
) {
  return new Promise((resolve, reject) => {
    let child;

    try {
      child = spawn(command, args, {
        stdio: ["ignore", "pipe", "pipe"]
      });
    } catch (error) {
      reject(error);
      return;
    }

    const stdout = [];
    const stderr = [];

    let stdoutSize = 0;
    let stderrSize = 0;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;

      settled = true;
      child.kill("SIGKILL");
      reject(new Error("Video processing timed out."));
    }, timeoutMs);

    function fail(error) {
      if (settled) return;

      settled = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      reject(error);
    }

    child.stdout.on("data", data => {
      if (settled) return;

      stdoutSize += data.length;

      if (stdoutSize > maxOutputBytes) {
        fail(new Error("Video processing output is too large."));
        return;
      }

      stdout.push(data);
    });

    child.stderr.on("data", data => {
      if (settled) return;

      stderrSize += data.length;

      if (stderrSize > 1024 * 1024) {
        fail(new Error("Video processing log is too large."));
        return;
      }

      stderr.push(data);
    });

    child.on("error", error => {
      fail(error);
    });

    child.on("close", code => {
      if (settled) return;

      settled = true;
      clearTimeout(timer);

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
    [
      "-nostdin",
      "-hide_banner",
      "-i", filePath
    ],
    15000,
    1024 * 1024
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
  const isWebM =
    videoBuffer.length >= 4 &&
    videoBuffer[0] === 0x1a &&
    videoBuffer[1] === 0x45 &&
    videoBuffer[2] === 0xdf &&
    videoBuffer[3] === 0xa3;

  const extension = isWebM ? ".webm" : ".mp4";

  const tempFile = path.join(
    os.tmpdir(),
    "funchat_" + crypto.randomUUID() + extension
  );

  try {
    fs.writeFileSync(tempFile, videoBuffer, {
      flag: "wx"
    });

    const duration = await getVideoDuration(tempFile);
    const frames = [];

    for (let i = 0; i < MAX_VIDEO_FRAMES; i++) {
      const seconds =
        duration * ((i + 0.5) / MAX_VIDEO_FRAMES);

      const result = await runProcess(
        ffmpegPath,
        [
          "-nostdin",
          "-v", "error",
          "-ss", String(seconds),
          "-i", tempFile,
          "-frames:v", "1",
          "-vf", "scale=512:-2",
          "-f", "image2pipe",
          "-vcodec", "mjpeg",
          "pipe:1"
        ],
        20000,
        4 * 1024 * 1024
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

    if (frames.length !== MAX_VIDEO_FRAMES) {
      throw new Error("Video moderation is incomplete.");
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

// Create one-time moderation approval in memory
async function createModerationApproval(uid, mediaUrl, mediaType) {
  const token = crypto.randomUUID();

  moderationApprovals.set(token, {
    uid: uid,
    mediaUrl: mediaUrl,
    mediaType: mediaType,
    expiresAt: Date.now() + (30 * 60 * 1000)
  });

  return token;
}

// Verify and consume one-time moderation approvals
function consumeModerationApprovals(
  uid,
  mediaUrls,
  mediaTypes,
  approvalTokens
) {
  if (
    !uid ||
    !Array.isArray(mediaUrls) ||
    !Array.isArray(mediaTypes) ||
    !Array.isArray(approvalTokens)
  ) {
    return false;
  }

  if (
    mediaUrls.length === 0 ||
    mediaUrls.length > 10 ||
    mediaUrls.length !== mediaTypes.length ||
    mediaUrls.length !== approvalTokens.length
  ) {
    return false;
  }

  if (
    new Set(approvalTokens).size !== approvalTokens.length
  ) {
    return false;
  }

  const now = Date.now();
  const approvalsToConsume = [];

  for (let i = 0; i < approvalTokens.length; i++) {
    const token = approvalTokens[i];

    if (
      typeof token !== "string" ||
      !/^[0-9a-f-]{36}$/i.test(token)
    ) {
      return false;
    }

    if (
      typeof mediaUrls[i] !== "string" ||
      !validCloudinaryUrl(mediaUrls[i])
    ) {
      return false;
    }

    if (
      mediaTypes[i] !== "image" &&
      mediaTypes[i] !== "video"
    ) {
      return false;
    }

    const approval = moderationApprovals.get(token);

    if (
      !approval ||
      approval.uid !== uid ||
      approval.mediaUrl !== mediaUrls[i] ||
      approval.mediaType !== mediaTypes[i] ||
      !Number.isFinite(approval.expiresAt) ||
      approval.expiresAt <= now
    ) {
      return false;
    }

    approvalsToConsume.push(token);
  }

  for (const token of approvalsToConsume) {
    moderationApprovals.delete(token);
  }

  return true;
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

      if (mediaType !== "image" && mediaType !== "video") {
        return res.status(400).json({
          success: false,
          error: "Unsupported media type."
        });
      }

      const mime = String(req.file?.mimetype || "").toLowerCase();
      if (mediaType === "image" && mime && !mime.startsWith("image/")) {
        return res.status(400).json({
          success: false,
          error: "File type does not match image."
        });
      }
      if (mediaType === "video" && mime && !mime.startsWith("video/")) {
        return res.status(400).json({
          success: false,
          error: "File type does not match video."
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
      const approvalTokens = req.body.approvalTokens;

      const caption = String(
        req.body.caption || ""
      ).trim();

      const fantasyFlag =
        req.body.isFantasy === true;

      const thumbnailUrl = String(
        req.body.thumbnailUrl || ""
      ).trim();
      const thumbnailApprovalToken = String(
        req.body.thumbnailApprovalToken || ""
      ).trim();

      if (
        !Array.isArray(mediaUrls) ||
        !Array.isArray(mediaTypes) ||
        !Array.isArray(approvalTokens) ||
        mediaUrls.length === 0 ||
        mediaUrls.length !== mediaTypes.length ||
        mediaUrls.length !== approvalTokens.length ||
        mediaUrls.length > 10
      ) {
        return res.status(400).json({
          success: false,
          error: "Invalid post media or approval tokens."
        });
      }

      if (new Set(approvalTokens).size !== approvalTokens.length) {
        return res.status(400).json({
          success: false,
          error: "Duplicate moderation approval tokens are not allowed."
        });
      }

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

      if (thumbnailUrl || thumbnailApprovalToken) {
        return res.status(400).json({
          success: false,
          error: "Separate thumbnail uploads are not supported."
        });
      }

      await moderateContent(caption, []);

      const tokensConsumed = consumeModerationApprovals(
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

      const items = mediaUrls.map((url, i) => ({
        url: url,
        mediaUrl: url,
        type: mediaTypes[i],
        mediaType: mediaTypes[i]
      }));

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

      await postRef.set(post);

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

// Secure incoming call notification
app.post("/send-incoming-call", requireAuth, async (req, res) => {
  try {
    console.log("INCOMING CALL REQUEST RECEIVED", req.user.uid);
    const uid = req.user.uid;
    const callId = String(req.body.callId || "").trim();

    if (!/^[A-Za-z0-9_-]{1,128}$/.test(callId)) {
      return res.status(400).json({ success: false, error: "Invalid call ID." });
    }

    const callSnapshot = await db.ref("calls/" + callId).once("value");
    const callData = callSnapshot.val();

    if (!callData) {
      return res.status(404).json({ success: false, error: "Call not found." });
    }

    if (callData.callerUid !== uid) {
      return res.status(403).json({ success: false, error: "Not authorized." });
    }

    if (callData.status !== "ringing") {
      return res.status(409).json({ success: false, error: "Call is no longer ringing." });
    }

    const receiverUid = String(callData.receiverUid || "");
    const callType = String(callData.callType || "");

    if (!receiverUid || receiverUid === uid ||
        !["voice", "video"].includes(callType)) {
      return res.status(400).json({ success: false, error: "Invalid call details." });
    }

    const profileSnapshot = await db.ref("publicProfiles/" + uid).once("value");
    const profile = profileSnapshot.val() || {};
    const callerName = String(profile.fullName || "FunChat User").substring(0, 80);

    const result = await sendPushNotification(
      receiverUid,
      {
        type: "incoming_call",
        callId: callId,
        callerUid: uid,
        callerName: callerName,
        callType: callType
      },
      "high"
    );

    if (!result.sent) {
      return res.status(404).json({ success: false, error: "Receiver token not found." });
    }

    res.json({ success: true, messageId: result.messageId });

  } catch (error) {
    console.error("Incoming call error:", error);
    res.status(500).json({ success: false, error: "Unable to send call notification." });
  }
});

// Secure call-ended notification
app.post("/send-call-ended", requireAuth, async (req, res) => {
  try {
    const uid = req.user.uid;
    const callId = String(req.body.callId || "").trim();

    if (!/^[A-Za-z0-9_-]{1,128}$/.test(callId)) {
      return res.status(400).json({ success: false, error: "Invalid call ID." });
    }

    const callSnapshot = await db.ref("calls/" + callId).once("value");
    const callData = callSnapshot.val();

    if (!callData) {
      return res.status(404).json({ success: false, error: "Call not found." });
    }

    if (callData.callerUid !== uid) {
      return res.status(403).json({ success: false, error: "Not authorized." });
    }

    if (callData.status !== "ended") {
      return res.status(409).json({ success: false, error: "Call has not ended." });
    }

    const receiverUid = String(callData.receiverUid || "");

    if (!receiverUid) {
      return res.status(400).json({ success: false, error: "Invalid receiver." });
    }

    const result = await sendPushNotification(
      receiverUid,
      {
        type: "call_ended",
        callId: callId
      },
      "high"
    );

    if (!result.sent) {
      return res.status(404).json({ success: false, error: "Receiver token not found." });
    }

    res.json({ success: true, messageId: result.messageId });

  } catch (error) {
    console.error("Call ended notification error:", error);
    res.status(500).json({ success: false, error: "Unable to send call-ended notification." });
  }
});

// Secure message notification
app.post("/send-message-notification", requireAuth, async (req, res) => {
    try {
        const senderUid = req.user.uid;
        const chatId = String(req.body.chatId || "").trim();
        const messageKey = String(req.body.messageKey || "").trim();

        if (
            !/^[A-Za-z0-9_-]{1,256}$/.test(chatId) ||
            !/^[A-Za-z0-9_-]{1,128}$/.test(messageKey)
        ) {
            return res.status(400).json({
                success: false,
                error: "Invalid chat or message key"
            });
        }

        const ids = chatId.split("_");

        if (ids.length !== 2 || !ids.includes(senderUid)) {
            return res.status(403).json({
                error: "Invalid chat"
            });
        }

        const receiverUid = ids.find(id => id !== senderUid);

        const messageSnap = await admin.database()
            .ref("chats/" + chatId + "/messages/" + messageKey)
            .once("value");

        if (!messageSnap.exists()) {
            return res.status(404).json({
                error: "Message not found"
            });
        }

        const message = messageSnap.val();

        if (message.senderUid !== senderUid) {
            return res.status(403).json({
                error: "Sender verification failed"
            });
        }

        const senderSnap = await admin.database()
            .ref("publicProfiles/" + senderUid)
            .once("value");

        const sender = senderSnap.val() || {};
        const senderName = sender.fullName || sender.username || "Someone";

        let preview = message.text || "";

        if (message.mediaType === "audio") {
            preview = "Voice message";
        } else if (message.mediaType === "video") {
            preview = "Video";
        } else if (message.mediaUrl && !preview) {
            preview = "Photo";
        }

        if (message.disappearing === true) {
            preview = "You received a disappearing message";
        }

        if (!preview) {
            preview = "You received a new message";
        }

        const result = await sendPushNotification(
            receiverUid,
            {
                type: "message",
                title: senderName,
                body: preview,
                senderUid: senderUid,
                senderName: senderName,
                chatId: chatId
            },
            "high"
        );

        if (!result.sent) {
            return res.json({
                success: true,
                notificationSent: false,
                reason: result.reason || "Receiver has no FCM token"
            });
        }

        return res.json({
            success: true,
            notificationSent: true
        });

    } catch (error) {
        console.error("Message notification error:", error);

        return res.status(500).json({
            error: "Unable to send notification"
        });
    }
});

// Secure friend request notification
app.post("/send-friend-request-notification", requireAuth, async (req, res) => {
  try {
    const senderUid = req.user.uid;
    const targetUid = String(req.body.targetUid || "").trim();

    if (!/^[A-Za-z0-9_-]{1,128}$/.test(targetUid)) {
      return res.status(400).json({
        success: false,
        error: "Invalid target user ID."
      });
    }

    if (senderUid === targetUid) {
      return res.status(400).json({
        success: false,
        error: "Cannot send notification to yourself."
      });
    }

    const [reqSnap, reverseSnap] = await Promise.all([
      db.ref("friendRequests/" + targetUid + "/" + senderUid).once("value"),
      db.ref("friendRequests/" + senderUid + "/" + targetUid).once("value")
    ]);

    if (!reqSnap.exists() && !reverseSnap.exists()) {
      return res.status(403).json({
        success: false,
        error: "Friend request record not found."
      });
    }

    const prep = await prepareSocialNotification(
      senderUid,
      targetUid,
      (name) => name + " sent you a friend request"
    );

    if (!prep.ok) {
      return res.status(prep.status).json({ success: false, error: prep.error });
    }
    if (prep.skip) {
      return res.json({ success: true, notificationSent: false, reason: prep.reason });
    }

    const result = await sendPushNotification(
      prep.targetUid,
      {
        type: "friend_request",
        title: "New Friend Request",
        body: prep.body,
        senderUid: senderUid,
        senderName: prep.senderName
      },
      "high"
    );

    return res.json({
      success: true,
      notificationSent: result.sent,
      reason: result.reason || null
    });
  } catch (error) {
    console.error("Friend request notification error:", error);
    return res.status(500).json({
      success: false,
      error: "Unable to send friend request notification."
    });
  }
});

// Secure friend accepted notification
app.post("/send-friend-accepted-notification", requireAuth, async (req, res) => {
  try {
    const senderUid = req.user.uid;
    const targetUid = String(req.body.targetUid || "").trim();

    if (!/^[A-Za-z0-9_-]{1,128}$/.test(targetUid)) {
      return res.status(400).json({
        success: false,
        error: "Invalid target user ID."
      });
    }

    if (senderUid === targetUid) {
      return res.status(400).json({
        success: false,
        error: "Cannot send notification to yourself."
      });
    }

    // Verify that both users are now friends.
    const [senderFriendSnap, targetFriendSnap] = await Promise.all([
      db.ref("friends/" + senderUid + "/" + targetUid).once("value"),
      db.ref("friends/" + targetUid + "/" + senderUid).once("value")
    ]);

    if (!senderFriendSnap.exists() || !targetFriendSnap.exists()) {
      return res.status(403).json({
        success: false,
        error: "Friendship record not found."
      });
    }

    const prep = await prepareSocialNotification(
      senderUid,
      targetUid,
      (name) => name + " accepted your friend request"
    );

    if (!prep.ok) {
      return res.status(prep.status).json({
        success: false,
        error: prep.error
      });
    }

    if (prep.skip) {
      return res.json({
        success: true,
        notificationSent: false,
        reason: prep.reason
      });
    }

    const result = await sendPushNotification(
      prep.targetUid,
      {
        type: "friend_accepted",
        title: "Friend Request Accepted",
        body: prep.body,
        senderUid: senderUid,
        senderName: prep.senderName
      },
      "high"
    );

    return res.json({
      success: true,
      notificationSent: result.sent,
      reason: result.reason || null
    });

  } catch (error) {
    console.error("Friend accepted notification error:", error);

    return res.status(500).json({
      success: false,
      error: "Unable to send friend accepted notification."
    });
  }
});

// FunChat notification Step 1 (corrected paths for feedPosts)
app.post("/send-like-notification", requireAuth, async (req, res) => {
  try {
    const senderUid = req.user.uid;
    const postId = String(req.body.postId || "").trim();

    if (!/^[A-Za-z0-9_-]{1,128}$/.test(postId)) {
      return res.status(400).json({ success: false, error: "Invalid post ID." });
    }

    const [postSnap, likeSnap] = await Promise.all([
      db.ref("feedPosts/" + postId).once("value"),
      db.ref("feedPosts/" + postId + "/likes/" + senderUid).once("value")
    ]);

    if (!postSnap.exists()) return res.status(404).json({ success: false, error: "Post not found." });
    if (!likeSnap.exists()) return res.status(403).json({ success: false, error: "Like record not found." });

    const like = likeSnap.val();
    if (like && typeof like === "object" && like.uid && like.uid !== senderUid) {
      return res.status(403).json({ success: false, error: "Like author mismatch." });
    }

    const post = postSnap.val() || {};
    const prep = await prepareSocialNotification(senderUid, post.uid, name => name + " liked your post");

    if (!prep.ok) return res.status(prep.status).json({ success: false, error: prep.error });
    if (prep.skip) return res.json({ success: true, notificationSent: false, reason: prep.reason });

    const result = await sendPushNotification(prep.targetUid, {
      type: "like", title: "New Like", body: prep.body,
      senderUid, senderName: prep.senderName, postId
    }, "normal");

    return res.json({ success: true, notificationSent: result.sent, reason: result.reason || null });
  } catch (error) {
    console.error("Like notification error:", error);
    return res.status(500).json({ success: false, error: "Unable to send like notification." });
  }
});

app.post("/send-comment-notification", requireAuth, async (req, res) => {
  try {
    const senderUid = req.user.uid;
    const postId = String(req.body.postId || "").trim();
    const commentId = String(req.body.commentId || "").trim();

    if (!/^[A-Za-z0-9_-]{1,128}$/.test(postId) || !/^[A-Za-z0-9_-]{1,128}$/.test(commentId)) {
      return res.status(400).json({ success: false, error: "Invalid post or comment ID." });
    }

    const [postSnap, commentSnap] = await Promise.all([
      db.ref("feedPosts/" + postId).once("value"),
      db.ref("feedPosts/" + postId + "/comments/" + commentId).once("value")
    ]);

    if (!postSnap.exists() || !commentSnap.exists()) {
      return res.status(404).json({ success: false, error: "Post or comment not found." });
    }

    const post = postSnap.val() || {};
    const comment = commentSnap.val() || {};

    if (comment.uid !== senderUid) {
      return res.status(403).json({ success: false, error: "Comment author mismatch." });
    }

    const preview = String(comment.text || "").trim().substring(0, 120);
    const prep = await prepareSocialNotification(
      senderUid, post.uid,
      name => preview ? name + " commented: " + preview : name + " commented on your post"
    );

    if (!prep.ok) return res.status(prep.status).json({ success: false, error: prep.error });
    if (prep.skip) return res.json({ success: true, notificationSent: false, reason: prep.reason });

    const result = await sendPushNotification(prep.targetUid, {
      type: "comment", title: "New Comment", body: prep.body,
      senderUid, senderName: prep.senderName, postId, commentId
    }, "normal");

    return res.json({ success: true, notificationSent: result.sent, reason: result.reason || null });
  } catch (error) {
    console.error("Comment notification error:", error);
    return res.status(500).json({ success: false, error: "Unable to send comment notification." });
  }
});

app.post("/send-reply-notification", requireAuth, async (req, res) => {
  try {
    const senderUid = req.user.uid;
    const postId = String(req.body.postId || "").trim();
    const commentId = String(req.body.commentId || "").trim();
    const replyId = String(req.body.replyId || "").trim();

    if (
      !/^[A-Za-z0-9_-]{1,128}$/.test(postId) ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(commentId) ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(replyId)
    ) {
      return res.status(400).json({ success: false, error: "Invalid post, comment, or reply ID." });
    }

    const commentPath = "feedPosts/" + postId + "/comments/" + commentId;
    const [postSnap, commentSnap, replySnap] = await Promise.all([
      db.ref("feedPosts/" + postId).once("value"),
      db.ref(commentPath).once("value"),
      db.ref(commentPath + "/replies/" + replyId).once("value")
    ]);

    if (!postSnap.exists() || !commentSnap.exists() || !replySnap.exists()) {
      return res.status(404).json({ success: false, error: "Post, comment, or reply not found." });
    }

    const comment = commentSnap.val() || {};
    const reply = replySnap.val() || {};

    if (reply.uid !== senderUid) {
      return res.status(403).json({ success: false, error: "Reply author mismatch." });
    }

    const preview = String(reply.text || "").trim().substring(0, 120);
    const prep = await prepareSocialNotification(
      senderUid, comment.uid,
      name => preview ? name + " replied: " + preview : name + " replied to your comment"
    );

    if (!prep.ok) return res.status(prep.status).json({ success: false, error: prep.error });
    if (prep.skip) return res.json({ success: true, notificationSent: false, reason: prep.reason });

    const result = await sendPushNotification(prep.targetUid, {
      type: "reply", title: "New Reply", body: prep.body,
      senderUid, senderName: prep.senderName, postId, commentId, replyId
    }, "normal");

    return res.json({ success: true, notificationSent: result.sent, reason: result.reason || null });
  } catch (error) {
    console.error("Reply notification error:", error);
    return res.status(500).json({ success: false, error: "Unable to send reply notification." });
  }
});

// Legacy endpoint disabled to prevent unmoderated publishing
app.post("/create-post", requireAuth, (req, res) => {
  res.status(410).json({
    success: false,
    error: "Please use the moderated FunChat publishing system."
  });
});

// Secure feed endpoint
app.get("/get-feed", requireAuth, async (req, res) => {
  try {
    const uid = req.user.uid;

    const friendsSnapshot = await db
      .ref("friends/" + uid)
      .once("value");

    const allowedUsers = new Set([uid]);

    if (friendsSnapshot.exists()) {
      const friends = friendsSnapshot.val();

      if (friends && typeof friends === "object") {
        Object.keys(friends).forEach(friendUid => {
          const friendData = friends[friendUid];

          if (
            friendData === true ||
            (friendData && typeof friendData === "object")
          ) {
            allowedUsers.add(friendUid);
          }
        });
      }
    }

    const postsSnapshot = await db
      .ref("feedPosts")
      .orderByChild("createdAt")
      .limitToLast(500)
      .once("value");

    const allPosts = [];

    postsSnapshot.forEach(child => {
      const post = child.val();

      if (!post || !post.uid) return;

      allPosts.push({
        ...post,
        postId: post.postId || child.key
      });
    });

    const candidatePosts = allPosts.filter(post =>
      allowedUsers.has(post.uid)
    );

    const ownerUids = [
      ...new Set(candidatePosts.map(post => post.uid))
    ];

    const blockResults = await Promise.all(
      ownerUids.map(async ownerUid => {
        if (ownerUid === uid) {
          return { ownerUid, blocked: false };
        }

        const paths = [
          "blockedUsers/" + uid + "/" + ownerUid,
          "users/" + uid + "/blockedUsers/" + ownerUid,
          "blockedUsers/" + ownerUid + "/" + uid,
          "users/" + ownerUid + "/blockedUsers/" + uid,
          "users/" + ownerUid + "/blockedBy/" + uid
        ];

        const snapshots = await Promise.all(
          paths.map(path => db.ref(path).once("value"))
        );

        const blocked = snapshots.some(snapshot => {
          const value = snapshot.val();
          return value !== null && value !== false;
        });

        return { ownerUid, blocked };
      })
    );

    const blockedOwners = new Set(
      blockResults
        .filter(result => result.blocked)
        .map(result => result.ownerUid)
    );

    const visiblePosts = candidatePosts
      .filter(post => !blockedOwners.has(post.uid))
      .sort((a, b) =>
        (b.createdAt || 0) - (a.createdAt || 0)
      )
      .slice(0, 200);

    return res.json({
      success: true,
      posts: visiblePosts
    });

  } catch (error) {
    console.error("Get feed error:", error);

    return res.status(500).json({
      success: false,
      error: "Unable to load feed."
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

// Express error handler (after all routes, before app.listen)
app.use((error, req, res, next) => {
    console.error("UPLOAD ERROR DETAILS:", {
        message: error.message,
        code: error.code,
        field: error.field,
        contentType: req.headers["content-type"],
        contentLength: req.headers["content-length"]
    });

    if (error instanceof multer.MulterError) {
        return res.status(400).json({
            success: false,
            error: error.message,
            code: error.code,
            field: error.field
        });
    }

    return res.status(500).json({
        success: false,
        error: "Something went wrong. Please try again."
    });
});

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log("FunChat Server running on port " + PORT);
  console.log("AI moderation route enabled");
  console.log("Cloudinary server upload enabled");
});

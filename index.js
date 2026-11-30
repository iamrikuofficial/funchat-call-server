const express = require("express");
const admin = require("firebase-admin");

const app = express();
app.use(express.json({ limit: "1mb" }));

const serviceAccount = JSON.parse(
  process.env.FIREBASE_SERVICE_ACCOUNT
);

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
  databaseURL:
    "https://funchat-a1250-default-rtdb.asia-southeast1.firebasedatabase.app/"
});

const db = admin.database();

app.get("/", (req, res) => {
  res.send("FunChat Server is running");
});

// Verify Firebase user
async function verifyUser(req) {
  const header = req.headers.authorization || "";

  if (!header.startsWith("Bearer ")) {
    throw new Error("Authentication token missing");
  }

  const token = header.substring(7);
  return await admin.auth().verifyIdToken(token);
}

// Only accept media hosted in our Cloudinary account
function validCloudinaryUrl(url) {
  if (typeof url !== "string") return false;

  try {
    const parsed = new URL(url);

    return (
      parsed.protocol === "https:" &&
      parsed.hostname === "res.cloudinary.com" &&
      parsed.pathname.startsWith("/a25va7jaw/")
    );
  } catch (e) {
    return false;
  }
}

// Check accepted friendship from both sides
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

// Notify receiver when caller ends the call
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

// Create a post and distribute it to accepted friends
app.post("/create-post", async (req, res) => {
  try {
    const user = await verifyUser(req);
    const uid = user.uid;

    const {
      mediaUrl,
      mediaType,
      caption
    } = req.body;

    if (!mediaUrl || !validCloudinaryUrl(mediaUrl)) {
      return res.status(400).json({
        error: "Invalid Cloudinary media URL"
      });
    }

    if (mediaType !== "image" && mediaType !== "video") {
      return res.status(400).json({
        error: "Media type must be image or video"
      });
    }

    if (caption && String(caption).length > 2000) {
      return res.status(400).json({
        error: "Caption is too long"
      });
    }

    const profileSnapshot = await db
      .ref("publicProfiles/" + uid)
      .once("value");

    const profile = profileSnapshot.val() || {};

    const postId = db.ref("posts").push().key;
    const createdAt = Date.now();

    const post = {
      postId: postId,
      uid: uid,
      fullName: profile.fullName || "FunChat User",
      username: profile.username || "",
      profilePhotoUrl: profile.profilePhotoUrl || "",
      mediaUrl: mediaUrl,
      mediaType: mediaType,
      caption: String(caption || ""),
      createdAt: createdAt
    };

    const friendsSnapshot = await db
      .ref("friends/" + uid)
      .once("value");

    const friendData = friendsSnapshot.val() || {};
    const updates = {};

    // Save the post in the owner's feed
    updates["posts/" + postId] = post;
    updates["userFeeds/" + uid + "/" + postId] = post;

    // Distribute only to mutual accepted friends
    const friendIds = Object.keys(friendData);

    for (const friendUid of friendIds) {
      if (await areFriends(uid, friendUid)) {
        updates[
          "userFeeds/" + friendUid + "/" + postId
        ] = post;
      }
    }

    await db.ref().update(updates);

    res.json({
      success: true,
      postId: postId,
      sharedWith: friendIds.length
    });

  } catch (error) {
    console.error("Create post error:", error);

    res.status(401).json({
      error: error.message
    });
  }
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

// Update profile photo URL in both public and private profiles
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
      profilePhotoUrl: profilePhotoUrl,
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

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log("FunChat Server running on port " + PORT);
});

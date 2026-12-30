"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const express = require("express");
const helmet = require("helmet");
const compression = require("compression");
const rateLimit = require("express-rate-limit");
const multer = require("multer");

const config = require("./config");
const db = require("./db");
const sse = require("./sse");
const {
  isValidCoord,
  roundCoord,
  resolveGoogleMapsInput,
} = require("./utils/geo");

const app = express();
app.disable("x-powered-by");
if (config.trustProxy) {
  app.set("trust proxy", 1);
}

// Security headers with CSP tuned for interactive maps + optional Google Maps API
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: [
          "'self'",
          "'unsafe-inline'",
          "https://unpkg.com",
          "https://maps.googleapis.com",
          "https://maps.gstatic.com",
        ],
        styleSrc: [
          "'self'",
          "'unsafe-inline'",
          "https://unpkg.com",
          "https://fonts.googleapis.com",
        ],
        fontSrc: ["'self'", "https://fonts.gstatic.com", "data:"],
        imgSrc: [
          "'self'",
          "data:",
          "blob:",
          "https://tile.openstreetmap.org",
          "https://*.tile.openstreetmap.org",
          "https://server.arcgisonline.com",
          "https://*.arcgisonline.com",
          "https://*.basemaps.cartocdn.com",
          "https://unpkg.com",
          "https://maps.googleapis.com",
          "https://maps.gstatic.com",
          "https://*.googleapis.com",
          "https://*.ggpht.com",
          "https://*.googleusercontent.com",
        ],
        connectSrc: [
          "'self'",
          "https://maps.googleapis.com",
          "https://*.googleapis.com",
          "https://nominatim.openstreetmap.org",
        ],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        frameAncestors: ["'self'"],
        upgradeInsecureRequests: config.forceHttps ? [] : null,
      },
    },
    hsts: config.forceHttps ? undefined : false,
    referrerPolicy: { policy: "strict-origin-when-cross-origin" },
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: { policy: "same-origin" },
  }),
);

app.use(compression());
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: false, limit: "1mb" }));

// Simple safe text cleaner
function cleanText(value, maxLen = 160) {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function cleanVoterId(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (/^[a-zA-Z0-9_-]{8,64}$/.test(trimmed)) return trimmed;
  return "";
}

function hashClientIp(req) {
  const ip = req.ip || req.socket?.remoteAddress || "";
  if (!ip) return "";
  return crypto
    .createHash("sha256")
    .update(`${config.ipHashSalt}:${ip}`)
    .digest("hex")
    .slice(0, 32);
}

function deleteUploadFiles(filenames) {
  for (const name of filenames || []) {
    if (!/^[a-f0-9-]{36}\.(jpg|png|webp)$/.test(name)) continue;
    const full = path.join(config.uploadsDir, name);
    fs.unlink(full, () => {});
  }
}

// Validate image magic bytes (prevents spoofed MIME uploads)
function detectImageExtension(buffer) {
  if (!buffer || buffer.length < 12) return null;
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "jpg";
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return "png";
  }
  // WebP: RIFF....WEBP
  if (
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "webp";
  }
  return null;
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: config.maxUploadMb * 1024 * 1024,
    files: 1,
  },
  fileFilter: (_req, file, cb) => {
    const allowed = ["image/jpeg", "image/jpg", "image/png", "image/webp"];
    if (allowed.includes((file.mimetype || "").toLowerCase())) {
      cb(null, true);
    } else {
      cb(new Error("Only JPG, PNG, or WebP images are allowed."));
    }
  },
});

// Rate limiters
const apiReadLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 180,
  standardHeaders: true,
  legacyHeaders: false,
});

const reportLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error:
      "Too many reports submitted. Please wait a few minutes and try again.",
  },
});

const voteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 80,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many votes right now. Please slow down." },
});

const resolveLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many map link lookups. Please wait a moment." },
});

// Small in-memory cache for geocoding queries
const geocodeCache = new Map();
const GEOCODE_TTL_MS = 10 * 60 * 1000;

function getCache(key) {
  const entry = geocodeCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.exp) {
    geocodeCache.delete(key);
    return null;
  }
  return entry.val;
}

function setCache(key, val) {
  if (geocodeCache.size > 500) {
    const firstKey = geocodeCache.keys().next().value;
    geocodeCache.delete(firstKey);
  }
  geocodeCache.set(key, { val, exp: Date.now() + GEOCODE_TTL_MS });
}

// ---------------------------------------------------------------------------
// API routes
// ---------------------------------------------------------------------------

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    status: "healthy",
    uptimeSec: Math.round(process.uptime()),
    stats: db.getStats(),
  });
});

app.get("/api/config", (_req, res) => {
  res.json({
    googleMapsApiKey: config.googleMapsApiKey || null,
    googleMapsMapId: config.googleMapsMapId,
    mergeRadiusMeters: config.mergeRadiusMeters,
    defaultTtlMinutes: config.defaultTtlMinutes,
    minTtlMinutes: config.minTtlMinutes,
    maxTtlMinutes: config.maxTtlMinutes,
    maxDislikesRemove: config.maxDislikesRemove,
    maxUploadMb: config.maxUploadMb,
    maxPhotosPerPin: config.maxPhotosPerPin,
  });
});

app.get("/api/events", (req, res) => {
  sse.addClient(res);
});

app.get("/api/uploads/:filename", (req, res) => {
  const name = req.params.filename || "";
  if (!/^[a-f0-9-]{36}\.(jpg|png|webp)$/.test(name)) {
    return res.status(404).end();
  }
  const filePath = path.join(config.uploadsDir, name);
  if (!fs.existsSync(filePath)) {
    return res.status(404).end();
  }
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "public, max-age=86400, immutable");
  return res.sendFile(filePath);
});

app.get("/api/checkpoints", apiReadLimiter, (req, res) => {
  const latRaw =
    req.query.lat !== undefined ? Number.parseFloat(req.query.lat) : null;
  const lngRaw =
    req.query.lng !== undefined ? Number.parseFloat(req.query.lng) : null;
  const hasRef =
    latRaw !== null && lngRaw !== null && isValidCoord(latRaw, lngRaw);

  const radiusKmRaw =
    req.query.radiusKm !== undefined
      ? Number.parseFloat(req.query.radiusKm)
      : null;
  const radiusKm =
    radiusKmRaw && Number.isFinite(radiusKmRaw) && radiusKmRaw > 0
      ? Math.min(radiusKmRaw, 500)
      : null;

  const city = cleanText(req.query.city || "", 80);
  const q = cleanText(req.query.q || "", 100);
  const checkType = cleanText(req.query.checkType || "", 30);
  const hasPhoto = req.query.hasPhoto === "1" || req.query.hasPhoto === "true";
  const voterId = cleanVoterId(
    req.query.voterId || req.headers["x-voter-id"] || "",
  );

  const checkpoints = db.listActive({
    lat: hasRef ? latRaw : null,
    lng: hasRef ? lngRaw : null,
    radiusKm,
    city,
    q,
    checkType,
    hasPhoto,
    voterId,
  });

  res.json({
    checkpoints,
    stats: db.getStats(),
  });
});

app.get("/api/checkpoints/:id", apiReadLimiter, (req, res) => {
  const voterId = cleanVoterId(
    req.query.voterId || req.headers["x-voter-id"] || "",
  );
  const cp = db.getById(req.params.id, voterId);
  if (!cp) {
    return res
      .status(404)
      .json({ error: "This checkpoint has expired or was removed." });
  }
  return res.json({ checkpoint: cp });
});

app.post("/api/resolve-map-link", resolveLimiter, async (req, res) => {
  const input = cleanText(req.body?.input || "", 1000);
  if (!input) {
    return res
      .status(400)
      .json({ error: "Paste a Google Maps link or coordinates." });
  }
  const result = await resolveGoogleMapsInput(input);
  if (!result) {
    return res.status(422).json({
      error:
        "Could not extract coordinates from that link. Try sharing the exact pin link or pasting lat, lng (e.g., 28.6139, 77.2090).",
    });
  }
  return res.json(result);
});

app.get("/api/geocode", apiReadLimiter, async (req, res) => {
  const q = cleanText(req.query.q || "", 120);
  if (q.length < 2) return res.json({ results: [] });

  const cacheKey = `geo:${q.toLowerCase()}`;
  const cached = getCache(cacheKey);
  if (cached) return res.json({ results: cached });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const url = `https://nominatim.openstreetmap.org/search?format=json&addressdetails=1&limit=6&q=${encodeURIComponent(q)}`;
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent": "RoadCheckLive/1.0 (community-traffic-map)",
        "Accept-Language": "en",
      },
    });
    if (!response.ok) return res.json({ results: [] });
    const data = await response.json();
    const results = (Array.isArray(data) ? data : []).map((item) => {
      const addr = item.address || {};
      const city =
        addr.city ||
        addr.town ||
        addr.state_district ||
        addr.county ||
        addr.village ||
        addr.state ||
        "";
      const area =
        addr.suburb ||
        addr.neighbourhood ||
        addr.road ||
        item.name ||
        (item.display_name || "").split(",")[0] ||
        "";
      return {
        displayName: item.display_name,
        lat: roundCoord(Number.parseFloat(item.lat)),
        lng: roundCoord(Number.parseFloat(item.lon)),
        city: cleanText(city, 80),
        area: cleanText(area, 120),
      };
    });
    setCache(cacheKey, results);
    return res.json({ results });
  } catch (_) {
    return res.json({ results: [] });
  } finally {
    clearTimeout(timer);
  }
});

app.get("/api/reverse-geocode", apiReadLimiter, async (req, res) => {
  const lat = Number.parseFloat(req.query.lat);
  const lng = Number.parseFloat(req.query.lng);
  if (!isValidCoord(lat, lng)) {
    return res.status(400).json({ error: "Invalid coordinates." });
  }

  const rLat = lat.toFixed(4);
  const rLng = lng.toFixed(4);
  const cacheKey = `rev:${rLat},${rLng}`;
  const cached = getCache(cacheKey);
  if (cached) return res.json(cached);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=json&addressdetails=1&zoom=16&lat=${lat}&lon=${lng}`;
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent": "RoadCheckLive/1.0 (community-traffic-map)",
        "Accept-Language": "en",
      },
    });
    if (!response.ok) return res.json({ city: "", area: "", displayName: "" });
    const data = await response.json();
    const addr = data.address || {};
    const city = cleanText(
      addr.city ||
        addr.town ||
        addr.state_district ||
        addr.county ||
        addr.village ||
        addr.state ||
        "",
      80,
    );
    const areaParts = [
      addr.road,
      addr.suburb || addr.neighbourhood || addr.quarter,
    ].filter(Boolean);
    const area = cleanText(
      areaParts.join(", ") || (data.display_name || "").split(",")[0] || "",
      120,
    );
    const payload = {
      city,
      area,
      displayName: cleanText(data.display_name || "", 220),
    };
    setCache(cacheKey, payload);
    return res.json(payload);
  } catch (_) {
    return res.json({ city: "", area: "", displayName: "" });
  } finally {
    clearTimeout(timer);
  }
});

app.post(
  "/api/checkpoints",
  reportLimiter,
  (req, res, next) => {
    upload.single("photo")(req, res, (err) => {
      if (err) {
        return res.status(400).json({
          error:
            err.code === "LIMIT_FILE_SIZE"
              ? `Image is too large. Max size is ${config.maxUploadMb} MB.`
              : err.message || "Image upload failed.",
        });
      }
      return next();
    });
  },
  async (req, res) => {
    let savedPhoto = null;
    try {
      let lat = Number.parseFloat(req.body?.lat);
      let lng = Number.parseFloat(req.body?.lng);
      const sourceUrl = cleanText(
        req.body?.sourceUrl || req.body?.mapsLink || "",
        500,
      );

      // Allow submitting directly with a Google Maps link even if client didn't pre-resolve
      if (!isValidCoord(lat, lng) && sourceUrl) {
        const resolved = await resolveGoogleMapsInput(sourceUrl);
        if (resolved) {
          lat = resolved.lat;
          lng = resolved.lng;
        }
      }

      if (!isValidCoord(lat, lng)) {
        return res.status(400).json({
          error:
            "Valid coordinates are required. Drop a pin on the map, use GPS, or paste a Google Maps link.",
        });
      }

      const city = cleanText(req.body?.city || "", 80) || "Unknown City";
      const area =
        cleanText(req.body?.area || "", 120) ||
        `${lat.toFixed(4)}, ${lng.toFixed(4)}`;
      const landmark = cleanText(req.body?.landmark || "", 120);
      const checkType = cleanText(req.body?.checkType || "general", 30);
      const notes = cleanText(req.body?.notes || "", 280);
      const ttlMinutes =
        Number.parseInt(req.body?.ttlMinutes, 10) || config.defaultTtlMinutes;
      const voterId = cleanVoterId(
        req.body?.voterId || req.headers["x-voter-id"] || "",
      );

      if (req.file && req.file.buffer) {
        const ext = detectImageExtension(req.file.buffer);
        if (!ext) {
          return res
            .status(400)
            .json({
              error: "Uploaded file is not a valid JPG, PNG, or WebP image.",
            });
        }
        savedPhoto = `${crypto.randomUUID()}.${ext}`;
        fs.writeFileSync(
          path.join(config.uploadsDir, savedPhoto),
          req.file.buffer,
        );
      }

      const result = db.createOrMerge({
        lat: roundCoord(lat),
        lng: roundCoord(lng),
        city,
        area,
        landmark,
        checkType,
        notes,
        sourceUrl:
          sourceUrl && /^https?:\/\//i.test(sourceUrl) ? sourceUrl : "",
        ttlMinutes,
        photoFilename: savedPhoto,
        voterId,
      });

      if (result.photoRejected && savedPhoto) {
        deleteUploadFiles([savedPhoto]);
      }

      const stats = db.getStats();
      sse.broadcast(
        result.merged ? "checkpoint:merged" : "checkpoint:created",
        {
          checkpoint: { ...result.checkpoint, userVote: 0 },
          distanceMeters: result.distanceMeters,
          stats,
        },
      );

      return res.status(result.merged ? 200 : 201).json({
        merged: result.merged,
        distanceMeters: result.distanceMeters,
        photoRejected: result.photoRejected,
        checkpoint: result.checkpoint,
        stats,
        message: result.merged
          ? `Merged with an active checkpoint ${result.distanceMeters}m away — confirmation added & timer refreshed.`
          : "Checkpoint added! It will stay visible and auto-expire automatically.",
      });
    } catch (err) {
      if (savedPhoto) deleteUploadFiles([savedPhoto]);
      console.error("Error creating checkpoint:", err);
      return res
        .status(500)
        .json({ error: "Failed to save checkpoint. Please try again." });
    }
  },
);

app.post("/api/checkpoints/:id/vote", voteLimiter, (req, res) => {
  const voterId = cleanVoterId(
    req.body?.voterId || req.headers["x-voter-id"] || "",
  );
  if (!voterId) {
    return res.status(400).json({ error: "Missing anonymous voter ID." });
  }

  const vote = Number.parseInt(req.body?.vote, 10);
  if (vote !== 1 && vote !== -1) {
    return res.status(400).json({ error: "Vote must be 1 (Yes) or -1 (No)." });
  }

  const result = db.castVote(req.params.id, voterId, vote, hashClientIp(req));
  if (result.notFound) {
    return res
      .status(404)
      .json({ error: "This checkpoint has already expired or been removed." });
  }
  if (result.duplicateIp) {
    return res
      .status(409)
      .json({
        error:
          'A "No" vote for this checkpoint was already recorded from your network.',
      });
  }

  const stats = db.getStats();

  if (result.removed) {
    deleteUploadFiles(result.deletedFiles);
    sse.broadcast("checkpoint:removed", {
      id: result.checkpointId,
      reason: result.reason,
      stats,
    });
    return res.json({
      removed: true,
      id: result.checkpointId,
      stats,
      message:
        "Checkpoint removed after community confirmation that it is clear.",
    });
  }

  sse.broadcast("checkpoint:updated", {
    checkpoint: { ...result.checkpoint, userVote: 0 },
    stats,
  });

  return res.json({
    removed: false,
    checkpoint: result.checkpoint,
    stats,
  });
});

// Unknown API routes return 404 JSON
app.use("/api/*", (_req, res) => {
  res.status(404).json({ error: "API endpoint not found." });
});

// Serve static frontend
app.use(
  express.static(path.join(config.rootDir, "public"), {
    maxAge: config.isProd ? "1h" : 0,
    etag: true,
  }),
);

// SPA fallback
app.get("*", (_req, res) => {
  res.sendFile(path.join(config.rootDir, "public", "index.html"));
});

// Global error handler
app.use((err, _req, res, _next) => {
  console.error("Unhandled error:", err);
  res.status(500).json({ error: "Internal server error." });
});

// ---------------------------------------------------------------------------
// Startup, expiry cleanup, graceful shutdown
// ---------------------------------------------------------------------------

let cleanupTimer = null;
let server = null;

async function start() {
  await db.init();

  // Periodic auto-expiry purge (2–3 hr TTL)
  cleanupTimer = setInterval(() => {
    try {
      const { removedIds, deletedFiles } = db.purgeExpired();
      if (removedIds.length > 0) {
        deleteUploadFiles(deletedFiles);
        const stats = db.getStats();
        for (const id of removedIds) {
          sse.broadcast("checkpoint:removed", { id, reason: "expired", stats });
        }
      }
    } catch (err) {
      console.error("Expiry cleanup error:", err);
    }
  }, config.cleanupIntervalMs);
  if (cleanupTimer.unref) cleanupTimer.unref();

  server = app.listen(config.port, "0.0.0.0", () => {
    console.log(
      `Suraksha running on http://localhost:${config.port} (${config.env})`,
    );
    console.log(
      `Config: mergeRadius=${config.mergeRadiusMeters}m, ttl=${config.defaultTtlMinutes}m, removeAtDislikes=${config.maxDislikesRemove}, gmapsKey=${config.googleMapsApiKey ? "configured" : "none (Leaflet + Google Maps links)"}`,
    );
  });
}

function shutdown(signal) {
  console.log(`\nReceived ${signal}, shutting down cleanly...`);
  if (cleanupTimer) clearInterval(cleanupTimer);
  sse.close();
  if (server) {
    server.close(() => {
      db.close();
      process.exit(0);
    });
    setTimeout(() => {
      db.close();
      process.exit(1);
    }, 5000).unref();
  } else {
    db.close();
    process.exit(0);
  }
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

start().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});

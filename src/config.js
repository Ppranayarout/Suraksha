'use strict';

const path = require('path');
require('dotenv').config();

const rootDir = path.resolve(__dirname, '..');
const dataDir = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(rootDir, 'data');

const uploadsDir = path.join(dataDir, 'uploads');

function toInt(value, fallback, min, max) {
  const n = Number.parseInt(value, 10);
  if (Number.isNaN(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function toBool(value, fallback) {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

module.exports = {
  env: process.env.NODE_ENV || 'development',
  isProd: process.env.NODE_ENV === 'production',
  port: toInt(process.env.PORT, 3000, 1, 65535),
  trustProxy: toBool(process.env.TRUST_PROXY, true),
  rootDir,
  dataDir,
  uploadsDir,
  dbPath: path.join(dataDir, 'roadcheck.db'),
  googleMapsApiKey: (process.env.GOOGLE_MAPS_API_KEY || '').trim(),
  googleMapsMapId: (process.env.GOOGLE_MAPS_MAP_ID || 'DEMO_MAP_ID').trim(),
  mergeRadiusMeters: toInt(process.env.MERGE_RADIUS_METERS, 150, 25, 1000),
  defaultTtlMinutes: toInt(process.env.DEFAULT_TTL_MINUTES, 150, 120, 180),
  minTtlMinutes: 120,
  maxTtlMinutes: 180,
  maxDislikesRemove: toInt(process.env.MAX_DISLIKES_REMOVE, 4, 2, 10),
  maxUploadMb: toInt(process.env.MAX_UPLOAD_MB, 5, 1, 15),
  maxPhotosPerPin: toInt(process.env.MAX_PHOTOS_PER_PIN, 6, 1, 12),
  cleanupIntervalMs: toInt(process.env.CLEANUP_INTERVAL_MS, 60000, 10000, 300000),
  seedDemoPins: toBool(process.env.SEED_DEMO_PINS, false),
  forceHttps: toBool(process.env.FORCE_HTTPS, false),
  ipHashSalt: (process.env.IP_HASH_SALT || 'roadcheck-vote-salt').trim(),
  allowedOrigins: (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
};

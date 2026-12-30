'use strict';

const EARTH_RADIUS_METERS = 6371000;

function toRad(deg) {
  return (deg * Math.PI) / 180;
}

function haversineMeters(lat1, lng1, lat2, lng2) {
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_METERS * c;
}

function isValidCoord(lat, lng) {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

function roundCoord(n) {
  return Math.round(n * 1e6) / 1e6;
}

function extractCoordsFromText(text) {
  if (!text || typeof text !== 'string') return null;
  const raw = text.trim();

  // 1. Direct "lat, lng" or "lat lng"
  const direct = raw.match(/^(-?\d{1,2}(?:\.\d+)?)\s*[,;\s]\s*(-?\d{1,3}(?:\.\d+)?)$/);
  if (direct) {
    const lat = Number.parseFloat(direct[1]);
    const lng = Number.parseFloat(direct[2]);
    if (isValidCoord(lat, lng)) return { lat: roundCoord(lat), lng: roundCoord(lng), source: 'coordinates' };
  }

  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch (_) {
    // ignore malformed URI sequences
  }

  // 2. Google Maps exact pin data segment (!3dLAT!4dLNG) — most accurate pin location
  const dataPinMatches = [...decoded.matchAll(/!3d(-?\d{1,2}\.\d+)!4d(-?\d{1,3}\.\d+)/g)];
  if (dataPinMatches.length > 0) {
    const last = dataPinMatches[dataPinMatches.length - 1];
    const lat = Number.parseFloat(last[1]);
    const lng = Number.parseFloat(last[2]);
    if (isValidCoord(lat, lng)) return { lat: roundCoord(lat), lng: roundCoord(lng), source: 'google_maps_pin' };
  }

  // 3. Query params: q=, ll=, query=, center=, destination=, saddr=, daddr=
  const queryMatch = decoded.match(/[?&](?:q|ll|query|center|destination|saddr|daddr)=(?:loc:)?(-?\d{1,2}(?:\.\d+)?)[,\s+]+(-?\d{1,3}(?:\.\d+)?)/i);
  if (queryMatch) {
    const lat = Number.parseFloat(queryMatch[1]);
    const lng = Number.parseFloat(queryMatch[2]);
    if (isValidCoord(lat, lng)) return { lat: roundCoord(lat), lng: roundCoord(lng), source: 'google_maps_query' };
  }

  // 4. Viewport / @lat,lng,zoom format
  const atMatch = decoded.match(/@(-?\d{1,2}\.\d+),(-?\d{1,3}\.\d+)/);
  if (atMatch) {
    const lat = Number.parseFloat(atMatch[1]);
    const lng = Number.parseFloat(atMatch[2]);
    if (isValidCoord(lat, lng)) return { lat: roundCoord(lat), lng: roundCoord(lng), source: 'google_maps_viewport' };
  }

  // 5. Geo URI: geo:lat,lng
  const geoMatch = decoded.match(/geo:(-?\d{1,2}(?:\.\d+)?),(-?\d{1,3}(?:\.\d+)?)/i);
  if (geoMatch) {
    const lat = Number.parseFloat(geoMatch[1]);
    const lng = Number.parseFloat(geoMatch[2]);
    if (isValidCoord(lat, lng)) return { lat: roundCoord(lat), lng: roundCoord(lng), source: 'geo_uri' };
  }

  return null;
}

const ALLOWED_REDIRECT_HOSTS = new Set([
  'maps.app.goo.gl',
  'goo.gl',
  'maps.google.com',
  'www.google.com',
  'google.com',
  'maps.google.co.in',
  'www.google.co.in',
  'google.co.in',
]);

function isAllowedGoogleMapsHost(urlStr) {
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    return ALLOWED_REDIRECT_HOSTS.has(host) || /^maps\.google\.[a-z.]+$/.test(host) || /^www\.google\.[a-z.]+$/.test(host);
  } catch (_) {
    return false;
  }
}

async function resolveGoogleMapsInput(input) {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim();

  // First try direct extraction (works for full URLs and raw coords)
  const direct = extractCoordsFromText(trimmed);
  if (direct) return direct;

  // If it's a short Google Maps link, safely follow up to 5 redirects on allowlisted hosts
  let candidateUrl = trimmed;
  if (!/^https?:\/\//i.test(candidateUrl) && /^(?:maps\.app\.goo\.gl|goo\.gl\/maps)/i.test(candidateUrl)) {
    candidateUrl = 'https://' + candidateUrl;
  }

  if (!isAllowedGoogleMapsHost(candidateUrl)) {
    return null;
  }

  let currentUrl = candidateUrl;
  for (let i = 0; i < 5; i++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetch(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: { 'User-Agent': 'RoadCheckLive/1.0 (+https://roadcheck.app)' },
      });
      const location = res.headers.get('location');
      if (location) {
        const nextUrl = new URL(location, currentUrl).toString();
        const found = extractCoordsFromText(nextUrl);
        if (found) return { ...found, resolvedUrl: nextUrl };
        if (!isAllowedGoogleMapsHost(nextUrl)) return null;
        currentUrl = nextUrl;
        continue;
      }
      // Last resort: inspect HTML canonical/meta refresh for coordinates
      const body = (await res.text()).slice(0, 60000);
      const fromBody =
        extractCoordsFromText(body.match(/content=["'][^"']*url=([^"']+)["']/i)?.[1] || '') ||
        extractCoordsFromText(body.match(/https?:\/\/(?:www\.)?google\.[a-z.]+\/maps\/[^\s"'<>]+/i)?.[0] || '') ||
        extractCoordsFromText(body);
      if (fromBody) return { ...fromBody, resolvedUrl: currentUrl };
      break;
    } catch (_) {
      break;
    } finally {
      clearTimeout(timer);
    }
  }

  return null;
}

module.exports = {
  haversineMeters,
  isValidCoord,
  roundCoord,
  extractCoordsFromText,
  resolveGoogleMapsInput,
};

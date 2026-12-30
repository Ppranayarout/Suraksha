# Suraksha

## Google Maps setup

RoadCheck uses Google Maps JavaScript API for the main map and report picker.
Get a prototype key from the [Maps Demo Key guide](https://developers.google.com/maps/documentation/javascript/demo-key)
or use the [production setup guide](https://developers.google.com/maps/documentation/javascript/get-api-key).
Demo keys have eligibility and daily usage limits and are intended for prototyping.

On Windows PowerShell, extract the project, open a terminal in its folder, then:

```powershell
npm install
Copy-Item .env.example .env
npm start
```

Open http://localhost:3000. Use Node.js 20 or newer. If the port is already
in use, stop the old server or set a different PORT in `.env` and open that port.
Edit `.env` and set `GOOGLE_MAPS_API_KEY` to your key before starting the server.
Restart the server whenever you change the key. The default `DEMO_MAP_ID`
is for development. Set `GOOGLE_MAPS_MAP_ID` to your own map ID for production.

Community-powered real-time traffic checkpoint map. Zero login required.

## Features

- **Exact Coordinates via Google Maps Links, Place Search, or Pin Dropper**:
  - Select a spot on the Google map, search for a landmark, or use GPS.
  - Search any landmark, road, or city directly inside the **Report Check** modal to jump the pin there.
  - Drop or drag the pin directly on the interactive map, or right-click anywhere on the map to report that exact spot.
  - **Google Maps JS API** provides the live map and satellite view. Add `GOOGLE_MAPS_API_KEY` to `.env` to connect it.
- **No Login Required**: Open the site to view, add, and vote instantly (anonymous device token + salted IP-hash dislike guard prevent spam removal from incognito tabs).
- **City selection**: GPS detects the city when allowed. Search for a city or area to switch cities. The map and list show reports for the selected city.
- **Duplicate Entry Merging**: Reports within `150m` (`MERGE_RADIUS_METERS`) of an active pin automatically merge into it—adding confirmation count, attaching photos, refreshing the timer, and refining the coordinate.
- **Auto-Expiry (2–3 Hours)**: Every pin defaults to `2.5 hours` (`2h`, `2.5h`, or `3h` selectable), shows a live countdown bar, and is automatically purged along with its uploaded photos.
- **Community Verification (Yes / No)**:
  - Drivers can vote **Yes** (still there) or **No** (clear/gone).
  - Reaching `4` **No** votes (`MAX_DISLIKES_REMOVE`, configurable to `3` or `4`) removes the pin immediately in real time for everyone.
- **Photo Upload with Compression**: Supports mobile camera capture, file upload, and drag-and-drop. Client-side compression keeps mobile uploads fast; server validates image magic bytes (JPG/PNG/WebP), enforces size limits, and strips unsafe filenames.
- **Live Updates (SSE)**: New reports, merges, votes, and removals push to all connected browsers in real time.

## Run Locally

```bash
npm install
cp .env.example .env
# Set FORCE_HTTPS=false for plain HTTP localhost
# Optional: set SEED_DEMO_PINS=true for sample pins during local testing
npm start
```

Open `http://localhost:3000`.

## Production Deployment

### Option 1: Docker / VPS (Recommended)

```bash
cp .env.example .env
# Set a random IP_HASH_SALT and (optionally) GOOGLE_MAPS_API_KEY in .env
# Set FORCE_HTTPS=true once HTTPS (Caddy/Nginx/Cloudflare) is active
docker compose up -d --build
```

HTTPS is required by browsers for GPS geolocation.

### Option 2: Render.com

Push this folder to GitHub and create a new **Blueprint** using `render.yaml`. It auto-generates `IP_HASH_SALT`, enables `FORCE_HTTPS=true`, and provisions a persistent disk at `/var/data/roadcheck` so your SQLite database and uploaded photos survive restarts and redeploys. _(Note: Render requires a paid Starter plan for persistent disks; free-tier ephemeral storage resets SQLite and photos on restart.)_

### Option 3: Railway / Fly.io / DigitalOcean App Platform

- Build command: `npm ci --omit=dev`
- Start command: `node src/server.js`
- Attach a persistent volume and point `DATA_DIR` to its mount path.
- Set `FORCE_HTTPS=true` and a random `IP_HASH_SALT`.
- Health check path: `/api/health`

## Configuration (`.env`)

| Variable              | Default          | Description                                                            |
| --------------------- | ---------------- | ---------------------------------------------------------------------- |
| `PORT`                | `3000`           | HTTP port                                                              |
| `DATA_DIR`            | `./data`         | Directory for SQLite DB & uploaded photos                              |
| `FORCE_HTTPS`         | `false`          | Enables HSTS + `upgrade-insecure-requests` (set `true` behind HTTPS)   |
| `IP_HASH_SALT`        | _(dev fallback)_ | Random secret salt used to hash client IPs for dislike-spam protection |
| `GOOGLE_MAPS_API_KEY` | _(empty)_        | Google Maps JavaScript API key                                         |
| `GOOGLE_MAPS_MAP_ID`  | `DEMO_MAP_ID`    | Google map ID for advanced markers                                     |
| `MERGE_RADIUS_METERS` | `150`            | Distance threshold for merging duplicates                              |
| `DEFAULT_TTL_MINUTES` | `150`            | Default pin lifetime (120–180 min)                                     |
| `MAX_DISLIKES_REMOVE` | `4`              | Number of "No" votes to remove a pin                                   |
| `MAX_UPLOAD_MB`       | `5`              | Max uploaded photo size in MB                                          |
| `SEED_DEMO_PINS`      | `false`          | Seed 4 sample demo pins when DB is empty                               |

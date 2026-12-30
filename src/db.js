'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const initSqlJs = require('sql.js');
const config = require('./config');
const { haversineMeters, roundCoord } = require('./utils/geo');

const ALLOWED_CHECK_TYPES = new Set([
  'documents',
  'helmet',
  'speed',
  'breathalyzer',
  'general',
]);

class CheckpointDB {
  constructor() {
    this.SQL = null;
    this.db = null;
    this.saveTimer = null;
    this.dirty = false;
  }

  async init() {
    fs.mkdirSync(config.dataDir, { recursive: true });
    fs.mkdirSync(config.uploadsDir, { recursive: true });

    this.SQL = await initSqlJs();
    if (fs.existsSync(config.dbPath)) {
      const buffer = fs.readFileSync(config.dbPath);
      this.db = new this.SQL.Database(buffer);
    } else {
      this.db = new this.SQL.Database();
    }

    this.db.run(`
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS checkpoints (
        id TEXT PRIMARY KEY,
        lat REAL NOT NULL,
        lng REAL NOT NULL,
        city TEXT NOT NULL,
        area TEXT NOT NULL,
        landmark TEXT DEFAULT '',
        check_type TEXT NOT NULL DEFAULT 'general',
        notes TEXT DEFAULT '',
        likes INTEGER NOT NULL DEFAULT 1,
        dislikes INTEGER NOT NULL DEFAULT 0,
        report_count INTEGER NOT NULL DEFAULT 1,
        source_url TEXT DEFAULT '',
        is_demo INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_checkpoints_expires ON checkpoints(expires_at);
      CREATE INDEX IF NOT EXISTS idx_checkpoints_city ON checkpoints(city);

      CREATE TABLE IF NOT EXISTS checkpoint_photos (
        id TEXT PRIMARY KEY,
        checkpoint_id TEXT NOT NULL,
        filename TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (checkpoint_id) REFERENCES checkpoints(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_photos_checkpoint ON checkpoint_photos(checkpoint_id);

      CREATE TABLE IF NOT EXISTS checkpoint_votes (
        checkpoint_id TEXT NOT NULL,
        voter_id TEXT NOT NULL,
        vote INTEGER NOT NULL,
        ip_hash TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        PRIMARY KEY (checkpoint_id, voter_id),
        FOREIGN KEY (checkpoint_id) REFERENCES checkpoints(id) ON DELETE CASCADE
      );
    `);

    // Safe migration for databases created before ip_hash was added
    const voteCols = this._queryAll('PRAGMA table_info(checkpoint_votes)').map((c) => c.name);
    if (!voteCols.includes('ip_hash')) {
      this.db.run("ALTER TABLE checkpoint_votes ADD COLUMN ip_hash TEXT NOT NULL DEFAULT ''");
    }

    if (config.seedDemoPins && this._countAll() === 0) {
      this._seedSamples();
    }

    this.persistSync();
  }

  _countAll() {
    const res = this.db.exec('SELECT COUNT(*) FROM checkpoints');
    return res.length ? res[0].values[0][0] : 0;
  }

  _queryAll(sql, params = []) {
    const stmt = this.db.prepare(sql);
    stmt.bind(params);
    const rows = [];
    while (stmt.step()) {
      rows.push(stmt.getAsObject());
    }
    stmt.free();
    return rows;
  }

  _queryOne(sql, params = []) {
    const rows = this._queryAll(sql, params);
    return rows.length ? rows[0] : null;
  }

  _run(sql, params = []) {
    this.db.run(sql, params);
    this.schedulePersist();
  }

  schedulePersist() {
    this.dirty = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.persistSync();
    }, 150);
  }

  persistSync() {
    if (!this.db) return;
    const data = this.db.export();
    const tmpPath = `${config.dbPath}.tmp`;
    fs.writeFileSync(tmpPath, Buffer.from(data));
    fs.renameSync(tmpPath, config.dbPath);
    this.dirty = false;
  }

  _seedSamples() {
    const now = Date.now();
    const samples = [
      {
        lat: 28.6315,
        lng: 77.2167,
        city: 'New Delhi',
        area: 'Connaught Place Outer Circle',
        landmark: 'Near Rajiv Chowk Gate 6',
        check_type: 'documents',
        notes: 'Checking RC, insurance, and PUC papers. Keep documents ready.',
        likes: 4,
        dislikes: 0,
        report_count: 3,
        ttlMin: 155,
      },
      {
        lat: 28.5672,
        lng: 77.2100,
        city: 'New Delhi',
        area: 'AIIMS Flyover Approach',
        landmark: 'Towards Ring Road South',
        check_type: 'helmet',
        notes: 'Regular two-wheeler helmet and license check.',
        likes: 2,
        dislikes: 1,
        report_count: 2,
        ttlMin: 130,
      },
      {
        lat: 19.0596,
        lng: 72.8295,
        city: 'Mumbai',
        area: 'Bandra Reclamation',
        landmark: 'Near Sea Link toll entry',
        check_type: 'speed',
        notes: 'Speed interceptor parked on left shoulder.',
        likes: 3,
        dislikes: 0,
        report_count: 2,
        ttlMin: 165,
      },
      {
        lat: 12.9716,
        lng: 77.5946,
        city: 'Bengaluru',
        area: 'MG Road Junction',
        landmark: 'Opposite Metro Station entrance',
        check_type: 'general',
        notes: 'Sample demo pin — traffic check active during peak hours.',
        likes: 2,
        dislikes: 0,
        report_count: 1,
        ttlMin: 150,
      },
    ];

    for (const s of samples) {
      const id = crypto.randomUUID();
      this.db.run(
        `INSERT INTO checkpoints
          (id, lat, lng, city, area, landmark, check_type, notes, likes, dislikes, report_count, source_url, is_demo, created_at, updated_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
        [
          id,
          s.lat,
          s.lng,
          s.city,
          s.area,
          s.landmark,
          s.check_type,
          s.notes,
          s.likes,
          s.dislikes,
          s.report_count,
          `https://www.google.com/maps?q=${s.lat},${s.lng}`,
          now - 18 * 60000,
          now - 5 * 60000,
          now + s.ttlMin * 60000,
        ]
      );
    }
  }

  _hydrate(row, voterId = null, refLat = null, refLng = null) {
    if (!row) return null;
    const photos = this._queryAll(
      'SELECT id, filename, created_at FROM checkpoint_photos WHERE checkpoint_id = ? ORDER BY created_at DESC',
      [row.id]
    ).map((p) => ({
      id: p.id,
      url: `/api/uploads/${p.filename}`,
      createdAt: p.created_at,
    }));

    let userVote = 0;
    if (voterId) {
      const v = this._queryOne(
        'SELECT vote FROM checkpoint_votes WHERE checkpoint_id = ? AND voter_id = ?',
        [row.id, voterId]
      );
      if (v) userVote = v.vote;
    }

    const distanceMeters =
      refLat !== null && refLng !== null
        ? Math.round(haversineMeters(refLat, refLng, row.lat, row.lng))
        : null;

    return {
      id: row.id,
      lat: row.lat,
      lng: row.lng,
      city: row.city,
      area: row.area,
      landmark: row.landmark || '',
      checkType: row.check_type,
      notes: row.notes || '',
      likes: row.likes,
      dislikes: row.dislikes,
      reportCount: row.report_count,
      sourceUrl: row.source_url || `https://www.google.com/maps?q=${row.lat},${row.lng}`,
      googleMapsUrl: `https://www.google.com/maps/search/?api=1&query=${row.lat},${row.lng}`,
      isDemo: Boolean(row.is_demo),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      expiresAt: row.expires_at,
      photos,
      userVote,
      distanceMeters,
    };
  }

  listActive({ lat = null, lng = null, radiusKm = null, city = '', q = '', checkType = '', hasPhoto = false, voterId = null } = {}) {
    const now = Date.now();
    const clauses = ['expires_at > ?'];
    const params = [now];

    if (city) {
      const name = city.toLowerCase().trim();
      const alternatives = {
        delhi: ['delhi'], 'new delhi': ['delhi'],
        bengaluru: ['bengaluru', 'bangalore'], bangalore: ['bengaluru', 'bangalore'],
        mumbai: ['mumbai', 'bombay'], bombay: ['mumbai', 'bombay'],
        kolkata: ['kolkata', 'calcutta'], calcutta: ['kolkata', 'calcutta'],
        chennai: ['chennai', 'madras'], madras: ['chennai', 'madras'],
      };
      const names = alternatives[name] || [name];
      clauses.push('(' + names.map(() => 'LOWER(city) LIKE ?').join(' OR ') + ')');
      params.push(...names.map(n => `%${n}%`));
    }
    if (checkType && ALLOWED_CHECK_TYPES.has(checkType)) {
      clauses.push('check_type = ?');
      params.push(checkType);
    }
    if (q) {
      const like = `%${q.toLowerCase()}%`;
      clauses.push('(LOWER(city) LIKE ? OR LOWER(area) LIKE ? OR LOWER(landmark) LIKE ? OR LOWER(notes) LIKE ?)');
      params.push(like, like, like, like);
    }

    const rows = this._queryAll(
      `SELECT * FROM checkpoints WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC`,
      params
    );

    let items = rows.map((r) => this._hydrate(r, voterId, lat, lng));

    if (hasPhoto) {
      items = items.filter((item) => item.photos.length > 0);
    }

    if (lat !== null && lng !== null) {
      if (radiusKm !== null && radiusKm > 0) {
        const maxMeters = radiusKm * 1000;
        items = items.filter((item) => item.distanceMeters <= maxMeters);
      }
      items.sort((a, b) => a.distanceMeters - b.distanceMeters);
    }

    return items;
  }

  getById(id, voterId = null) {
    const row = this._queryOne('SELECT * FROM checkpoints WHERE id = ? AND expires_at > ?', [id, Date.now()]);
    return this._hydrate(row, voterId);
  }

  findNearbyActive(lat, lng, radiusMeters = config.mergeRadiusMeters) {
    const now = Date.now();
    const rows = this._queryAll('SELECT * FROM checkpoints WHERE expires_at > ?', [now]);
    let closest = null;
    let closestDist = Infinity;

    for (const row of rows) {
      const dist = haversineMeters(lat, lng, row.lat, row.lng);
      if (dist <= radiusMeters && dist < closestDist) {
        closest = row;
        closestDist = dist;
      }
    }

    return closest ? { row: closest, distanceMeters: Math.round(closestDist) } : null;
  }

  createOrMerge({ lat, lng, city, area, landmark, checkType, notes, sourceUrl, ttlMinutes, photoFilename, voterId }) {
    const now = Date.now();
    const safeType = ALLOWED_CHECK_TYPES.has(checkType) ? checkType : 'general';
    const safeTtl = Math.min(config.maxTtlMinutes, Math.max(config.minTtlMinutes, ttlMinutes || config.defaultTtlMinutes));
    const nearby = this.findNearbyActive(lat, lng, config.mergeRadiusMeters);

    if (nearby) {
      const existing = nearby.row;
      const newCount = existing.report_count + 1;
      // Gently refine coordinate with weighted average toward new report
      const weight = Math.min(existing.report_count, 5);
      const mergedLat = roundCoord((existing.lat * weight + lat) / (weight + 1));
      const mergedLng = roundCoord((existing.lng * weight + lng) / (weight + 1));

      // Extend expiry toward fresh TTL from now (capped at maxTtlMinutes from now)
      const extendedExpires = Math.max(existing.expires_at, now + safeTtl * 60000);
      const cappedExpires = Math.min(extendedExpires, now + config.maxTtlMinutes * 60000);

      // Merge notes cleanly without duplicating identical text
      let mergedNotes = existing.notes || '';
      const cleanNewNote = (notes || '').trim();
      if (cleanNewNote && !mergedNotes.toLowerCase().includes(cleanNewNote.toLowerCase())) {
        mergedNotes = mergedNotes ? `${mergedNotes} | ${cleanNewNote}` : cleanNewNote;
        if (mergedNotes.length > 500) mergedNotes = mergedNotes.slice(0, 497) + '...';
      }

      const mergedLandmark = existing.landmark || (landmark || '').trim();

      // Check if voter already voted on this pin
      let likes = existing.likes;
      let dislikes = existing.dislikes;
      if (voterId) {
        const prevVote = this._queryOne(
          'SELECT vote FROM checkpoint_votes WHERE checkpoint_id = ? AND voter_id = ?',
          [existing.id, voterId]
        );
        if (!prevVote) {
          this.db.run(
            'INSERT INTO checkpoint_votes (checkpoint_id, voter_id, vote, created_at) VALUES (?, ?, 1, ?)',
            [existing.id, voterId, now]
          );
          likes += 1;
        } else if (prevVote.vote === -1) {
          this.db.run(
            'UPDATE checkpoint_votes SET vote = 1, created_at = ? WHERE checkpoint_id = ? AND voter_id = ?',
            [now, existing.id, voterId]
          );
          dislikes = Math.max(0, dislikes - 1);
          likes += 1;
        }
      } else {
        likes += 1;
      }

      this.db.run(
        `UPDATE checkpoints
         SET lat = ?, lng = ?, landmark = ?, notes = ?, likes = ?, dislikes = ?, report_count = ?, updated_at = ?, expires_at = ?
         WHERE id = ?`,
        [mergedLat, mergedLng, mergedLandmark, mergedNotes, likes, dislikes, newCount, now, cappedExpires, existing.id]
      );

      let photoRejected = false;
      if (photoFilename) {
        const photoCount = this._queryOne(
          'SELECT COUNT(*) as c FROM checkpoint_photos WHERE checkpoint_id = ?',
          [existing.id]
        ).c;
        if (photoCount < config.maxPhotosPerPin) {
          this.db.run(
            'INSERT INTO checkpoint_photos (id, checkpoint_id, filename, created_at) VALUES (?, ?, ?, ?)',
            [crypto.randomUUID(), existing.id, photoFilename, now]
          );
        } else {
          photoRejected = true;
        }
      }

      this.schedulePersist();
      return {
        merged: true,
        distanceMeters: nearby.distanceMeters,
        photoRejected,
        checkpoint: this.getById(existing.id, voterId),
      };
    }

    // Create brand new checkpoint
    const id = crypto.randomUUID();
    const expiresAt = now + safeTtl * 60000;
    const cleanSource = sourceUrl || `https://www.google.com/maps?q=${lat},${lng}`;

    this.db.run(
      `INSERT INTO checkpoints
        (id, lat, lng, city, area, landmark, check_type, notes, likes, dislikes, report_count, source_url, is_demo, created_at, updated_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 1, ?, 0, ?, ?, ?)`,
      [id, roundCoord(lat), roundCoord(lng), city, area, landmark || '', safeType, notes || '', cleanSource, now, now, expiresAt]
    );

    if (voterId) {
      this.db.run(
        'INSERT OR REPLACE INTO checkpoint_votes (checkpoint_id, voter_id, vote, created_at) VALUES (?, ?, 1, ?)',
        [id, voterId, now]
      );
    }

    if (photoFilename) {
      this.db.run(
        'INSERT INTO checkpoint_photos (id, checkpoint_id, filename, created_at) VALUES (?, ?, ?, ?)',
        [crypto.randomUUID(), id, photoFilename, now]
      );
    }

    this.schedulePersist();
    return {
      merged: false,
      distanceMeters: 0,
      photoRejected: false,
      checkpoint: this.getById(id, voterId),
    };
  }

  castVote(checkpointId, voterId, vote, ipHash = '') {
    const now = Date.now();
    const row = this._queryOne('SELECT * FROM checkpoints WHERE id = ? AND expires_at > ?', [checkpointId, now]);
    if (!row) return { notFound: true };

    const prev = this._queryOne(
      'SELECT vote FROM checkpoint_votes WHERE checkpoint_id = ? AND voter_id = ?',
      [checkpointId, voterId]
    );

    const isToggleOff = Boolean(prev && prev.vote === vote);

    // Block duplicate "No" (dislike) votes from another voterId on the same IP hash
    // so one person can't wipe a valid pin using incognito windows / cleared localStorage.
    if (!isToggleOff && vote === -1 && ipHash) {
      const sameIpDislike = this._queryOne(
        'SELECT 1 FROM checkpoint_votes WHERE checkpoint_id = ? AND ip_hash = ? AND vote = -1 AND voter_id != ? LIMIT 1',
        [checkpointId, ipHash, voterId]
      );
      if (sameIpDislike) {
        return { duplicateIp: true };
      }
    }

    let likes = row.likes;
    let dislikes = row.dislikes;

    if (isToggleOff) {
      // Toggle off vote
      this.db.run(
        'DELETE FROM checkpoint_votes WHERE checkpoint_id = ? AND voter_id = ?',
        [checkpointId, voterId]
      );
      if (vote === 1) likes = Math.max(0, likes - 1);
      if (vote === -1) dislikes = Math.max(0, dislikes - 1);
    } else {
      if (prev) {
        if (prev.vote === 1) likes = Math.max(0, likes - 1);
        if (prev.vote === -1) dislikes = Math.max(0, dislikes - 1);
        this.db.run(
          'UPDATE checkpoint_votes SET vote = ?, ip_hash = ?, created_at = ? WHERE checkpoint_id = ? AND voter_id = ?',
          [vote, ipHash, now, checkpointId, voterId]
        );
      } else {
        this.db.run(
          'INSERT INTO checkpoint_votes (checkpoint_id, voter_id, vote, ip_hash, created_at) VALUES (?, ?, ?, ?, ?)',
          [checkpointId, voterId, vote, ipHash, now]
        );
      }
      if (vote === 1) likes += 1;
      if (vote === -1) dislikes += 1;
    }

    // Auto-remove checkpoint if dislikes hit removal threshold (default 4)
    if (dislikes >= config.maxDislikesRemove) {
      const photos = this._queryAll(
        'SELECT filename FROM checkpoint_photos WHERE checkpoint_id = ?',
        [checkpointId]
      ).map((p) => p.filename);

      this.db.run('DELETE FROM checkpoint_photos WHERE checkpoint_id = ?', [checkpointId]);
      this.db.run('DELETE FROM checkpoint_votes WHERE checkpoint_id = ?', [checkpointId]);
      this.db.run('DELETE FROM checkpoints WHERE id = ?', [checkpointId]);
      this.schedulePersist();

      return {
        removed: true,
        reason: 'community_dislikes',
        checkpointId,
        deletedFiles: photos,
      };
    }

    // Only refresh updated_at on fresh "Yes" confirmations, never on dislikes or toggle-offs
    const nextUpdatedAt = !isToggleOff && vote === 1 ? now : row.updated_at;
    this.db.run(
      'UPDATE checkpoints SET likes = ?, dislikes = ?, updated_at = ? WHERE id = ?',
      [likes, dislikes, nextUpdatedAt, checkpointId]
    );
    this.schedulePersist();

    return {
      removed: false,
      checkpoint: this.getById(checkpointId, voterId),
    };
  }

  purgeExpired() {
    const now = Date.now();
    const expired = this._queryAll('SELECT id FROM checkpoints WHERE expires_at <= ?', [now]);
    if (expired.length === 0) return { removedIds: [], deletedFiles: [] };

    const removedIds = expired.map((r) => r.id);
    const deletedFiles = [];

    for (const id of removedIds) {
      const photos = this._queryAll('SELECT filename FROM checkpoint_photos WHERE checkpoint_id = ?', [id]);
      for (const p of photos) deletedFiles.push(p.filename);
      this.db.run('DELETE FROM checkpoint_photos WHERE checkpoint_id = ?', [id]);
      this.db.run('DELETE FROM checkpoint_votes WHERE checkpoint_id = ?', [id]);
      this.db.run('DELETE FROM checkpoints WHERE id = ?', [id]);
    }

    this.schedulePersist();
    return { removedIds, deletedFiles };
  }

  getStats() {
    const now = Date.now();
    const row = this._queryOne(
      'SELECT COUNT(*) as activeCount, COALESCE(SUM(report_count), 0) as totalReports, COUNT(DISTINCT LOWER(city)) as cityCount FROM checkpoints WHERE expires_at > ?',
      [now]
    );
    return {
      activeCount: row ? row.activeCount : 0,
      totalReports: row ? row.totalReports : 0,
      cityCount: row ? row.cityCount : 0,
      timestamp: now,
    };
  }

  close() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.persistSync();
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }
}

module.exports = new CheckpointDB();

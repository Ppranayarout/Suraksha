/* Local raster map renderer. Coordinates use Web Mercator at integer zooms. */
(() => {
  'use strict';
  const limit = (v, a, b) => Math.max(a, Math.min(b, v));
  const coord = p => Array.isArray(p) ? { lat: p[0], lng: p[1] } : p;
  const size = z => 256 * 2 ** z;
  const imageCache = new Map();
  function loadTileImage(url) {
    const cached = imageCache.get(url);
    if (cached && (!cached.failedAt || Date.now() - cached.failedAt < 20000)) return cached.promise;
    const entry = {};
    entry.promise = new Promise((resolve, reject) => {
      const img = new Image();
      let timer;
      const finish = ok => {
        clearTimeout(timer);
        img.onload = img.onerror = null;
        if (ok) resolve(url);
        else { entry.failedAt = Date.now(); reject(new Error('Tile unavailable')); }
      };
      img.onload = () => finish(img.naturalWidth > 0);
      img.onerror = () => finish(false);
      timer = setTimeout(() => finish(false), 4000);
      img.src = url;
    });
    if (imageCache.size > 600) imageCache.delete(imageCache.keys().next().value);
    imageCache.set(url, entry);
    return entry.promise;
  }
  function tileUrls(layer, z, x, y) {
    const original = layer.url.replace('{z}', z).replace('{x}', x).replace('{y}', y);
    if (!layer.url.includes('World_Street_Map')) return [original];
    return [
      'https://tile.openstreetmap.org/' + z + '/' + x + '/' + y + '.png',
      original,
      'https://a.basemaps.cartocdn.com/light_all/' + z + '/' + x + '/' + y + '.png'
    ];
  }
  async function resolveTile(layer, z, x, y) {
    for (let depth = 0; depth <= Math.min(3, z - 1); depth++) {
      const factor = 2 ** depth;
      const px = Math.floor(x / factor), py = Math.floor(y / factor);
      const urls = tileUrls(layer, z - depth, px, py);
      let resolved = false;
      try {
        const url = await Promise.any(urls.map(async (candidate, index) => {
          if (index) await new Promise(resolve => setTimeout(resolve, index * 700));
          if (resolved) throw new Error('Tile already loaded');
          await loadTileImage(candidate);
          resolved = true;
          return candidate;
        }));
        return { url, factor, offsetX: x % factor, offsetY: y % factor };
      } catch (_) { /* Try a lower zoom. */ }
    }
    return null;
  }
  function project(p, z) {
    p = coord(p);
    const s = size(z), lat = limit(p.lat, -85.0511, 85.0511) * Math.PI / 180;
    return { x: (p.lng + 180) / 360 * s, y: (1 - Math.asinh(Math.tan(lat)) / Math.PI) / 2 * s };
  }
  function unproject(p, z) {
    const s = size(z);
    return { lat: Math.atan(Math.sinh(Math.PI * (1 - 2 * limit(p.y, 0, s) / s))) * 180 / Math.PI,
      lng: ((p.x / s * 360) % 360 + 360) % 360 - 180 };
  }
  function element(tag, cls, parent) {
    const el = document.createElement(tag);
    el.className = cls;
    if (parent) parent.appendChild(el);
    return el;
  }
  class MapView {
    constructor(id, options) {
      this.el = document.getElementById(id);
      this.el.classList.add('rc-map');
      this.center = coord(options.center);
      this.zoom = limit(options.zoom || 5, 2, 19);
      this.events = {};
      this.layers = new Set();
      this.markers = new Set();
      this.tiles = new Map();
      this.tilePane = element('div', 'rc-tiles', this.el);
      this.markerPane = element('div', 'rc-markers', this.el);
      this.popupPane = element('div', 'rc-popup-pane', this.el);
      this.credit = element('div', 'rc-credit', this.el);
      this.notice = element('div', 'rc-map-notice', this.el);
      this.notice.hidden = true;
      this.notice.textContent = 'Map tiles could not load. Check your connection or switch map style.';
      this.el.tabIndex = 0;
      this.el.setAttribute('aria-label', 'Interactive map. Use arrow keys to pan and plus or minus to zoom.');
      if (options.zoomControl) {
        const controls = element('div', 'rc-mini-controls', this.el);
        for (const [label, delta] of [['+', 1], ['−', -1]]) {
          const b = element('button', '', controls);
          b.type = 'button'; b.textContent = label; b.setAttribute('aria-label', delta > 0 ? 'Zoom in' : 'Zoom out');
          b.onclick = () => this.setView(this.center, this.zoom + delta);
        }
      }
      const point = e => {
        const r = this.el.getBoundingClientRect();
        return { x: e.clientX - r.left, y: e.clientY - r.top };
      };
      this.el.addEventListener('pointerdown', e => {
        if (e.button !== 0 || e.target.closest('button,a,.rc-marker,.rc-popup')) return;
        this.drag = { id: e.pointerId, p: point(e), center: project(this.center, this.zoom), moved: false };
        this.el.setPointerCapture(e.pointerId);
      });
      this.el.addEventListener('pointermove', e => {
        if (!this.drag || this.drag.id !== e.pointerId) return;
        const p = point(e), dx = p.x - this.drag.p.x, dy = p.y - this.drag.p.y;
        if (Math.abs(dx) + Math.abs(dy) > 4) this.drag.moved = true;
        if (this.drag.moved) {
          this.center = unproject({ x: this.drag.center.x - dx, y: this.drag.center.y - dy }, this.zoom);
          this.render();
        }
      });
      const end = e => {
        if (!this.drag || this.drag.id !== e.pointerId) return;
        const moved = this.drag.moved;
        this.drag = null;
        if (!moved && e.type === 'pointerup') { this.closePopup(); this.emit('click', { latlng: this.at(point(e)) }); }
      };
      this.el.addEventListener('pointerup', end);
      this.el.addEventListener('pointercancel', end);
      this.el.addEventListener('contextmenu', e => {
        if (e.target.closest('button,a,.rc-popup')) return;
        e.preventDefault(); this.emit('contextmenu', { latlng: this.at(point(e)) });
      });
      this.el.addEventListener('wheel', e => {
        if (e.target.closest('.rc-popup')) return;
        e.preventDefault();
        if (Date.now() - (this.lastWheel || 0) < 180) return;
        this.lastWheel = Date.now();
        this.zoomAt(this.zoom + (e.deltaY < 0 ? 1 : -1), point(e));
      }, { passive: false });
      this.el.addEventListener('dblclick', e => {
        if (e.target.closest('button,a,.rc-marker,.rc-popup')) return;
        this.zoomAt(this.zoom + 1, point(e));
      });
      this.el.addEventListener('keydown', e => {
        if (e.target !== this.el) return;
        const d = { ArrowLeft: [-80, 0], ArrowRight: [80, 0], ArrowUp: [0, -80], ArrowDown: [0, 80] }[e.key];
        if (d) {
          e.preventDefault(); const c = project(this.center, this.zoom);
          this.setView(unproject({ x: c.x + d[0], y: c.y + d[1] }, this.zoom), this.zoom);
        } else if (['+', '=', '-'].includes(e.key)) {
          e.preventDefault(); this.setView(this.center, this.zoom + (e.key === '-' ? -1 : 1));
        }
      });
      if (window.ResizeObserver) new ResizeObserver(() => this.render()).observe(this.el);
      else window.addEventListener('resize', () => this.render());
      this.render();
    }
    on(name, fn) { (this.events[name] ||= []).push(fn); return this; }
    emit(name, e) { for (const fn of this.events[name] || []) fn(e); }
    getZoom() { return this.zoom; }
    getCenter() { return this.center; }
    setView(p, z) { this.center = coord(p); this.zoom = limit(Math.round(z), 2, 19); this.render(); return this; }
    flyTo(p, z) { return this.setView(p, z); }
    panTo(p) { return this.setView(p, this.zoom); }
    setZoom(z) { return this.setView(this.center, z); }
    zoomIn() { return this.setZoom(this.zoom + 1); }
    zoomOut() { return this.setZoom(this.zoom - 1); }
    invalidateSize() { this.render(); return this; }
    at(p) {
      const c = project(this.center, this.zoom);
      return unproject({ x: c.x + p.x - this.el.clientWidth / 2, y: c.y + p.y - this.el.clientHeight / 2 }, this.zoom);
    }
    screen(p) {
      const c = project(this.center, this.zoom), q = project(p, this.zoom), s = size(this.zoom);
      let dx = q.x - c.x;
      if (dx > s / 2) dx -= s;
      if (dx < -s / 2) dx += s;
      return { x: this.el.clientWidth / 2 + dx, y: this.el.clientHeight / 2 + q.y - c.y };
    }
    zoomAt(z, p) {
      z = limit(z, 2, 19);
      const q = project(this.at(p), z);
      this.setView(unproject({ x: q.x - p.x + this.el.clientWidth / 2, y: q.y - p.y + this.el.clientHeight / 2 }, z), z);
    }
    fitBounds(points, opts = {}) {
      if (!points.length) return this;
      const tl = opts.paddingTopLeft || [20, 20], br = opts.paddingBottomRight || [20, 20];
      for (let z = opts.maxZoom || 15; z >= 2; z--) {
        const ps = points.map(p => project(p, z));
        const xs = ps.map(p => p.x), ys = ps.map(p => p.y);
        const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
        if (z === 2 || (x1 - x0 <= this.el.clientWidth - tl[0] - br[0] && y1 - y0 <= this.el.clientHeight - tl[1] - br[1])) {
          return this.setView(unproject({ x: (x0 + x1 - tl[0] + br[0]) / 2, y: (y0 + y1 - tl[1] + br[1]) / 2 }, z), z);
        }
      }
      return this;
    }
    removeLayer(layer) {
      this.layers.delete(layer); this.markers.delete(layer);
      if (layer.el) layer.el.remove();
      if (layer === this.popupMarker) this.closePopup();
      layer.map = null; this.render(); return this;
    }
    closePopup() { this.popupPane.replaceChildren(); this.popupMarker = null; }
    render() {
      const w = this.el.clientWidth, h = this.el.clientHeight;
      if (!w || !h) return;
      const layer = [...this.layers][0];
      if (layer) {
        this.credit.textContent = layer.options.attribution.replace(/&copy;/g, '©').replace(/&mdash;/g, '—');
        const c = project(this.center, this.zoom), left = c.x - w / 2, top = c.y - h / 2;
        const n = 2 ** this.zoom, needed = new Set();
        for (let y = Math.floor(top / 256); y <= Math.floor((top + h) / 256); y++) {
          if (y < 0 || y >= n) continue;
          for (let x = Math.floor(left / 256); x <= Math.floor((left + w) / 256); x++) {
            const key = [layer.url, this.zoom, x, y].join('|'); needed.add(key);
            let img = this.tiles.get(key);
            if (!img) {
              img = element('div', 'rc-tile', this.tilePane);
              const tx = ((x % n) + n) % n;
              this.tiles.set(key, img);
              this.loadTile(img, key, layer, this.zoom, tx, y);
            }
            img.style.transform = 'translate(' + Math.round(x * 256 - left) + 'px,' + Math.round(y * 256 - top) + 'px)';
          }
        }
        for (const [key, img] of this.tiles) if (!needed.has(key)) { img.remove(); this.tiles.delete(key); }
        this.updateNotice();
      } else {
        for (const img of this.tiles.values()) img.remove();
        this.tiles.clear();
      }
      for (const m of this.markers) m.position();
      if (this.popupMarker) this.placePopup();
    }
    updateNotice() {
      const tiles = [...this.tiles.values()];
      const failed = tiles.filter(i => i.dataset.failed).length;
      this.notice.hidden = !tiles.length || !failed;
      if (failed) this.notice.textContent = failed === tiles.length
        ? 'Map tiles could not load. Check your connection or switch map style.'
        : 'Some map tiles could not load. Retrying automatically.';
    }
    async loadTile(tile, key, layer, z, x, y) {
      const result = await resolveTile(layer, z, x, y);
      if (this.tiles.get(key) !== tile) return;
      if (result) {
        tile.style.backgroundImage = 'url("' + result.url + '")';
        tile.style.backgroundSize = (256 * result.factor) + 'px ' + (256 * result.factor) + 'px';
        tile.style.backgroundPosition = (-256 * result.offsetX) + 'px ' + (-256 * result.offsetY) + 'px';
        tile.dataset.loaded = '1';
        delete tile.dataset.failed;
      } else {
        tile.dataset.failed = '1';
      }
      this.updateNotice();
      if (!result || result.factor > 1) {
        setTimeout(() => {
          if (this.tiles.get(key) === tile) this.loadTile(tile, key, layer, z, x, y);
        }, 30000);
      }
    }
    placePopup() {
      const p = this.screen(this.popupMarker.latlng);
      const box = this.popupPane.firstElementChild;
      if (box) { box.style.left = p.x + 'px'; box.style.top = p.y + 'px'; }
    }
  }
  class Marker {
    constructor(p, options = {}) { this.latlng = coord(p); this.options = options; this.events = {}; }
    addTo(map) {
      this.map = map; map.markers.add(this);
      this.el = element('div', 'rc-marker', map.markerPane);
      this.setIcon(this.options.icon);
      if (this.popup) this.el.tabIndex = 0;
      this.el.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); this.el.click(); }
      });
      this.el.addEventListener('click', e => {
        e.stopPropagation();
        if (this.wasDragged) { this.wasDragged = false; return; }
        this.emit('click', { target: this });
        if (this.popup) this.openPopup();
      });
      if (this.options.draggable) {
        this.el.classList.add('rc-draggable');
        this.el.addEventListener('pointerdown', e => {
          e.stopPropagation(); this.el.setPointerCapture(e.pointerId); this.dragging = true; this.wasDragged = false;
        });
        this.el.addEventListener('pointermove', e => {
          if (!this.dragging) return;
          const r = map.el.getBoundingClientRect();
          this.latlng = map.at({ x: e.clientX - r.left, y: e.clientY - r.top }); this.wasDragged = true; this.position();
        });
        this.el.addEventListener('pointerup', () => {
          this.dragging = false; if (this.wasDragged) this.emit('dragend', { target: this });
        });
        this.el.addEventListener('pointercancel', () => { this.dragging = false; });
      }
      this.position(); return this;
    }
    on(name, fn) { (this.events[name] ||= []).push(fn); return this; }
    emit(name, e) { for (const fn of this.events[name] || []) fn(e); }
    getLatLng() { return this.latlng; }
    setLatLng(p) { this.latlng = coord(p); this.position(); return this; }
    setIcon(icon) {
      this.icon = icon;
      if (this.el) {
        if (icon) { this.el.innerHTML = icon.html || ''; this.el.className = 'rc-marker ' + (icon.className || ''); }
        else { this.el.className = 'rc-marker rc-default-pin rc-draggable'; this.el.textContent = '●'; }
      }
      this.position(); return this;
    }
    position() {
      if (!this.map || !this.el) return;
      const p = this.map.screen(this.latlng), anchor = this.icon?.iconAnchor || [12, 24];
      this.el.style.left = (p.x - anchor[0]) + 'px'; this.el.style.top = (p.y - anchor[1]) + 'px';
    }
    bindPopup(fn) {
      this.popup = fn;
      if (this.el) { this.el.tabIndex = 0; this.el.setAttribute('role', 'button'); this.el.setAttribute('aria-label', 'Open checkpoint'); }
      return this;
    }
    openPopup() {
      if (!this.map || !this.popup) return this;
      const m = this.map; m.closePopup(); m.popupMarker = this;
      const box = element('div', 'rc-popup', m.popupPane);
      const close = element('button', 'rc-popup-close', box);
      close.type = 'button'; close.textContent = '×'; close.setAttribute('aria-label', 'Close popup'); close.onclick = () => m.closePopup();
      const body = element('div', '', box); body.innerHTML = typeof this.popup === 'function' ? this.popup() : this.popup;
      m.placePopup(); return this;
    }
  }
  window.L = {
    map: (id, options) => new MapView(id, options),
    marker: (p, options) => new Marker(p, options),
    divIcon: options => options,
    latLngBounds: points => points,
    tileLayer: (url, options) => ({ url, options, addTo(map) { this.map = map; map.layers.add(this); map.render(); return this; } })
  };
})();

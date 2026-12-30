(() => {
  "use strict";

  // -------------------------------------------------------------------------
  // State & Config
  // -------------------------------------------------------------------------
  const state = {
    config: {
      googleMapsApiKey: null,
      googleMapsMapId: "DEMO_MAP_ID",
      mergeRadiusMeters: 150,
      defaultTtlMinutes: 150,
      minTtlMinutes: 120,
      maxTtlMinutes: 180,
      maxDislikesRemove: 4,
      maxUploadMb: 5,
    },
    useGoogleMaps: false,
    voterId: getOrCreateVoterId(),
    checkpoints: [],
    stats: { activeCount: 0, totalReports: 0, cityCount: 0 },
    selectedId: null,
    userLoc: null, // { lat, lng }
    filters: {
      city: "",
      type: "",
      hasPhoto: false,
      q: "",
    },
    tileMode: "street", // street | satellite
    picked: null, // { lat, lng, sourceUrl }
    selectedCheckType: "general",
    selectedPhotoBlob: null,
    selectedPhotoName: "checkpoint.jpg",
    // Map objects
    leafletMap: null,
    leafletBaseLayer: null,
    leafletMarkers: new Map(),
    leafletUserMarker: null,
    pickerLeafletMap: null,
    pickerLeafletMarker: null,
    // Google Maps objects
    gmap: null,
    gmapMarkers: new Map(),
    gmapUserMarker: null,
    gmapInfoWindow: null,
    pickerGmap: null,
    pickerGmapMarker: null,
  };

  const TYPE_META = {
    general: { label: "General check", short: "General", glyph: "!" },
    documents: { label: "Documents", short: "Docs", glyph: "D" },
    helmet: { label: "Helmet / seat belt", short: "Helmet", glyph: "H" },
    speed: { label: "Speed check", short: "Speed", glyph: "S" },
    breathalyzer: { label: "Alcohol test", short: "Alcohol", glyph: "A" },
  };

  function initialCityView() {
    const fallback = {
      city: "Bhubaneswar",
      lat: 20.2961,
      lng: 85.8245,
      zoom: 12,
    };
    try {
      const saved = JSON.parse(
        localStorage.getItem("Suraksha_city_view") || "null",
      );
      if (
        saved &&
        typeof saved.city === "string" &&
        saved.city.trim() &&
        Number.isFinite(saved.lat) &&
        Math.abs(saved.lat) <= 85 &&
        Number.isFinite(saved.lng) &&
        Math.abs(saved.lng) <= 180
      )
        return { ...saved, zoom: 12 };
    } catch (_) {}
    return fallback;
  }
  const DEFAULT_CENTER = initialCityView();

  // -------------------------------------------------------------------------
  // DOM Helpers
  // -------------------------------------------------------------------------
  const $ = (id) => document.getElementById(id);
  let citySelectionVersion = 0;
  function cityName(value) {
    return String(value || "")
      .trim()
      .replace(
        /\s+(municipal corporation|municipal council|city corporation|municipality)$/i,
        "",
      )
      .trim();
  }
  function cityKey(value) {
    const name = cityName(value).toLowerCase().replace(/\s+/g, " ");
    const aliases = {
      "new delhi": "delhi",
      bangalore: "bengaluru",
      bombay: "mumbai",
      calcutta: "kolkata",
      madras: "chennai",
    };
    return aliases[name] || name;
  }
  function sameCity(a, b) {
    return Boolean(cityKey(a) && cityKey(a) === cityKey(b));
  }
  function viewCity(city, coords, source = "") {
    city = cityName(city);
    if (!city) return;
    citySelectionVersion++;
    const changed = !sameCity(state.filters.city, city);
    state.filters.city = city;
    const center = coords || (source === "gps" ? state.userLoc : null);
    if (center && Number.isFinite(center.lat) && Number.isFinite(center.lng)) {
      try {
        localStorage.setItem(
          "Suraksha_city_view",
          JSON.stringify({
            city,
            lat: Math.round(center.lat * 10) / 10,
            lng: Math.round(center.lng * 10) / 10,
          }),
        );
      } catch (_) {}
    }
    document.querySelector(".side-panel").classList.add("city-selected");
    $("currentCityLabel").textContent = city;
    $("locationStatusText").textContent =
      source === "gps"
        ? "Showing your city · GPS"
        : "Showing checkpoints in " + city;
    if (changed) {
      state.checkpoints = [];
      state.selectedId = null;
      renderList();
      syncMapMarkers();
    }
    if (coords) panTo(coords.lat, coords.lng, coords.zoom || 12);
    fetchCheckpoints();
  }
  function centerOnMyLocation() {
    if (!state.gmap || !state.userLoc) return;
    state.followingUser = true;
    const mapRect = $("map").getBoundingClientRect();
    const header = document.querySelector(".top-bar").getBoundingClientRect();
    const panel = $("sidePanel").getBoundingClientRect();
    const mobile = window.innerWidth <= 820;
    const left = mobile
      ? mapRect.left
      : Math.min(panel.right + 12, mapRect.right);
    const right = mapRect.right;
    const top = Math.min(header.bottom + 8, mapRect.bottom);
    const bottom = mobile ? Math.max(top, panel.top - 8) : mapRect.bottom;
    const targetX = (left + right) / 2 - mapRect.left;
    const targetY = (top + bottom) / 2 - mapRect.top;
    state.gmap.setCenter(state.userLoc);
    state.gmap.setZoom(15);
    requestAnimationFrame(() => {
      state.gmap.panBy(
        mapRect.width / 2 - targetX,
        mapRect.height / 2 - targetY,
      );
    });
  }

  function getOrCreateVoterId() {
    try {
      let id = localStorage.getItem("rc_voter_id");
      if (!id || !/^[a-zA-Z0-9_-]{8,64}$/.test(id)) {
        id =
          "v_" +
          (crypto.randomUUID
            ? crypto.randomUUID().replace(/-/g, "")
            : Math.random().toString(36).slice(2) + Date.now().toString(36));
        localStorage.setItem("rc_voter_id", id);
      }
      return id;
    } catch (_) {
      return "v_" + Math.random().toString(36).slice(2, 18);
    }
  }

  function escapeHtml(str) {
    if (str === null || str === undefined) return "";
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function haversineMeters(lat1, lng1, lat2, lng2) {
    const R = 6371000;
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function formatDistance(meters) {
    if (meters === null || meters === undefined || Number.isNaN(meters))
      return "";
    if (meters < 1000) return `${Math.round(meters)} m`;
    if (meters < 10000) return `${(meters / 1000).toFixed(1)} km`;
    return `${Math.round(meters / 1000)} km`;
  }

  function formatTimeLeft(expiresAt) {
    const diffMs = expiresAt - Date.now();
    if (diffMs <= 0) return { text: "Expiring...", pct: 0, expiring: true };
    const totalMin = Math.ceil(diffMs / 60000);
    const hrs = Math.floor(totalMin / 60);
    const mins = totalMin % 60;
    const text = hrs > 0 ? `${hrs}h ${mins}m left` : `${mins}m left`;
    const maxWindow = state.config.maxTtlMinutes * 60000;
    const pct = Math.max(4, Math.min(100, (diffMs / maxWindow) * 100));
    return { text, pct, expiring: totalMin <= 25 };
  }

  function formatAgo(timestamp) {
    const diffMin = Math.max(0, Math.floor((Date.now() - timestamp) / 60000));
    if (diffMin < 1) return "Just now";
    if (diffMin < 60) return `${diffMin}m ago`;
    const hrs = Math.floor(diffMin / 60);
    return `${hrs}h ago`;
  }

  function showToast(message, type = "default", duration = 3800) {
    const stack = $("toastStack");
    const el = document.createElement("div");
    el.className = `toast ${type}`;
    el.textContent = message;
    stack.appendChild(el);
    setTimeout(() => {
      el.style.opacity = "0";
      el.style.transition = "opacity 0.2s ease";
      setTimeout(() => el.remove(), 220);
    }, duration);
  }

  // -------------------------------------------------------------------------
  // Map Initialization (Dual Engine: Google Maps if key set, else Leaflet)
  // -------------------------------------------------------------------------
  function loadGoogleMapsScript(apiKey) {
    return new Promise((resolve, reject) => {
      if (window.google?.maps?.importLibrary) return resolve();
      const s = document.createElement("script");
      const timer = setTimeout(
        () => reject(new Error("Google Maps timed out")),
        15000,
      );
      window.roadcheckMapsReady = () => {
        clearTimeout(timer);
        resolve();
      };
      s.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(apiKey)}&loading=async&callback=roadcheckMapsReady`;
      s.async = true;
      s.defer = true;
      s.onerror = () => {
        clearTimeout(timer);
        reject(new Error("Google Maps failed to load"));
      };
      document.head.appendChild(s);
    });
  }

  function showGoogleSetup(message) {
    document.querySelector(".app-shell").classList.remove("google-ready");
    if (window.innerWidth <= 820) $("sidePanel").classList.add("collapsed");
    $("googleMapSetupMessage").textContent = message;
    $("googleMapSetup").classList.remove("hidden");
    $("mapEnginePill").textContent = "Google Maps setup";
  }

  async function initMapEngine() {
    if (!state.config.googleMapsApiKey) {
      showGoogleSetup(
        "Add your Google Maps JavaScript API key to the project’s .env file to display the map.",
      );
      return;
    }
    let authFailed = false;
    window.gm_authFailure = () => {
      authFailed = true;
      state.useGoogleMaps = false;
      showGoogleSetup(
        "Google Maps could not authorize this key. Check your Google Maps project setup, then restart the server.",
      );
    };
    try {
      await loadGoogleMapsScript(state.config.googleMapsApiKey);
      await google.maps.importLibrary("maps");
      await google.maps.importLibrary("marker");
      if (authFailed) return;
      state.useGoogleMaps = true;
      initGoogleMainMap();
      document.querySelector(".app-shell").classList.add("google-ready");
      $("mapEnginePill").textContent = "Google Maps";
    } catch (_) {
      state.useGoogleMaps = false;
      showGoogleSetup(
        "Google Maps could not load. Check your connection and API key setup, then restart the server.",
      );
    }
  }

  function createGoogleMarker(options) {
    const content = document.createElement("div");
    const native = new google.maps.marker.AdvancedMarkerElement({
      map: options.map,
      position: options.position,
      title: options.title || "",
      gmpDraggable: Boolean(options.draggable),
      content,
    });
    const paint = (icon) => {
      if (options.isUserLocation) {
        content.className = "google-user-dot";
        return;
      }
      content.className = "google-check-pin";
      content.style.setProperty("--pin-color", icon?.fillColor || "#ea580c");
      content.style.setProperty(
        "--pin-width",
        (icon?.scale || 12) * 2 + 10 + "px",
      );
      content.innerHTML =
        '<svg viewBox="0 0 36 48" aria-hidden="true"><path d="M18 1C8.6 1 1 8.5 1 18c0 12 17 29 17 29s17-17 17-29C35 8.5 27.4 1 18 1Z" fill="currentColor" stroke="white" stroke-width="2"/><circle cx="18" cy="18" r="7" fill="white"/></svg>';
      if (options.label?.text) {
        const label = document.createElement("span");
        label.textContent = options.label.text;
        content.appendChild(label);
      }
    };
    paint(options.icon);
    return {
      native,
      setMap: (map) => {
        native.map = map;
      },
      setPosition: (position) => {
        native.position = position;
      },
      setIcon: (icon) => paint(icon),
      addListener: (name, fn) => native.addListener(name, fn),
    };
  }
  function createLeafletTileLayer(mode) {
    if (mode === "satellite") {
      return L.tileLayer(
        "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
        {
          attribution: "Tiles © Esri",
          maxZoom: 19,
        },
      );
    }
    return L.tileLayer(
      "https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}",
      {
        attribution: "© OpenStreetMap contributors · © CARTO · Esri",
        maxZoom: 19,
      },
    );
  }

  function initLeafletMainMap() {
    state.leafletMap = L.map("map", {
      zoomControl: false,
      center: [DEFAULT_CENTER.lat, DEFAULT_CENTER.lng],
      zoom: DEFAULT_CENTER.zoom,
    });

    state.leafletBaseLayer = createLeafletTileLayer(state.tileMode).addTo(
      state.leafletMap,
    );

    // Right-click (or long press) on map opens report modal at that exact spot
    state.leafletMap.on("contextmenu", (e) => {
      openReportModal({ lat: e.latlng.lat, lng: e.latlng.lng });
    });
  }

  function initGoogleMainMap() {
    state.gmap = new google.maps.Map($("map"), {
      mapId: state.config.googleMapsMapId,
      center: { lat: DEFAULT_CENTER.lat, lng: DEFAULT_CENTER.lng },
      zoom: DEFAULT_CENTER.zoom,
      mapTypeControl: false,
      zoomControl: false,
      streetViewControl: false,
      fullscreenControl: false,
      zoomControlOptions: { position: google.maps.ControlPosition.RIGHT_TOP },
    });
    state.gmapInfoWindow = new google.maps.InfoWindow();
    state.gmap.addListener("rightclick", (e) => {
      openReportModal({ lat: e.latLng.lat(), lng: e.latLng.lng() });
    });
    state.gmap.addListener("dragstart", () => {
      state.followingUser = false;
    });
  }

  function panTo(lat, lng, zoom = 13) {
    state.followingUser = false;
    if (state.useGoogleMaps && state.gmap) {
      state.gmap.panTo({ lat, lng });
      state.gmap.setZoom(zoom);
    } else if (state.leafletMap) {
      state.leafletMap.flyTo([lat, lng], zoom, { duration: 0.7 });
    }
  }

  function fitAllVisiblePins() {
    if (state.checkpoints.length === 0) {
      if (!state.filters.city) {
        list.innerHTML =
          '<div class="empty-state"><h3>Choose your city</h3><p>Use Near Me or search for a city to see local checkpoints.</p></div>';
        return;
      }
      panTo(DEFAULT_CENTER.lat, DEFAULT_CENTER.lng, DEFAULT_CENTER.zoom);
      return;
    }
    if (state.useGoogleMaps && state.gmap) {
      const bounds = new google.maps.LatLngBounds();
      state.checkpoints.forEach((cp) =>
        bounds.extend({ lat: cp.lat, lng: cp.lng }),
      );
      if (state.checkpoints.length === 1) {
        panTo(state.checkpoints[0].lat, state.checkpoints[0].lng, 15);
      } else {
        state.gmap.fitBounds(bounds, {
          top: 80,
          right: 60,
          bottom: 60,
          left: window.innerWidth > 820 ? 420 : 40,
        });
      }
      return;
    }
    if (state.leafletMap) {
      const bounds = L.latLngBounds(
        state.checkpoints.map((cp) => [cp.lat, cp.lng]),
      );
      state.leafletMap.fitBounds(bounds, {
        paddingTopLeft: [window.innerWidth > 820 ? 420 : 36, 90],
        paddingBottomRight: [40, window.innerWidth > 820 ? 40 : 320],
        maxZoom: 15,
      });
    }
  }

  function renderUserLocationMarker() {
    if (!state.userLoc) return;
    if (state.useGoogleMaps && state.gmap) {
      if (state.gmapUserMarker) state.gmapUserMarker.setMap(null);
      state.gmapUserMarker = createGoogleMarker({
        map: state.gmap,
        position: state.userLoc,
        title: "Your location",
        isUserLocation: true,
        icon: {
          scale: 8,
          fillColor: "#0284c7",
          fillOpacity: 1,
          strokeColor: "#ffffff",
          strokeWeight: 3,
        },
      });
      return;
    }
    if (state.leafletMap) {
      if (state.leafletUserMarker)
        state.leafletMap.removeLayer(state.leafletUserMarker);
      state.leafletUserMarker = L.marker(
        [state.userLoc.lat, state.userLoc.lng],
        {
          interactive: false,
          icon: L.divIcon({
            className: "",
            html: '<div class="user-loc-dot"></div>',
            iconSize: [18, 18],
            iconAnchor: [9, 9],
          }),
        },
      ).addTo(state.leafletMap);
    }
  }

  function buildPinHtml(cp, isSelected) {
    const meta = TYPE_META[cp.checkType] || TYPE_META.general;
    const isFresh = Date.now() - cp.createdAt < 15 * 60000;
    const isVerified = cp.likes >= 3 && cp.likes > cp.dislikes;
    const classes = ["rc-pin"];
    if (cp.checkType === "speed") classes.push("speed");
    else if (isVerified) classes.push("verified");
    if (isSelected) classes.push("selected");

    const badgeText =
      cp.reportCount > 1 ? cp.reportCount : cp.photos.length > 0 ? "P" : "";
    return `
      <div class="rc-pin-wrap">
        ${isFresh ? '<div class="rc-pin-pulse"></div>' : ""}
        <div class="${classes.join(" ")}">
          <span class="rc-pin-glyph">${escapeHtml(meta.glyph)}</span>
        </div>
        ${badgeText ? `<span class="rc-pin-badge">${escapeHtml(badgeText)}</span>` : ""}
      </div>
    `;
  }

  function buildPopupHtml(cp) {
    const meta = TYPE_META[cp.checkType] || TYPE_META.general;
    const left = formatTimeLeft(cp.expiresAt);
    const thumb =
      cp.photos.length > 0
        ? `<img class="popup-img" src="${escapeHtml(cp.photos[0].url)}" alt="Checkpoint photo" data-lightbox-src="${escapeHtml(cp.photos[0].url)}" />`
        : "";
    return `
      <div>
        ${thumb}
        <div class="popup-card">
          <div class="cp-badges">
            <span class="type-badge ${escapeHtml(cp.checkType)}">${escapeHtml(meta.label)}</span>
            <span class="cp-timer ${left.expiring ? "expiring" : ""}">${escapeHtml(left.text)}</span>
          </div>
          <h4>${escapeHtml(cp.area)}</h4>
          ${cp.landmark ? `<p>${escapeHtml(cp.landmark)}</p>` : ""}
          ${cp.notes ? `<p style="margin-top:5px;color:#334155;">${escapeHtml(cp.notes)}</p>` : ""}
          <div class="popup-actions">
            <button class="link-chip" type="button" data-copy-coord="${cp.lat.toFixed(5)}, ${cp.lng.toFixed(5)}">Copy Coords</button>
          </div>
          <div class="cp-votes" style="margin-top:8px;">
            <button class="vote-btn yes ${cp.userVote === 1 ? "active" : ""}" type="button" data-vote-id="${escapeHtml(cp.id)}" data-vote-val="1">
              Yes <span class="vote-count">${cp.likes}</span>
            </button>
            <button class="vote-btn no ${cp.userVote === -1 ? "active" : ""}" type="button" data-vote-id="${escapeHtml(cp.id)}" data-vote-val="-1">
              No <span class="vote-count">${cp.dislikes}</span>
            </button>
          </div>
        </div>
      </div>
    `;
  }

  function syncMapMarkers() {
    const activeIds = new Set(state.checkpoints.map((c) => c.id));

    if (state.useGoogleMaps && state.gmap) {
      for (const [id, marker] of state.gmapMarkers.entries()) {
        if (!activeIds.has(id)) {
          marker.setMap(null);
          state.gmapMarkers.delete(id);
        }
      }
      for (const cp of state.checkpoints) {
        const isVerified = cp.likes >= 3 && cp.likes > cp.dislikes;
        const fill =
          cp.checkType === "speed"
            ? "#dc2626"
            : isVerified
              ? "#059669"
              : "#ea580c";
        const icon = {
          scale: state.selectedId === cp.id ? 14 : 11,
          fillColor: fill,
          fillOpacity: 1,
          strokeColor: "#ffffff",
          strokeWeight: 3,
        };
        let marker = state.gmapMarkers.get(cp.id);
        if (!marker) {
          marker = createGoogleMarker({
            map: state.gmap,
            position: { lat: cp.lat, lng: cp.lng },
            icon,
            label: {
              text: String(
                cp.reportCount > 1
                  ? cp.reportCount
                  : TYPE_META[cp.checkType]?.glyph || "!",
              ),
              color: "#ffffff",
              fontSize: "11px",
              fontWeight: "700",
            },
          });
          marker.addListener("click", () => {
            selectCheckpoint(cp.id, false);
            const current =
              state.checkpoints.find((item) => item.id === cp.id) || cp;
            state.gmapInfoWindow.setContent(buildPopupHtml(current));
            state.gmapInfoWindow.open({
              map: state.gmap,
              anchor: marker.native,
            });
          });
          state.gmapMarkers.set(cp.id, marker);
        } else {
          marker.setPosition({ lat: cp.lat, lng: cp.lng });
          marker.setIcon(icon);
        }
      }
      return;
    }

    if (!state.leafletMap) return;
    for (const [id, marker] of state.leafletMarkers.entries()) {
      if (!activeIds.has(id)) {
        state.leafletMap.removeLayer(marker);
        state.leafletMarkers.delete(id);
      }
    }

    for (const cp of state.checkpoints) {
      const icon = L.divIcon({
        className: "",
        html: buildPinHtml(cp, state.selectedId === cp.id),
        iconSize: [40, 48],
        iconAnchor: [20, 42],
        popupAnchor: [0, -38],
      });

      let marker = state.leafletMarkers.get(cp.id);
      if (!marker) {
        marker = L.marker([cp.lat, cp.lng], { icon, riseOnHover: true }).addTo(
          state.leafletMap,
        );
        marker.bindPopup(() =>
          buildPopupHtml(state.checkpoints.find((c) => c.id === cp.id) || cp),
        );
        marker.on("click", () => selectCheckpoint(cp.id, false));
        state.leafletMarkers.set(cp.id, marker);
      } else {
        marker.setLatLng([cp.lat, cp.lng]);
        marker.setIcon(icon);
      }
    }
  }

  function selectCheckpoint(id, openPopup = true) {
    state.selectedId = id;
    const cp = state.checkpoints.find((c) => c.id === id);
    syncMapMarkers();
    renderList();

    if (cp && openPopup) {
      panTo(
        cp.lat,
        cp.lng,
        Math.max(14, state.leafletMap ? state.leafletMap.getZoom() : 14),
      );
      if (state.useGoogleMaps && state.gmap) {
        const marker = state.gmapMarkers.get(id);
        if (marker) {
          state.gmapInfoWindow.setContent(buildPopupHtml(cp));
          state.gmapInfoWindow.open({ map: state.gmap, anchor: marker.native });
        }
      } else if (state.leafletMap) {
        const marker = state.leafletMarkers.get(id);
        if (marker) marker.openPopup();
      }
    }

    const card = document.querySelector(
      `.cp-card[data-id="${CSS.escape(id)}"]`,
    );
    if (card) card.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  // -------------------------------------------------------------------------
  // Rendering Sidebar List
  // -------------------------------------------------------------------------
  function updateStatsUI() {
    const active = state.checkpoints.length;
    $("visibleCountBadge").textContent = String(state.checkpoints.length);
  }

  function renderList() {
    updateStatsUI();
    const list = $("checkpointList");

    if (state.checkpoints.length === 0) {
      const cityLabel = state.filters.city
        ? ` in ${escapeHtml(state.filters.city)}`
        : "";
      list.innerHTML = `
        <div class="empty-state">
          <div class="empty-state-icon">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M12 21s-7-5.6-7-11a7 7 0 1 1 14 0c0 5.4-7 11-7 11Z" />
              <circle cx="12" cy="10" r="2.5" />
            </svg>
          </div>
          <h3>No active checkpoints${cityLabel}</h3>
          <p>No reports match this city and the current filters. You can add a checkpoint using the map.</p>
          <button class="btn btn-primary btn-sm" type="button" id="emptyReportBtn">+ Report Checkpoint</button>
        </div>
      `;
      const btn = $("emptyReportBtn");
      if (btn) btn.addEventListener("click", () => openReportModal());
      return;
    }

    const html = state.checkpoints
      .map((cp) => {
        const meta = TYPE_META[cp.checkType] || TYPE_META.general;
        const left = formatTimeLeft(cp.expiresAt);
        const isSelected = state.selectedId === cp.id;
        const isVerified = cp.likes >= 3 && cp.likes > cp.dislikes;
        const distText =
          cp.distanceMeters !== null
            ? formatDistance(cp.distanceMeters)
            : formatAgo(cp.updatedAt);

        const photosHtml =
          cp.photos.length > 0
            ? `<div class="cp-photos">
            ${cp.photos.map((p) => `<img class="cp-photo-thumb" src="${escapeHtml(p.url)}" alt="Photo of ${escapeHtml(cp.area)}" loading="lazy" data-lightbox-src="${escapeHtml(p.url)}" />`).join("")}
          </div>`
            : "";

        const dislikeWarn =
          cp.dislikes > 0
            ? `<div class="cp-dislike-warn">${cp.dislikes}/${state.config.maxDislikesRemove} "No" votes — auto-removes at ${state.config.maxDislikesRemove}</div>`
            : "";

        return `
        <article class="cp-card ${isSelected ? "selected" : ""}" data-id="${escapeHtml(cp.id)}">
          <div class="cp-card-top">
            <div class="cp-badges">
              <span class="type-badge ${escapeHtml(cp.checkType)}">${escapeHtml(meta.label)}</span>
              ${cp.reportCount > 1 ? `<span class="mini-badge merged">${cp.reportCount} merged</span>` : ""}
              ${isVerified ? '<span class="mini-badge verified">Verified</span>' : ""}
              ${cp.isDemo ? '<span class="mini-badge demo">Demo</span>' : ""}
            </div>
            <span class="cp-distance">${escapeHtml(distText)}</span>
          </div>

          <h3 class="cp-area">${escapeHtml(cp.area)}</h3>
          ${cp.landmark ? `<p class="cp-meta">${escapeHtml(cp.landmark)}</p>` : ""}
          ${cp.notes ? `<p class="cp-notes">${escapeHtml(cp.notes)}</p>` : ""}

          <div class="cp-coords-row">
            <span class="cp-coords">${cp.lat.toFixed(5)}, ${cp.lng.toFixed(5)}</span>
            <div class="cp-coord-actions">
              <button class="link-chip" type="button" data-copy-coord="${cp.lat.toFixed(5)}, ${cp.lng.toFixed(5)}">Copy</button>
            </div>
          </div>

          ${photosHtml}

          <div class="cp-expiry-row">
            <span class="cp-timer ${left.expiring ? "expiring" : ""}">${escapeHtml(left.text)}</span>
            <span>Updated ${escapeHtml(formatAgo(cp.updatedAt))}</span>
          </div>
          <div class="expiry-bar">
            <div class="expiry-bar-fill" style="width:${left.pct.toFixed(1)}%"></div>
          </div>

          ${dislikeWarn}

          <div class="cp-votes">
            <button class="vote-btn yes ${cp.userVote === 1 ? "active" : ""}" type="button" data-vote-id="${escapeHtml(cp.id)}" data-vote-val="1">
              <span>👍 Yes</span>
              <span class="vote-count">${cp.likes}</span>
            </button>
            <button class="vote-btn no ${cp.userVote === -1 ? "active" : ""}" type="button" data-vote-id="${escapeHtml(cp.id)}" data-vote-val="-1">
              <span>👎 No</span>
              <span class="vote-count">${cp.dislikes}</span>
            </button>
          </div>
        </article>
      `;
      })
      .join("");

    list.innerHTML = html;
  }

  // -------------------------------------------------------------------------
  // API Fetching & Real-time SSE
  // -------------------------------------------------------------------------
  async function loadConfig() {
    try {
      const res = await fetch("/api/config");
      if (res.ok) {
        state.config = { ...state.config, ...(await res.json()) };
      }
    } catch (_) {
      // keep defaults
    }
    $("mergeRadiusLabel").textContent = String(state.config.mergeRadiusMeters);
    $("maxUploadLabel").textContent = String(state.config.maxUploadMb);
  }

  let checkpointRequest = 0;
  async function fetchCheckpoints() {
    const request = ++checkpointRequest;
    if (!state.filters.city) {
      state.checkpoints = [];
      renderList();
      syncMapMarkers();
      return;
    }
    const params = new URLSearchParams();
    params.set("voterId", state.voterId);
    if (state.userLoc) {
      params.set("lat", String(state.userLoc.lat));
      params.set("lng", String(state.userLoc.lng));
    }
    if (state.filters.city) params.set("city", state.filters.city);
    if (state.filters.type) params.set("checkType", state.filters.type);
    if (state.filters.hasPhoto) params.set("hasPhoto", "1");
    if (state.filters.q) params.set("q", state.filters.q);

    try {
      const res = await fetch(`/api/checkpoints?${params.toString()}`);
      if (!res.ok) return;
      const data = await res.json();
      if (request !== checkpointRequest) return;
      state.checkpoints = Array.isArray(data.checkpoints)
        ? data.checkpoints.filter((cp) => sameCity(cp.city, state.filters.city))
        : [];
      if (data.stats) state.stats = data.stats;
      renderList();
      syncMapMarkers();
    } catch (_) {
      if (request === checkpointRequest)
        showToast("Could not refresh live checkpoints.", "error");
    }
  }

  function mergeIncomingCheckpoint(cp) {
    // Re-compute distance relative to userLoc if known
    if (state.userLoc) {
      cp.distanceMeters = Math.round(
        haversineMeters(state.userLoc.lat, state.userLoc.lng, cp.lat, cp.lng),
      );
    }
    // Check if passes active filters
    const cityOk = sameCity(cp.city, state.filters.city);
    const typeOk = !state.filters.type || cp.checkType === state.filters.type;
    const photoOk =
      !state.filters.hasPhoto || (cp.photos && cp.photos.length > 0);
    const passes = cityOk && typeOk && photoOk;

    const idx = state.checkpoints.findIndex((c) => c.id === cp.id);
    if (passes) {
      if (idx >= 0) {
        // Preserve local userVote if SSE broadcast scrubbed it
        cp.userVote = state.checkpoints[idx].userVote || 0;
        state.checkpoints[idx] = cp;
      } else {
        state.checkpoints.unshift(cp);
      }
      if (state.userLoc) {
        state.checkpoints.sort(
          (a, b) => (a.distanceMeters ?? 9e9) - (b.distanceMeters ?? 9e9),
        );
      }
    } else if (idx >= 0) {
      state.checkpoints.splice(idx, 1);
    }

    renderList();
    syncMapMarkers();
  }

  function connectSSE() {
    if (!window.EventSource) return;
    const es = new EventSource("/api/events");

    es.addEventListener("checkpoint:created", (e) => {
      try {
        const data = JSON.parse(e.data);
        if (data.stats) state.stats = data.stats;
        if (data.checkpoint) mergeIncomingCheckpoint(data.checkpoint);
      } catch (_) {}
    });

    es.addEventListener("checkpoint:merged", (e) => {
      try {
        const data = JSON.parse(e.data);
        if (data.stats) state.stats = data.stats;
        if (data.checkpoint) mergeIncomingCheckpoint(data.checkpoint);
      } catch (_) {}
    });

    es.addEventListener("checkpoint:updated", (e) => {
      try {
        const data = JSON.parse(e.data);
        if (data.stats) state.stats = data.stats;
        if (data.checkpoint) mergeIncomingCheckpoint(data.checkpoint);
      } catch (_) {}
    });

    es.addEventListener("checkpoint:removed", (e) => {
      try {
        const data = JSON.parse(e.data);
        if (data.stats) state.stats = data.stats;
        state.checkpoints = state.checkpoints.filter((c) => c.id !== data.id);
        if (state.selectedId === data.id) state.selectedId = null;
        renderList();
        syncMapMarkers();
      } catch (_) {}
    });
  }

  // -------------------------------------------------------------------------
  // Voting
  // -------------------------------------------------------------------------
  async function handleVote(id, voteVal) {
    try {
      const res = await fetch(
        `/api/checkpoints/${encodeURIComponent(id)}/vote`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ voterId: state.voterId, vote: voteVal }),
        },
      );
      const data = await res.json();
      if (!res.ok) {
        showToast(data.error || "Could not record vote.", "error");
        return;
      }
      if (data.stats) state.stats = data.stats;

      if (data.removed) {
        state.checkpoints = state.checkpoints.filter((c) => c.id !== id);
        if (state.selectedId === id) state.selectedId = null;
        renderList();
        syncMapMarkers();
        showToast(
          data.message || "Checkpoint removed after community feedback.",
          "info",
          4500,
        );
      } else if (data.checkpoint) {
        const idx = state.checkpoints.findIndex((c) => c.id === id);
        if (idx >= 0) {
          if (state.userLoc) {
            data.checkpoint.distanceMeters = Math.round(
              haversineMeters(
                state.userLoc.lat,
                state.userLoc.lng,
                data.checkpoint.lat,
                data.checkpoint.lng,
              ),
            );
          }
          state.checkpoints[idx] = data.checkpoint;
        }
        renderList();
        syncMapMarkers();
        showToast(
          voteVal === 1
            ? "Thanks for confirming it is still there!"
            : 'Feedback saved — "No" vote recorded.',
          "success",
          2400,
        );
      }
    } catch (_) {
      showToast("Network error while voting.", "error");
    }
  }

  // -------------------------------------------------------------------------
  // Geolocation (auto-fetch on load + manual button)
  // -------------------------------------------------------------------------
  function requestUserLocation({ silent = false, zoomToUser = true } = {}) {
    if (!navigator.geolocation) {
      if (!silent)
        showToast("Geolocation is not supported in this browser.", "error");
      return;
    }

    const selectionAtStart = citySelectionVersion;
    if (!silent) $("locationStatusText").textContent = "Finding your city…";

    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        if (silent && selectionAtStart !== citySelectionVersion) return;
        state.userLoc = {
          lat: Math.round(pos.coords.latitude * 1e6) / 1e6,
          lng: Math.round(pos.coords.longitude * 1e6) / 1e6,
        };
        $("gpsBtn").classList.add("active");
        renderUserLocationMarker();
        if (zoomToUser) centerOnMyLocation();
        const selectionBeforeLookup = citySelectionVersion;
        try {
          const rev = await fetch(
            `/api/reverse-geocode?lat=${state.userLoc.lat}&lng=${state.userLoc.lng}`,
          ).then((r) => r.json());
          if (selectionBeforeLookup !== citySelectionVersion) return;
          if (rev.city) {
            viewCity(rev.city, null, "gps");
          } else {
            $("locationStatusText").textContent =
              "City could not be detected. Select a city.";
          }
        } catch (_) {
          if (selectionBeforeLookup === citySelectionVersion)
            $("locationStatusText").textContent =
              "City could not be detected. Select a city.";
        }

        if (!silent) showToast("Location updated!", "success", 2000);
      },
      () => {
        if (!state.filters.city) {
          $("locationStatusText").textContent =
            "Select a city or use GPS to see local checkpoints";
        }
        if (!silent) {
          showToast(
            "Location permission denied. Search or select your city manually.",
            "info",
            4000,
          );
        }
      },
      { enableHighAccuracy: true, timeout: 6000, maximumAge: 60000 },
    );
  }

  // -------------------------------------------------------------------------
  // City / Place Search Autocomplete
  // -------------------------------------------------------------------------
  let searchTimer = null;

  async function runCitySearch(query) {
    const box = $("citySearchResults");
    if (query.length < 2) {
      box.classList.add("hidden");
      box.innerHTML = "";
      return;
    }

    try {
      const res = await fetch(`/api/geocode?q=${encodeURIComponent(query)}`);
      const data = await res.json();
      if ($("citySearchInput").value.trim() !== query) return;
      const results = data.results || [];
      if (results.length === 0) {
        box.innerHTML =
          '<div class="search-result-item"><span class="search-result-title">No matching places found</span><span class="search-result-sub">Try a city name like Delhi, Mumbai, Bengaluru</span></div>';
        box.classList.remove("hidden");
        return;
      }

      box.innerHTML = results
        .map(
          (r, i) => `
        <button class="search-result-item" type="button" data-idx="${i}">
          <span class="search-result-title">${escapeHtml(r.city || r.area || r.displayName.split(",")[0])}</span>
          <span class="search-result-sub">${escapeHtml(r.displayName)}</span>
        </button>
      `,
        )
        .join("");
      box.classList.remove("hidden");

      box.querySelectorAll(".search-result-item").forEach((btn) => {
        btn.addEventListener("click", () => {
          const item = results[Number(btn.dataset.idx)];
          if (!item) return;
          box.classList.add("hidden");
          $("citySearchInput").value =
            item.city || item.area || item.displayName.split(",")[0];
          $("clearSearchBtn").classList.remove("hidden");
          if (!item.city) {
            showToast("Choose a result with a city name.", "info");
            return;
          }
          viewCity(item.city, { lat: item.lat, lng: item.lng });
        });
      });
    } catch (_) {
      box.classList.add("hidden");
    }
  }

  // -------------------------------------------------------------------------
  // Report Modal + Pin Picker + Google Maps Link Parser + Photo Compressor
  // -------------------------------------------------------------------------
  function initPickerMap(initialLat, initialLng) {
    if (state.useGoogleMaps && window.google?.maps) {
      if (!state.pickerGmap) {
        state.pickerGmap = new google.maps.Map($("pickerMap"), {
          mapId: state.config.googleMapsMapId,
          center: { lat: initialLat, lng: initialLng },
          zoom: 15,
          gestureHandling: "cooperative",
          mapTypeControl: false,
          streetViewControl: false,
          fullscreenControl: false,
        });
        state.pickerGmapMarker = createGoogleMarker({
          map: state.pickerGmap,
          position: { lat: initialLat, lng: initialLng },
          draggable: true,
        });
        state.pickerGmap.addListener("click", (e) => {
          setPickedLocation(e.latLng.lat(), e.latLng.lng(), {
            reverseGeocode: true,
          });
        });
        state.pickerGmapMarker.addListener("dragend", (e) => {
          setPickedLocation(e.latLng.lat(), e.latLng.lng(), {
            reverseGeocode: true,
          });
        });
      } else {
        state.pickerGmap.setCenter({ lat: initialLat, lng: initialLng });
        state.pickerGmapMarker.setPosition({
          lat: initialLat,
          lng: initialLng,
        });
      }
      return;
    }

    if (!state.pickerLeafletMap) {
      state.pickerLeafletMap = L.map("pickerMap", {
        center: [initialLat, initialLng],
        zoom: 15,
        zoomControl: true,
      });
      createLeafletTileLayer("street").addTo(state.pickerLeafletMap);
      state.pickerLeafletMarker = L.marker([initialLat, initialLng], {
        draggable: true,
      }).addTo(state.pickerLeafletMap);
      state.pickerLeafletMap.on("click", (e) => {
        setPickedLocation(e.latlng.lat, e.latlng.lng, { reverseGeocode: true });
      });
      state.pickerLeafletMarker.on("dragend", (e) => {
        const pos = e.target.getLatLng();
        setPickedLocation(pos.lat, pos.lng, { reverseGeocode: true });
      });
    } else {
      state.pickerLeafletMap.setView(
        [initialLat, initialLng],
        Math.max(14, state.pickerLeafletMap.getZoom()),
      );
      state.pickerLeafletMarker.setLatLng([initialLat, initialLng]);
    }
    setTimeout(() => state.pickerLeafletMap.invalidateSize(), 120);
  }

  let lastAutoPlace = "";
  async function setPickedLocation(
    lat,
    lng,
    { reverseGeocode = false, sourceUrl = "" } = {},
  ) {
    const rLat = Math.round(lat * 1e6) / 1e6;
    const rLng = Math.round(lng * 1e6) / 1e6;
    if (state.picked?.lat !== rLat || state.picked?.lng !== rLng) {
      if ($("reportAreaInput").value === lastAutoPlace)
        $("reportAreaInput").value = "";
      lastAutoPlace = "";
    }
    state.picked = { lat: rLat, lng: rLng, sourceUrl };

    $("pickedCoordsDisplay").textContent =
      `${rLat.toFixed(6)}, ${rLng.toFixed(6)}`;

    if (state.pickerGmap && state.pickerGmapMarker) {
      state.pickerGmapMarker.setPosition({ lat: rLat, lng: rLng });
      state.pickerGmap.panTo({ lat: rLat, lng: rLng });
    }
    if (state.pickerLeafletMap && state.pickerLeafletMarker) {
      state.pickerLeafletMarker.setLatLng([rLat, rLng]);
      state.pickerLeafletMap.panTo([rLat, rLng]);
    }

    // Check for duplicate active pin within merge radius
    let nearby = null;
    let bestDist = Infinity;
    for (const cp of state.checkpoints) {
      const d = haversineMeters(rLat, rLng, cp.lat, cp.lng);
      if (d <= state.config.mergeRadiusMeters && d < bestDist) {
        bestDist = d;
        nearby = cp;
      }
    }
    const alertBox = $("mergePreviewAlert");
    const submitBtn = $("submitReportBtn");
    if (nearby) {
      $("mergePreviewText").textContent =
        `Active checkpoint "${nearby.area}" is already ${Math.round(bestDist)}m away. Submitting will merge into it, add your confirmation/photo, and refresh its timer.`;
      alertBox.classList.remove("hidden");
      submitBtn.textContent = "Confirm & Merge Checkpoint";
    } else {
      alertBox.classList.add("hidden");
      submitBtn.textContent = "Post Checkpoint";
    }

    if (reverseGeocode) {
      const cityBefore = $("reportCityInput").value;
      const areaBefore = $("reportAreaInput").value;
      try {
        const rev = await fetch(
          `/api/reverse-geocode?lat=${rLat}&lng=${rLng}`,
        ).then((r) => r.json());
        if (state.picked?.lat !== rLat || state.picked?.lng !== rLng) return;
        if (rev.city && $("reportCityInput").value === cityBefore)
          $("reportCityInput").value = cityName(rev.city);
        if (rev.area && !areaBefore && !$("reportAreaInput").value) {
          $("reportAreaInput").value = rev.area;
          lastAutoPlace = rev.area;
        }
      } catch (_) {}
    }
  }

  let reportReturnFocus = null;
  function openReportModal(presetCoords = null) {
    if (!state.useGoogleMaps || !state.gmap) {
      showToast(
        "Connect Google Maps first to select a report location.",
        "info",
      );
      return;
    }
    const backdrop = $("reportModalBackdrop");
    reportReturnFocus = document.activeElement;
    backdrop.inert = false;
    backdrop.classList.add("open");
    document.querySelector(".app-shell").inert = true;
    $("reportForm").scrollTop = 0;
    $("closeReportBtn").focus({ preventScroll: true });
    if (state.filters.city) $("reportCityInput").value = state.filters.city;

    const base = presetCoords ||
      (state.followingUser ? state.userLoc : null) ||
      (state.leafletMap ? state.leafletMap.getCenter() : null) ||
      (state.gmap
        ? {
            lat: state.gmap.getCenter().lat(),
            lng: state.gmap.getCenter().lng(),
          }
        : null) ||
      state.userLoc || { lat: 28.6139, lng: 77.209 };

    initPickerMap(base.lat, base.lng);
    setPickedLocation(base.lat, base.lng, { reverseGeocode: true });
  }

  function closeReportModal() {
    const backdrop = $("reportModalBackdrop");
    if (!backdrop.classList.contains("open")) return;
    backdrop.classList.remove("open");
    backdrop.inert = true;
    document.querySelector(".app-shell").inert = false;
    if (reportReturnFocus?.isConnected)
      reportReturnFocus.focus({ preventScroll: true });
  }

  function resetReportForm() {
    $("reportForm").reset();
    state.selectedCheckType = "general";
    document
      .querySelectorAll("#reportTypeSelector .type-option")
      .forEach((b) => {
        b.classList.toggle("active", b.dataset.type === "general");
      });
    clearSelectedPhoto();
    $("mergePreviewAlert").classList.add("hidden");
    $("submitReportBtn").textContent = "Post Checkpoint";
    state.picked = null;
    lastAutoPlace = "";
    $("pickedCoordsDisplay").textContent = "Not selected";
    const pickerBox = $("pickerPlaceSearchResults");
    if (pickerBox) {
      pickerBox.classList.add("hidden");
      pickerBox.innerHTML = "";
    }
  }

  async function compressImage(file) {
    const maxBytes = state.config.maxUploadMb * 1024 * 1024;
    // Skip re-encoding tiny images
    if (
      file.size < 350 * 1024 &&
      ["image/jpeg", "image/png", "image/webp"].includes(file.type)
    ) {
      return { blob: file, name: file.name || "checkpoint.jpg" };
    }

    return new Promise((resolve, reject) => {
      const img = new Image();
      const objUrl = URL.createObjectURL(file);
      img.onload = () => {
        URL.revokeObjectURL(objUrl);
        const maxDim = 1400;
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          const ratio = Math.min(maxDim / width, maxDim / height);
          width = Math.round(width * ratio);
          height = Math.round(height * ratio);
        }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0, width, height);
        canvas.toBlob(
          (blob) => {
            if (!blob) return reject(new Error("Image compression failed"));
            if (blob.size > maxBytes) {
              return reject(
                new Error(
                  `Compressed image still exceeds ${state.config.maxUploadMb} MB.`,
                ),
              );
            }
            resolve({ blob, name: "checkpoint.jpg" });
          },
          "image/jpeg",
          0.82,
        );
      };
      img.onerror = () => {
        URL.revokeObjectURL(objUrl);
        reject(new Error("Could not read the selected image file."));
      };
      img.src = objUrl;
    });
  }

  async function handlePhotoSelected(file) {
    if (!file) return;
    if (!/^image\/(jpeg|jpg|png|webp)$/i.test(file.type)) {
      showToast("Please select a JPG, PNG, or WebP image.", "error");
      return;
    }
    try {
      const compressed = await compressImage(file);
      state.selectedPhotoBlob = compressed.blob;
      state.selectedPhotoName = compressed.name;
      $("photoPreviewImg").src = URL.createObjectURL(compressed.blob);
      $("photoPreviewWrap").classList.remove("hidden");
    } catch (err) {
      showToast(err.message || "Could not process image.", "error");
    }
  }

  function clearSelectedPhoto() {
    state.selectedPhotoBlob = null;
    $("reportPhotoInput").value = "";
    $("photoPreviewWrap").classList.add("hidden");
    const preview = $("photoPreviewImg");
    if (preview.src.startsWith("blob:")) URL.revokeObjectURL(preview.src);
    preview.removeAttribute("src");
  }

  async function handleReportSubmit(e) {
    e.preventDefault();
    if (!state.picked) {
      showToast("Select a spot on the map or use GPS.", "error");
      return;
    }

    const city = cityName($("reportCityInput").value || state.filters.city);
    const area = $("reportAreaInput").value.trim();
    if (!area || !city) {
      showToast(
        !area ? "Please enter a place name." : "Select your city first.",
        "error",
      );
      if (!area) $("reportAreaInput").focus();
      return;
    }

    const submitBtn = $("submitReportBtn");
    submitBtn.disabled = true;
    const origText = submitBtn.textContent;
    submitBtn.textContent = "Posting...";

    try {
      const formData = new FormData();
      formData.append("lat", String(state.picked.lat));
      formData.append("lng", String(state.picked.lng));
      formData.append("city", city);
      formData.append("area", area);
      formData.append("landmark", "");
      formData.append("checkType", state.selectedCheckType);
      formData.append("notes", $("reportNotesInput").value.trim());
      formData.append("ttlMinutes", String(state.config.defaultTtlMinutes));
      formData.append("sourceUrl", state.picked.sourceUrl || "");
      formData.append("voterId", state.voterId);
      if (state.selectedPhotoBlob) {
        formData.append(
          "photo",
          state.selectedPhotoBlob,
          state.selectedPhotoName,
        );
      }

      const res = await fetch("/api/checkpoints", {
        method: "POST",
        body: formData,
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data.error || "Failed to post checkpoint.", "error");
        return;
      }

      if (data.stats) state.stats = data.stats;
      if (data.checkpoint) {
        if (!state.filters.city) {
          viewCity(data.checkpoint.city, {
            lat: data.checkpoint.lat,
            lng: data.checkpoint.lng,
          });
        }
        if (sameCity(state.filters.city, data.checkpoint.city)) {
          mergeIncomingCheckpoint(data.checkpoint);
          selectCheckpoint(data.checkpoint.id, true);
        }
      }

      closeReportModal();
      resetReportForm();
      showToast(
        data.message || "Checkpoint posted!",
        data.merged ? "info" : "success",
        4500,
      );
    } catch (_) {
      showToast("Network error while posting checkpoint.", "error");
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = origText;
    }
  }

  // -------------------------------------------------------------------------
  // Event Wiring
  // -------------------------------------------------------------------------
  function wireEvents() {
    // Top bar
    $("gpsBtn").addEventListener("click", () =>
      requestUserLocation({ silent: false, zoomToUser: true }),
    );
    $("openReportBtn").addEventListener("click", () => openReportModal());

    // Search autocomplete
    const searchInput = $("citySearchInput");
    searchInput.addEventListener("input", (e) => {
      const val = e.target.value.trim();
      $("clearSearchBtn").classList.toggle("hidden", !val);
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => runCitySearch(val), 280);
    });
    searchInput.addEventListener("keydown", (e) => {
      if (e.key === "Escape") $("citySearchResults").classList.add("hidden");
    });
    $("clearSearchBtn").addEventListener("click", () => {
      searchInput.value = "";
      $("clearSearchBtn").classList.add("hidden");
      $("citySearchResults").classList.add("hidden");
    });
    $("changeCityBtn").addEventListener("click", () => {
      searchInput.focus();
      searchInput.select();
      showToast("Search for the city you want to view.", "info", 2200);
    });
    document.addEventListener("click", (e) => {
      if (!e.target.closest(".search-wrap")) {
        $("citySearchResults").classList.add("hidden");
      }
    });

    // The mobile handle supports both tapping and dragging.
    const panel = $("sidePanel");
    const handle = $("sheetToggleBtn");
    function setPanelCollapsed(collapsed) {
      panel.classList.toggle("collapsed", collapsed);
      handle.setAttribute("aria-expanded", String(!collapsed));
      $("panelCollapseBtn").setAttribute("aria-expanded", String(!collapsed));
    }
    let dragStart = null;
    let dragged = false;
    handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      dragStart = e.clientY;
      dragged = false;
      handle.setPointerCapture(e.pointerId);
    });
    handle.addEventListener("pointermove", (e) => {
      if (dragStart === null) return;
      const dy = e.clientY - dragStart;
      if (Math.abs(dy) > 12) {
        dragged = true;
        if (!panel.classList.contains("collapsed")) {
          panel.classList.add("dragging");
          panel.style.setProperty("--sheet-drag", Math.max(0, dy) + "px");
        }
      }
    });
    handle.addEventListener("pointerup", (e) => {
      if (dragStart === null) return;
      const dy = e.clientY - dragStart;
      if (Math.abs(dy) > 28) {
        dragged = true;
        setPanelCollapsed(dy > 0);
      }
      dragStart = null;
      panel.classList.remove("dragging");
      panel.style.removeProperty("--sheet-drag");
    });
    handle.addEventListener("pointercancel", () => {
      dragStart = null;
      panel.classList.remove("dragging");
      panel.style.removeProperty("--sheet-drag");
    });
    handle.addEventListener("click", () => {
      if (dragged) {
        dragged = false;
        return;
      }
      setPanelCollapsed(!panel.classList.contains("collapsed"));
    });
    $("panelCollapseBtn").addEventListener("click", () =>
      setPanelCollapsed(!panel.classList.contains("collapsed")),
    );

    // Type & photo filter chips
    document.querySelectorAll("#typeFilterRow .chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        if (chip.dataset.photo === "1") {
          state.filters.hasPhoto = !state.filters.hasPhoto;
          chip.classList.toggle("active", state.filters.hasPhoto);
        } else {
          document
            .querySelectorAll("#typeFilterRow .chip[data-type]")
            .forEach((c) => c.classList.remove("active"));
          chip.classList.add("active");
          state.filters.type = chip.dataset.type || "";
        }
        fetchCheckpoints();
      });
    });

    // Map FABs
    $("zoomInBtn").addEventListener("click", () => {
      if (state.useGoogleMaps && state.gmap)
        state.gmap.setZoom(state.gmap.getZoom() + 1);
      else if (state.leafletMap) state.leafletMap.zoomIn();
    });
    $("zoomOutBtn").addEventListener("click", () => {
      if (state.useGoogleMaps && state.gmap)
        state.gmap.setZoom(state.gmap.getZoom() - 1);
      else if (state.leafletMap) state.leafletMap.zoomOut();
    });
    $("toggleLayerBtn").addEventListener("click", () => {
      if (state.useGoogleMaps && state.gmap) {
        const next =
          state.gmap.getMapTypeId() === "roadmap" ? "hybrid" : "roadmap";
        state.gmap.setMapTypeId(next);
        showToast(
          `Switched to ${next === "hybrid" ? "Satellite" : "Road"} view`,
          "info",
          1800,
        );
        return;
      }
      if (state.leafletMap && state.leafletBaseLayer) {
        state.tileMode = state.tileMode === "street" ? "satellite" : "street";
        $("mapEnginePill").textContent =
          state.tileMode === "street" ? "Street map v2" : "Satellite map v2";
        state.leafletMap.removeLayer(state.leafletBaseLayer);
        state.leafletBaseLayer = createLeafletTileLayer(state.tileMode).addTo(
          state.leafletMap,
        );
        showToast(
          `Switched to ${state.tileMode === "satellite" ? "Satellite" : "Street Map"} view`,
          "info",
          1800,
        );
      }
    });

    // Delegated clicks for cards & popups (votes, copy coords, lightbox)
    document.addEventListener("click", async (e) => {
      const voteBtn = e.target.closest("[data-vote-id]");
      if (voteBtn) {
        e.stopPropagation();
        handleVote(voteBtn.dataset.voteId, Number(voteBtn.dataset.voteVal));
        return;
      }

      const copyBtn = e.target.closest("[data-copy-coord]");
      if (copyBtn) {
        e.stopPropagation();
        const coords = copyBtn.dataset.copyCoord;
        try {
          await navigator.clipboard.writeText(coords);
          showToast(`Copied coordinates: ${coords}`, "success", 2000);
        } catch (_) {
          showToast(coords, "info", 3000);
        }
        return;
      }

      const photo = e.target.closest("[data-lightbox-src]");
      if (photo) {
        e.stopPropagation();
        $("lightboxImg").src = photo.dataset.lightboxSrc;
        $("lightboxBackdrop").classList.add("open");
        return;
      }

      const link = e.target.closest("a");
      if (link && link.closest(".cp-card")) {
        e.stopPropagation();
        return;
      }

      const card = e.target.closest(".cp-card");
      if (card) {
        selectCheckpoint(card.dataset.id, true);
      }
    });

    // Report Modal controls
    $("closeReportBtn").addEventListener("click", closeReportModal);
    $("cancelReportBtn").addEventListener("click", closeReportModal);
    $("reportModalBackdrop").addEventListener("click", (e) => {
      if (e.target === $("reportModalBackdrop")) closeReportModal();
    });

    // Landmark / place search inside Report modal
    let pickerSearchTimer = null;
    const pickerSearchInput = $("pickerPlaceSearchInput");
    const pickerSearchBox = $("pickerPlaceSearchResults");
    async function runPickerPlaceSearch(query) {
      if (query.length < 2) {
        pickerSearchBox.classList.add("hidden");
        pickerSearchBox.innerHTML = "";
        return;
      }
      try {
        const res = await fetch(`/api/geocode?q=${encodeURIComponent(query)}`);
        const data = await res.json();
        const results = data.results || [];
        if (results.length === 0) {
          pickerSearchBox.innerHTML =
            '<div class="search-result-item"><span class="search-result-title">No matching place found</span><span class="search-result-sub">Try a road name, landmark, or city</span></div>';
          pickerSearchBox.classList.remove("hidden");
          return;
        }
        pickerSearchBox.innerHTML = results
          .map(
            (r, i) => `
          <button class="search-result-item" type="button" data-pidx="${i}">
            <span class="search-result-title">${escapeHtml(r.area || r.city || r.displayName.split(",")[0])}</span>
            <span class="search-result-sub">${escapeHtml(r.displayName)}</span>
          </button>
        `,
          )
          .join("");
        pickerSearchBox.classList.remove("hidden");
        pickerSearchBox.querySelectorAll("[data-pidx]").forEach((btn) => {
          btn.addEventListener("click", () => {
            const item = results[Number(btn.dataset.pidx)];
            if (!item) return;
            pickerSearchBox.classList.add("hidden");
            pickerSearchInput.value =
              item.area || item.city || item.displayName.split(",")[0];
            if (item.city) $("reportCityInput").value = cityName(item.city);
            setPickedLocation(item.lat, item.lng, {
              reverseGeocode: !item.city || !item.area,
            });
            const place = item.area || item.displayName?.split(",")[0];
            if (place) {
              $("reportAreaInput").value = place;
              lastAutoPlace = place;
            }
            if (state.pickerLeafletMap) state.pickerLeafletMap.setZoom(16);
            if (state.pickerGmap) state.pickerGmap.setZoom(16);
          });
        });
      } catch (_) {
        pickerSearchBox.classList.add("hidden");
      }
    }
    pickerSearchInput.addEventListener("input", (e) => {
      const val = e.target.value.trim();
      clearTimeout(pickerSearchTimer);
      pickerSearchTimer = setTimeout(() => runPickerPlaceSearch(val), 280);
    });
    pickerSearchInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        clearTimeout(pickerSearchTimer);
        runPickerPlaceSearch(e.target.value.trim());
      } else if (e.key === "Escape") {
        pickerSearchBox.classList.add("hidden");
      }
    });
    document.addEventListener("click", (e) => {
      if (!e.target.closest(".picker-search-wrap")) {
        pickerSearchBox.classList.add("hidden");
      }
    });
    $("pickerGpsBtn").addEventListener("click", () => {
      if (!navigator.geolocation)
        return showToast("GPS unavailable in this browser.", "error");
      const btn = $("pickerGpsBtn");
      btn.disabled = true;
      btn.textContent = "Locating...";
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          btn.disabled = false;
          btn.textContent = "Use GPS";
          state.userLoc = {
            lat: Math.round(pos.coords.latitude * 1e6) / 1e6,
            lng: Math.round(pos.coords.longitude * 1e6) / 1e6,
          };
          renderUserLocationMarker();
          setPickedLocation(state.userLoc.lat, state.userLoc.lng, {
            reverseGeocode: true,
          });
          showToast("Exact GPS coordinates captured!", "success", 2000);
        },
        () => {
          btn.disabled = false;
          btn.textContent = "Use GPS";
          showToast(
            "GPS denied — click on the map or paste a Google Maps link.",
            "info",
          );
        },
        { enableHighAccuracy: true, timeout: 9000 },
      );
    });

    document
      .querySelectorAll("#reportTypeSelector .type-option")
      .forEach((btn) => {
        btn.addEventListener("click", () => {
          document
            .querySelectorAll("#reportTypeSelector .type-option")
            .forEach((b) => b.classList.remove("active"));
          btn.classList.add("active");
          state.selectedCheckType = btn.dataset.type;
        });
      });

    // Photo input & drag-drop
    const dropzone = $("photoDropzone");
    $("reportPhotoInput").addEventListener("change", (e) =>
      handlePhotoSelected(e.target.files?.[0]),
    );
    dropzone.addEventListener("dragover", (e) => {
      e.preventDefault();
      dropzone.classList.add("dragover");
    });
    dropzone.addEventListener("dragleave", () =>
      dropzone.classList.remove("dragover"),
    );
    dropzone.addEventListener("drop", (e) => {
      e.preventDefault();
      dropzone.classList.remove("dragover");
      handlePhotoSelected(e.dataTransfer?.files?.[0]);
    });
    $("removePhotoBtn").addEventListener("click", clearSelectedPhoto);

    $("reportForm").addEventListener("submit", handleReportSubmit);

    // Lightbox close
    $("lightboxCloseBtn").addEventListener("click", () =>
      $("lightboxBackdrop").classList.remove("open"),
    );
    $("lightboxBackdrop").addEventListener("click", (e) => {
      if (e.target === $("lightboxBackdrop"))
        $("lightboxBackdrop").classList.remove("open");
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        if ($("lightboxBackdrop").classList.contains("open"))
          $("lightboxBackdrop").classList.remove("open");
        else closeReportModal();
      }
    });
  }

  // -------------------------------------------------------------------------
  // Boot
  // -------------------------------------------------------------------------
  async function boot() {
    if (window.matchMedia("(max-width: 820px)").matches) {
      $("sidePanel").classList.add("collapsed");
      $("sheetToggleBtn").setAttribute("aria-expanded", "false");
    }
    $("locationStatusText").textContent =
      "Select a city or use GPS to see local checkpoints";
    wireEvents();
    await loadConfig();
    await initMapEngine();
    viewCity(DEFAULT_CENTER.city, null, "initial");
    connectSSE();

    // Auto-fetch user location on open if browser allows (silent if denied)
    requestUserLocation({ silent: true, zoomToUser: true });

    // Live countdown refresh every 15s + prune expired pins client-side
    setInterval(() => {
      const now = Date.now();
      const before = state.checkpoints.length;
      state.checkpoints = state.checkpoints.filter((c) => c.expiresAt > now);
      if (state.checkpoints.length !== before) syncMapMarkers();
      renderList();
    }, 15000);
  }

  boot();
})();

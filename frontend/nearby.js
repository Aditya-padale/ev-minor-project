const API_BASE = (() => {
  if (window.location.protocol === "file:") {
    return "http://localhost:5000";
  }
  return "";
})();

const STORAGE_STATE_KEY = "volta_vehicle_state";
const STORAGE_CHARGER_KEY = "volta_selected_charger_kw";

const el = (id) => document.getElementById(id);

const vehicleTypeSel = el("vehicleType");
const batteryCapacityInput = el("batteryCapacity");
const startSocInput = el("startSoc");
const startSocSlider = el("startSocSlider");
const socSliderReadout = el("socSliderReadout");
const evEfficiencyInput = el("evEfficiency");
const reserveSocInput = el("reserveSoc");
const reachableOnlyCheck = el("reachableOnlyCheck");

let DEFAULT_EFFICIENCIES = {};
let lastGpsCoords = null;
let lastNearbyData = null;
let refreshTimer = null;
let savedTargetSoc = 90;
let savedAmbientTemp = 28;

// Leaflet layers
let map = null;
let overviewLayer = null;
let rangeLayer = null;
let nearestLayer = null;
let routeLineLayer = null;
let stationMarkerMap = new Map();
let lastBounds = null;

function escapeHtml(str) {
  const d = document.createElement("div");
  d.textContent = str ?? "";
  return d.innerHTML;
}

function setStatus(ok) {
  const dot = el("statusDot");
  const text = el("statusText");
  if (ok) {
    dot.classList.remove("offline");
    text.textContent = "model online";
  } else {
    dot.classList.add("offline");
    text.textContent = "backend offline — run app.py";
  }
}

function setGpsStatus(message, tone = "") {
  const statusEl = el("gpsStatus");
  statusEl.className = `gps-status${tone ? ` ${tone}` : ""}`;
  statusEl.innerHTML = message;
}

function apiPost(path, body) {
  return fetch(`${API_BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).then(async (response) => {
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Request failed.");
    return data;
  });
}

function initMap() {
  if (typeof L === "undefined") {
    setGpsStatus("Map library failed to load.", "error");
    return;
  }

  map = L.map("chargerMap", {
    center: [20.5937, 78.9629],
    zoom: 5,
    zoomControl: true,
  });

  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: "&copy; OpenStreetMap contributors",
  }).addTo(map);

  overviewLayer = L.layerGroup().addTo(map);
  rangeLayer = L.layerGroup().addTo(map);
  routeLineLayer = L.layerGroup().addTo(map);
  nearestLayer = L.layerGroup().addTo(map);
}

function loadSavedState() {
  try {
    const raw = localStorage.getItem(STORAGE_STATE_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (saved.vehicle_type) {
      vehicleTypeSel.value = saved.vehicle_type;
    }
    if (saved.battery_capacity_kwh) {
      batteryCapacityInput.value = saved.battery_capacity_kwh;
    }
    if (typeof saved.start_soc_percent === "number" && !Number.isNaN(saved.start_soc_percent)) {
      startSocInput.value = saved.start_soc_percent;
      startSocSlider.value = saved.start_soc_percent;
      socSliderReadout.textContent = `${saved.start_soc_percent}%`;
    }
    if (typeof saved.target_soc_percent === "number" && !Number.isNaN(saved.target_soc_percent)) {
      savedTargetSoc = saved.target_soc_percent;
    }
    if (typeof saved.ambient_temp_c === "number" && !Number.isNaN(saved.ambient_temp_c)) {
      savedAmbientTemp = saved.ambient_temp_c;
    }
  } catch (_) {
    // Ignore malformed localStorage
  }
}

function persistVehicleState() {
  try {
    localStorage.setItem(
      STORAGE_STATE_KEY,
      JSON.stringify({
        vehicle_type: vehicleTypeSel.value,
        battery_capacity_kwh: parseFloat(batteryCapacityInput.value),
        start_soc_percent: parseFloat(startSocInput.value),
        target_soc_percent: savedTargetSoc,
        ambient_temp_c: savedAmbientTemp,
      })
    );
  } catch (_) {
    // Ignore storage errors
  }
}

function updateLiveRangePreview() {
  const cap = parseFloat(batteryCapacityInput.value);
  const soc = parseFloat(startSocInput.value);
  const eff = parseFloat(evEfficiencyInput.value);
  const res = parseFloat(reserveSocInput.value);
  if ([cap, soc, eff, res].some((v) => Number.isNaN(v)) || cap <= 0 || soc < 0 || soc > 100 || eff <= 0) {
    return;
  }
  const availKwh = cap * (soc / 100);
  const totalKm = availKwh * eff;
  const safeKm = cap * (Math.max(soc - res, 0) / 100) * eff;

  el("nearStatSoc").textContent = `${soc}% (${availKwh.toFixed(1)} kWh)`;
  el("nearStatSafeRange").textContent = `${safeKm.toFixed(1)} km`;
  el("nearStatMaxRange").textContent = `${totalKm.toFixed(1)} km`;
}

function renderOverviewStations(stations) {
  if (!map || !overviewLayer) return;
  overviewLayer.clearLayers();
  stations.forEach((st) => {
    const marker = L.circleMarker([st.latitude, st.longitude], {
      radius: 5,
      color: "#0c0d0a",
      weight: 1,
      fillColor: "#b18cff",
      fillOpacity: 0.85,
    });
    const meta = [
      st.operator ? `Operator: ${escapeHtml(st.operator)}` : null,
      st.max_power_kw ? `Power: ${st.max_power_kw} kW` : null,
      st.connectors ? `Connectors: ${escapeHtml(st.connectors)}` : null,
    ].filter(Boolean).join("<br>");
    marker.bindPopup(
      `<div class="map-popup"><strong>${escapeHtml(st.name)}</strong>${meta ? `<div>${meta}</div>` : ""}<div class="popup-coords">${st.latitude.toFixed(5)}, ${st.longitude.toFixed(5)}</div></div>`
    );
    marker.addTo(overviewLayer);
  });
}

async function init() {
  initMap();
  try {
    const [metaRes, stationsRes] = await Promise.all([
      fetch(`${API_BASE}/api/meta`),
      fetch(`${API_BASE}/api/stations`),
    ]);
    if (!metaRes.ok) throw new Error("meta fetch failed");
    const meta = await metaRes.json();

    meta.vehicle_types.forEach((v) => {
      const opt = document.createElement("option");
      opt.value = v;
      opt.textContent = v;
      vehicleTypeSel.appendChild(opt);
    });
    vehicleTypeSel.value = "Sedan";
    DEFAULT_EFFICIENCIES = meta.default_efficiencies_km_per_kwh || {};

    loadSavedState();

    if (DEFAULT_EFFICIENCIES[vehicleTypeSel.value]) {
      evEfficiencyInput.value = DEFAULT_EFFICIENCIES[vehicleTypeSel.value];
    }

    if (stationsRes.ok) {
      const stData = await stationsRes.json();
      el("datasetBadge").textContent = `${stData.count} real OSM sites (India)`;
      renderOverviewStations(stData.stations);
    } else {
      el("datasetBadge").textContent = `${meta.station_count} real OSM records`;
    }

    updateLiveRangePreview();
    setStatus(true);
  } catch (err) {
    setStatus(false);
    setGpsStatus("Could not reach backend. Start app.py via ./run.sh.", "error");
  }
}

function scheduleRefresh() {
  updateLiveRangePreview();
  persistVehicleState();
  if (!lastGpsCoords) return;

  const cap = parseFloat(batteryCapacityInput.value);
  const soc = parseFloat(startSocInput.value);
  const eff = parseFloat(evEfficiencyInput.value);
  const res = parseFloat(reserveSocInput.value);
  if ([cap, soc, eff, res].some((v) => Number.isNaN(v)) || cap <= 0 || soc < 0 || soc > 100 || eff <= 0) {
    return;
  }

  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    fetchNearestChargers(lastGpsCoords.latitude, lastGpsCoords.longitude, lastGpsCoords.accuracy, false);
  }, 180);
}

vehicleTypeSel.addEventListener("change", () => {
  if (DEFAULT_EFFICIENCIES[vehicleTypeSel.value]) {
    evEfficiencyInput.value = DEFAULT_EFFICIENCIES[vehicleTypeSel.value];
  }
  scheduleRefresh();
});

startSocSlider.addEventListener("input", () => {
  startSocInput.value = startSocSlider.value;
  socSliderReadout.textContent = `${startSocSlider.value}%`;
  scheduleRefresh();
});

startSocInput.addEventListener("input", () => {
  const v = parseFloat(startSocInput.value);
  if (!Number.isNaN(v) && v >= 0 && v <= 100) {
    startSocSlider.value = v;
    socSliderReadout.textContent = `${v}%`;
  }
  scheduleRefresh();
});

[batteryCapacityInput, evEfficiencyInput, reserveSocInput].forEach((node) => {
  node.addEventListener("input", scheduleRefresh);
});
reachableOnlyCheck.addEventListener("change", scheduleRefresh);

el("gpsLocateBtn").addEventListener("click", () => {
  if (!navigator.geolocation) {
    setGpsStatus("Geolocation is not supported by this browser. Enter real coordinates manually on the left.", "error");
    return;
  }
  const btn = el("gpsLocateBtn");
  btn.disabled = true;
  setGpsStatus("Requesting real GPS coordinates from your device\u2026");

  navigator.geolocation.getCurrentPosition(
    async (pos) => {
      btn.disabled = false;
      const lat = Number(pos.coords.latitude.toFixed(6));
      const lon = Number(pos.coords.longitude.toFixed(6));
      const acc = Math.round(pos.coords.accuracy || 0);
      el("manualLat").value = lat;
      el("manualLon").value = lon;
      lastGpsCoords = { latitude: lat, longitude: lon, accuracy: acc };
      await fetchNearestChargers(lat, lon, acc, true);
    },
    (err) => {
      btn.disabled = false;
      let reason = "Unable to acquire GPS fix.";
      if (err.code === 1) reason = "Location permission denied. Allow browser location access or enter real coordinates manually.";
      else if (err.code === 2) reason = "GPS position unavailable on this device. Try manual GPS coordinates.";
      else if (err.code === 3) reason = "GPS request timed out. Retry or enter real coordinates manually.";
      setGpsStatus(escapeHtml(reason), "error");
    },
    { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 }
  );
});

el("manualSearchBtn").addEventListener("click", async () => {
  const lat = parseFloat(el("manualLat").value);
  const lon = parseFloat(el("manualLon").value);
  if (Number.isNaN(lat) || Number.isNaN(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    setGpsStatus("Enter valid Latitude (-90 to 90) and Longitude (-180 to 180).", "error");
    return;
  }
  lastGpsCoords = { latitude: lat, longitude: lon, accuracy: null };
  await fetchNearestChargers(lat, lon, null, true);
});

el("toggleMapThemeBtn").addEventListener("click", () => {
  el("chargerMapWrap").classList.toggle("dark-tiles");
});

el("recenterMapBtn").addEventListener("click", () => {
  if (map && lastBounds) {
    map.fitBounds(lastBounds, { padding: [36, 36], maxZoom: 14 });
  }
});

async function fetchNearestChargers(latitude, longitude, accuracyMeters = null, fitMap = false) {
  const body = {
    latitude,
    longitude,
    vehicle_type: vehicleTypeSel.value || "Sedan",
    battery_capacity_kwh: parseFloat(batteryCapacityInput.value),
    start_soc_percent: parseFloat(startSocInput.value),
    target_soc_percent: savedTargetSoc,
    ambient_temp_c: savedAmbientTemp,
    efficiency_km_per_kwh: parseFloat(evEfficiencyInput.value),
    reserve_soc_percent: parseFloat(reserveSocInput.value),
    reachable_only: reachableOnlyCheck.checked,
    limit: 10,
  };

  try {
    const data = await apiPost("/api/nearest-chargers", body);
    lastNearbyData = data;
    const accLabel = accuracyMeters ? ` (\u00b1${accuracyMeters} m)` : " (manual coordinates)";
    setGpsStatus(
      `GPS active: <strong>${data.user_location.latitude}, ${data.user_location.longitude}</strong>${accLabel} \u00b7 ${escapeHtml(data.dataset_info.source)} (${data.dataset_info.unique_sites} unique sites)`,
      "ok"
    );
    renderNearbyResults(data, fitMap);
  } catch (err) {
    setGpsStatus(escapeHtml(err.message || "Could not fetch nearest charging stations."), "error");
  }
}

function colorForReachability(reachability) {
  if (reachability === "REACHABLE") return "#d4ff3f";
  if (reachability === "CRITICAL_RESERVE") return "#ff6b35";
  return "#ff5c5c";
}

function drawConnectionLine(userLoc, station) {
  if (!routeLineLayer) return;
  routeLineLayer.clearLayers();
  if (!station) return;
  L.polyline(
    [
      [userLoc.latitude, userLoc.longitude],
      [station.latitude, station.longitude],
    ],
    {
      color: colorForReachability(station.reachability),
      weight: 2.5,
      dashArray: "6 6",
      opacity: 0.9,
    }
  ).addTo(routeLineLayer);
}

function selectStation(idx, panToStation = false) {
  if (!lastNearbyData || !lastNearbyData.stations[idx]) return;
  const st = lastNearbyData.stations[idx];
  el("nearbyList").querySelectorAll(".station-card").forEach((c) => c.classList.remove("highlighted"));
  const card = el(`stationCard-${idx}`);
  if (card) {
    card.classList.add("highlighted");
    if (!panToStation) {
      card.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }
  drawConnectionLine(lastNearbyData.user_location, st);
  const marker = stationMarkerMap.get(idx);
  if (marker) {
    marker.openPopup();
    if (panToStation && map) {
      map.panTo([st.latitude, st.longitude], { animate: true });
    }
  }
}

function usePowerInPredictor(kw) {
  try {
    localStorage.setItem(STORAGE_CHARGER_KEY, String(kw));
    persistVehicleState();
  } catch (_) {}
  window.location.href = "/";
}

function renderMapResults(data, fitMap) {
  if (!map) return;
  overviewLayer.clearLayers();
  rangeLayer.clearLayers();
  nearestLayer.clearLayers();
  routeLineLayer.clearLayers();
  stationMarkerMap.clear();

  const u = data.user_location;
  const b = data.battery_status;
  const userLatLng = [u.latitude, u.longitude];

  // Range circles in straight-line meters matching road detour factor (1.25)
  const safeMeters = Math.max((b.safe_range_km / 1.25) * 1000, 0);
  const maxMeters = Math.max((b.total_range_km / 1.25) * 1000, 0);

  if (maxMeters > 0) {
    L.circle(userLatLng, {
      radius: maxMeters,
      color: "#ff6b35",
      weight: 1.5,
      dashArray: "5 5",
      fillColor: "#ff6b35",
      fillOpacity: 0.04,
      interactive: false,
    }).addTo(rangeLayer);
  }
  if (safeMeters > 0) {
    L.circle(userLatLng, {
      radius: safeMeters,
      color: "#d4ff3f",
      weight: 1.8,
      fillColor: "#d4ff3f",
      fillOpacity: 0.07,
      interactive: false,
    }).addTo(rangeLayer);
  }

  // User GPS marker
  const youIcon = L.divIcon({
    className: "gps-you-icon",
    html: `<div class="gps-you-pin"><span>YOU</span></div>`,
    iconSize: [24, 24],
    iconAnchor: [12, 12],
  });
  L.marker(userLatLng, { icon: youIcon, zIndexOffset: 1000 })
    .bindPopup(`<div class="map-popup"><strong>Your GPS Location</strong><div>${u.latitude}, ${u.longitude}</div><div>Battery: ${b.current_soc_percent}% (${b.safe_range_km} km safe range)</div></div>`)
    .addTo(nearestLayer);

  const bounds = L.latLngBounds([userLatLng]);

  data.stations.forEach((st, idx) => {
    const color = colorForReachability(st.reachability);
    const pinIcon = L.divIcon({
      className: "station-pin-wrap",
      html: `<div class="station-pin ${st.reachability.toLowerCase()}" style="--pin-color:${color}">${idx + 1}</div>`,
      iconSize: [26, 26],
      iconAnchor: [13, 13],
    });

    const arrivalText = st.est_arrival_soc_percent >= 0
      ? `${st.est_arrival_soc_percent}% arrival SOC`
      : `Short by ${Math.abs(st.est_arrival_soc_percent).toFixed(1)}%`;

    const marker = L.marker([st.latitude, st.longitude], { icon: pinIcon });
    const powerHtml = st.max_power_kw
      ? `<div>Power: <strong>${st.max_power_kw} kW</strong>${st.estimated_charge_label ? ` (${escapeHtml(st.estimated_charge_label)} charge)` : ""}</div>`
      : "";
    const predictorBtn = st.max_power_kw
      ? `<button type="button" class="popup-use-btn" data-kw="${st.max_power_kw}">Use ${st.max_power_kw} kW in Predictor</button>`
      : "";

    marker.bindPopup(`
      <div class="map-popup">
        <strong>#${idx + 1} ${escapeHtml(st.name)}</strong>
        ${st.operator ? `<div>Operator: ${escapeHtml(st.operator)}</div>` : ""}
        <div>${st.est_road_km} km est. road (${st.distance_km} km straight &middot; ${st.direction})</div>
        <div>${escapeHtml(arrivalText)}</div>
        ${powerHtml}
        <div class="popup-actions">
          ${predictorBtn}
          <a href="${escapeHtml(st.directions_url)}" target="_blank" rel="noopener">Directions &nearr;</a>
        </div>
      </div>
    `);

    marker.on("click", () => selectStation(idx, false));
    marker.on("popupopen", (ev) => {
      const btn = ev.popup.getElement()?.querySelector(".popup-use-btn");
      if (btn) {
        btn.addEventListener("click", () => usePowerInPredictor(parseFloat(btn.dataset.kw)));
      }
    });

    marker.addTo(nearestLayer);
    stationMarkerMap.set(idx, marker);
    bounds.extend([st.latitude, st.longitude]);
  });

  if (data.stations.length > 0) {
    drawConnectionLine(u, data.stations[0]);
  }

  lastBounds = bounds;
  el("recenterMapBtn").hidden = false;
  if (fitMap) {
    map.fitBounds(bounds, { padding: [42, 42], maxZoom: 14 });
  }
}

function renderNearbyResults(data, fitMap) {
  const b = data.battery_status;

  const alertEl = el("nearbyAlert");
  alertEl.hidden = false;
  alertEl.className = `nearby-alert ${b.urgency.toLowerCase()}`;
  alertEl.textContent = b.recommendation;

  el("nearStatSoc").textContent = `${b.current_soc_percent}% (${b.available_energy_kwh} kWh)`;
  el("nearStatSafeRange").textContent = `${b.safe_range_km} km`;
  el("nearStatMaxRange").textContent = `${b.total_range_km} km`;
  el("nearStatReachable").textContent = `${data.reachable_count} sites`;

  renderMapResults(data, fitMap);

  const listEl = el("nearbyList");
  if (!data.stations.length) {
    listEl.innerHTML = `<div class="station-card out_of_range"><div class="station-meta">No charging stations match your current battery range filter. Uncheck "Only show reachable on current battery" to see the closest stations and distance gap.</div></div>`;
    return;
  }

  listEl.innerHTML = data.stations.map((st, idx) => {
    const statusClass = st.reachability.toLowerCase();
    const statusLabel = st.reachability === "REACHABLE"
      ? "Reachable"
      : st.reachability === "CRITICAL_RESERVE"
        ? "Low Reserve"
        : "Out of Range";
    const arrivalText = st.est_arrival_soc_percent >= 0
      ? `${st.est_arrival_soc_percent}%`
      : `Short by ${Math.abs(st.est_arrival_soc_percent).toFixed(1)}%`;

    const details = [];
    if (st.operator) details.push(`Operator: ${escapeHtml(st.operator)}`);
    if (st.max_power_kw) details.push(`Power: ${st.max_power_kw} kW`);
    if (st.connectors) details.push(`Connectors: ${escapeHtml(st.connectors)}`);
    const locText = [st.address, st.city, st.state].filter(Boolean).join(", ");
    if (locText) details.push(`Location: ${escapeHtml(locText)}`);
    if (st.capacity) details.push(`Bays/Cap: ${escapeHtml(st.capacity)}`);
    if (st.fee) details.push(`Fee: ${escapeHtml(st.fee)}`);
    if (st.opening_hours) details.push(`Hours: ${escapeHtml(st.opening_hours)}`);
    if (st.mapped_points > 1) details.push(`${st.mapped_points} OSM nodes at site`);
    if (st.estimated_charge_label) {
      details.push(`ML charge time from arrival SOC: ${escapeHtml(st.estimated_charge_label)}`);
    }
    if (!details.length) {
      details.push(`OSM ID: ${escapeHtml(st.osm_id)} (additional tags not specified in OpenStreetMap)`);
    }

    const applyPowerBtn = st.max_power_kw
      ? `<button type="button" class="station-link apply-power" data-power="${st.max_power_kw}">Use ${st.max_power_kw} kW in Predictor</button>`
      : "";

    return `
      <article class="station-card ${statusClass}" id="stationCard-${idx}" data-idx="${idx}">
        <div class="station-top">
          <div class="station-name"><span class="station-rank">#${idx + 1}</span>${escapeHtml(st.name)}</div>
          <span class="station-badge ${statusClass}">${statusLabel}</span>
        </div>
        <div class="station-metrics">
          <div><span>Est. road:</span> <strong>${st.est_road_km} km</strong> <span>(${st.distance_km} km straight &middot; ${st.direction})</span></div>
          <div><span>Est. arrival battery:</span> <strong class="arrival">${arrivalText}</strong></div>
        </div>
        <div class="station-meta">${details.join(" &middot; ")}</div>
        <div class="station-actions">
          <button type="button" class="station-link focus-map" data-idx="${idx}">Focus on Map</button>
          ${applyPowerBtn}
          <a class="station-link" href="${escapeHtml(st.directions_url)}" target="_blank" rel="noopener">OSM Directions &nearr;</a>
          <a class="station-link" href="${escapeHtml(st.osm_map_url)}" target="_blank" rel="noopener">OpenStreetMap &nearr;</a>
        </div>
      </article>
    `;
  }).join("");

  listEl.querySelectorAll(".focus-map").forEach((btn) => {
    btn.addEventListener("click", () => selectStation(Number(btn.dataset.idx), true));
  });

  listEl.querySelectorAll(".apply-power").forEach((btn) => {
    btn.addEventListener("click", () => {
      const kw = parseFloat(btn.dataset.power);
      if (!Number.isNaN(kw)) usePowerInPredictor(kw);
    });
  });
}

init();

/* ISS Tracker page logic. Orbit math lives in orbit.js. */
(function () {
  'use strict';

  const O = window.ISSOrbit;
  const CONFIG = {
    // CelesTrak is the main TLE source; wheretheiss.at is the fallback and live cross-check.
    tleUrls: [
      { name: 'CelesTrak', url: 'https://celestrak.org/NORAD/elements/gp.php?CATNR=25544&FORMAT=TLE', kind: 'text' },
      { name: 'wheretheiss.at', url: 'https://api.wheretheiss.at/v1/satellites/25544/tles', kind: 'json' },
    ],
    liveUrl: 'https://api.wheretheiss.at/v1/satellites/25544',
    tleRefreshMs: 6 * 3600 * 1000,
    liveCheckMs: 15000,
    passHours: 72,
    trackPastMin: 45,
    trackFutureMin: 90,
  };

  const store = {
    get(k, d) { try { const v = localStorage.getItem('iss.' + k); return v ? JSON.parse(v) : d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem('iss.' + k, JSON.stringify(v)); } catch { /* private mode */ } },
  };

  const $ = (id) => document.getElementById(id);
  const state = {
    satrec: null,
    tleSource: null,
    tleEpoch: null,
    liveFallback: null, // last API position when no TLE is available
    observer: store.get('observer', null),
    minEl: store.get('minEl', 10),
    visibleOnly: store.get('visibleOnly', false),
    passes: [],
    picking: false,
  };

  // ---------- Map ----------
  const map = L.map('map', { worldCopyJump: true, zoomControl: true, minZoom: 2 }).setView([0, 0], 3);
  L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors &copy; <a href="https://carto.com/attributions">CARTO</a>',
    subdomains: 'abcd', maxZoom: 19,
  }).addTo(map);

  const issMarker = L.marker([0, 0], {
    icon: L.divIcon({ className: 'iss-icon', html: '🛰️', iconSize: [32, 32], iconAnchor: [16, 16] }),
    title: 'International Space Station', zIndexOffset: 1000,
  }).addTo(map);
  const footprint = L.circle([0, 0], { radius: 1, color: '#58a6ff', weight: 1, fillOpacity: 0.07 }).addTo(map);
  const pastTrack = L.polyline([], { color: '#8b949e', weight: 2, opacity: 0.6, dashArray: '4 6' }).addTo(map);
  const futureTrack = L.polyline([], { color: '#58a6ff', weight: 2, opacity: 0.9 }).addTo(map);
  let observerMarker = null;

  // ---------- Data loading ----------
  async function loadTle() {
    for (const src of CONFIG.tleUrls) {
      try {
        const res = await fetch(src.url, { cache: 'no-store' });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        let tle;
        if (src.kind === 'text') {
          tle = O.parseTle(await res.text());
        } else {
          const j = await res.json();
          tle = { name: j.header || 'ISS (ZARYA)', line1: j.line1, line2: j.line2 };
        }
        O.makeSatrec(tle); // validate
        store.set('tle', { tle, source: src.name, fetchedAt: Date.now() });
        return useTle(tle, src.name);
      } catch (e) {
        console.warn('TLE source failed:', src.name, e);
      }
    }
    const cached = store.get('tle', null);
    if (cached) return useTle(cached.tle, cached.source + ' (saved copy)');
    setStatus('Could not load orbit data. Showing live API position only.', 'stale');
    return false;
  }

  function useTle(tle, source) {
    state.satrec = O.makeSatrec(tle);
    state.tleSource = source;
    state.tleEpoch = O.tleEpoch(tle);
    redrawTrack();
    recomputePasses();
    return true;
  }

  async function liveCheck() {
    try {
      const res = await fetch(CONFIG.liveUrl, { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const j = await res.json();
      const api = { lat: j.latitude, lon: j.longitude, altKm: j.altitude, speedKmS: j.velocity / 3600, sunlit: j.visibility === 'daylight', date: new Date(j.timestamp * 1000) };
      if (state.satrec) {
        const mine = O.stateAt(state.satrec, api.date);
        const diff = O.haversineKm(api.lat, api.lon, mine.lat, mine.lon);
        state.liveDiffKm = diff;
      } else {
        state.liveFallback = api;
      }
      state.liveOk = true;
    } catch (e) {
      state.liveOk = false;
    }
    renderSource();
  }

  // ---------- Rendering ----------
  function setStatus(text, cls) {
    const el = $('status');
    el.textContent = text;
    el.className = 'status ' + (cls || '');
  }

  function fmtCoord(v, pos, neg) {
    return Math.abs(v).toFixed(2) + '° ' + (v >= 0 ? pos : neg);
  }

  function tick() {
    const now = new Date();
    let s = null;
    if (state.satrec) s = O.stateAt(state.satrec, now);
    else if (state.liveFallback) s = state.liveFallback;
    if (!s) return;

    issMarker.setLatLng([s.lat, s.lon]);
    footprint.setLatLng([s.lat, s.lon]).setRadius(O.footprintRadiusKm(s.altKm) * 1000);
    if ($('follow').checked) map.panTo([s.lat, s.lon], { animate: false });

    $('lat').textContent = fmtCoord(s.lat, 'N', 'S');
    $('lon').textContent = fmtCoord(s.lon, 'E', 'W');
    $('alt').textContent = s.altKm.toFixed(0) + ' km';
    $('speed').textContent = (s.speedKmS * 3600).toLocaleString(undefined, { maximumFractionDigits: 0 }) + ' km/h';
    $('sun').textContent = s.sunlit ? 'In sunlight' : "In Earth's shadow";

    if (state.observer) {
      const d = O.haversineKm(s.lat, s.lon, state.observer.lat, state.observer.lon);
      $('over').textContent = d.toLocaleString(undefined, { maximumFractionDigits: 0 }) + ' km from you';
    } else {
      $('over').textContent = 'Set a location';
    }

    renderNextPass(now);
  }

  function redrawTrack() {
    if (!state.satrec) return;
    const now = new Date();
    pastTrack.setLatLngs(O.groundTrack(state.satrec, new Date(now - CONFIG.trackPastMin * 60000), CONFIG.trackPastMin, 30));
    futureTrack.setLatLngs(O.groundTrack(state.satrec, now, CONFIG.trackFutureMin, 30));
  }

  function renderSource() {
    const parts = [];
    if (state.tleSource) {
      const ageH = (Date.now() - state.tleEpoch) / 3600000;
      parts.push(`Position computed every second from ${state.tleSource} orbit data (${ageH < 48 ? ageH.toFixed(0) + ' h' : (ageH / 24).toFixed(1) + ' days'} old).`);
      if (state.liveOk && state.liveDiffKm != null) {
        parts.push(`Matches the live API within ${state.liveDiffKm.toFixed(0)} km.`);
      }
      setStatus(ageH > 72 ? 'Live (orbit data getting old)' : 'Live', ageH > 72 ? 'stale' : 'live');
    } else if (state.liveFallback) {
      parts.push('Showing the live API position, updated every 15 s. Track and passes need orbit data.');
    }
    $('source').textContent = parts.join(' ');
  }

  // ---------- Passes ----------
  function recomputePasses() {
    const list = $('passList');
    list.innerHTML = '';
    state.passes = [];
    if (!state.satrec || !state.observer) {
      $('nextPass').textContent = state.observer ? '' : 'Set your location to see when the ISS passes overhead.';
      return;
    }
    const all = O.predictPasses(state.satrec, state.observer, new Date(), {
      hours: CONFIG.passHours, minElevation: state.minEl,
    });
    state.passes = state.visibleOnly ? all.filter((p) => p.visible) : all;

    if (!state.passes.length) {
      list.innerHTML = '<li><span class="meta">No passes match your filters in the next 3 days.</span></li>';
    }
    const dayFmt = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
    const timeFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
    for (const p of state.passes) {
      const li = document.createElement('li');
      const badge = p.visible
        ? '<span class="badge visible">Visible</span>'
        : p.daylight ? '<span class="badge day">Daylight</span>' : '<span class="badge dark">In shadow</span>';
      const mins = Math.floor(p.durationSec / 60), secs = p.durationSec % 60;
      li.innerHTML =
        `<span class="when">${dayFmt.format(p.rise)} · ${timeFmt.format(p.rise)}${p.inProgress ? ' (now)' : ''}</span>${badge}` +
        `<span class="meta">Peak ${p.peakEl.toFixed(0)}° at ${timeFmt.format(p.peakTime)} · ` +
        `${O.compass(p.riseAz)} → ${O.compass(p.setAz)} · ${mins}m ${secs}s` +
        (p.visible ? ` · look up ${timeFmt.format(p.visibleStart)}–${timeFmt.format(p.visibleEnd)}` : '') +
        `</span>`;
      list.appendChild(li);
    }
    renderNextPass(new Date());
  }

  function renderNextPass(now) {
    if (!state.observer || !state.passes.length) return;
    const next = state.passes.find((p) => p.set > now);
    if (!next) { recomputePasses(); return; }
    const el = $('nextPass');
    if (next.rise <= now) {
      el.innerHTML = `<strong>Overhead now</strong>, peaks at ${next.peakEl.toFixed(0)}° toward ${O.compass(next.peakAz)}.`;
      return;
    }
    const ms = next.rise - now;
    const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000), s = Math.floor((ms % 60000) / 1000);
    const pad = (n) => String(n).padStart(2, '0');
    el.innerHTML = `Next pass in <strong>${h}:${pad(m)}:${pad(s)}</strong>`;
  }

  // ---------- Location UI ----------
  function setObserver(lat, lon, persist) {
    if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
      alertInline('Enter a latitude between -90 and 90 and a longitude between -180 and 180.');
      return;
    }
    state.observer = { lat, lon };
    $('obsLat').value = lat.toFixed(4);
    $('obsLon').value = lon.toFixed(4);
    if (persist) store.set('observer', state.observer);
    if (!observerMarker) {
      observerMarker = L.circleMarker([lat, lon], { radius: 6, color: '#3fb950', fillColor: '#3fb950', fillOpacity: 0.9 })
        .bindTooltip('Your location').addTo(map);
    } else {
      observerMarker.setLatLng([lat, lon]);
    }
    recomputePasses();
    tick();
  }

  function alertInline(msg) {
    $('nextPass').textContent = msg;
  }

  $('save').addEventListener('click', () => {
    setObserver(parseFloat($('obsLat').value), parseFloat($('obsLon').value), true);
  });

  $('geo').addEventListener('click', () => {
    if (!navigator.geolocation) return alertInline('Your browser does not share location. Enter it by hand or pick it on the map.');
    $('geo').textContent = 'Locating…';
    navigator.geolocation.getCurrentPosition(
      (pos) => { $('geo').textContent = 'Use my location'; setObserver(pos.coords.latitude, pos.coords.longitude, true); },
      () => { $('geo').textContent = 'Use my location'; alertInline('Location permission was denied. Enter it by hand or pick it on the map.'); },
      { enableHighAccuracy: false, timeout: 15000 },
    );
  });

  $('pick').addEventListener('click', () => {
    state.picking = !state.picking;
    $('pick').classList.toggle('active', state.picking);
    map.getContainer().classList.toggle('picking', state.picking);
    if (state.picking) $('follow').checked = false;
  });

  map.on('click', (e) => {
    if (!state.picking) return;
    state.picking = false;
    $('pick').classList.remove('active');
    map.getContainer().classList.remove('picking');
    const ll = e.latlng.wrap();
    setObserver(ll.lat, ll.lng, true);
  });

  map.on('dragstart', () => { $('follow').checked = false; });

  $('minEl').value = String(state.minEl);
  $('minEl').addEventListener('change', () => {
    state.minEl = parseInt($('minEl').value, 10);
    store.set('minEl', state.minEl);
    recomputePasses();
  });

  $('visibleOnly').checked = state.visibleOnly;
  $('visibleOnly').addEventListener('change', () => {
    state.visibleOnly = $('visibleOnly').checked;
    store.set('visibleOnly', state.visibleOnly);
    recomputePasses();
  });

  // ---------- Start ----------
  if (state.observer) setObserver(state.observer.lat, state.observer.lon, false);
  else recomputePasses();

  loadTle().then(() => { liveCheck(); tick(); });
  setInterval(tick, 1000);
  setInterval(redrawTrack, 60000);
  setInterval(liveCheck, CONFIG.liveCheckMs);
  setInterval(loadTle, CONFIG.tleRefreshMs);
  setInterval(recomputePasses, 10 * 60000);
})();

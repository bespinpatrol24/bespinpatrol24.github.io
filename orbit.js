/*
 * Orbit math for the ISS tracker. Pure functions on top of satellite.js
 * (vendor/satellite.min.js exposes a global `satellite`). No DOM access here,
 * so the same file can be reused later by an alerts worker or a server.
 */
(function (root) {
  'use strict';

  const sat = root.satellite;
  const EARTH_RADIUS_KM = 6371.0;
  const AU_KM = 149597870.7;
  const DEG = 180 / Math.PI;

  function parseTle(text) {
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const i = lines.findIndex((l) => l.startsWith('1 '));
    if (i < 0 || !lines[i + 1] || !lines[i + 1].startsWith('2 ')) {
      throw new Error('No TLE lines found');
    }
    return { name: i > 0 ? lines[i - 1] : 'ISS (ZARYA)', line1: lines[i], line2: lines[i + 1] };
  }

  function tleEpoch(tle) {
    // Columns 19-32 of line 1: YYDDD.DDDDDDDD
    const yy = parseInt(tle.line1.substring(18, 20), 10);
    const day = parseFloat(tle.line1.substring(20, 32));
    const year = yy < 57 ? 2000 + yy : 1900 + yy;
    return new Date(Date.UTC(year, 0, 1) + (day - 1) * 86400000);
  }

  function makeSatrec(tle) {
    const rec = sat.twoline2satrec(tle.line1, tle.line2);
    if (rec.error) throw new Error('Bad TLE (satrec error ' + rec.error + ')');
    return rec;
  }

  function eciAt(satrec, date) {
    const pv = sat.propagate(satrec, date);
    if (!pv || !pv.position || typeof pv.position === 'boolean') return null;
    return pv;
  }

  /** Subpoint, altitude, speed and sunlight for one moment. */
  function stateAt(satrec, date) {
    const pv = eciAt(satrec, date);
    if (!pv) return null;
    const gmst = sat.gstime(date);
    const geo = sat.eciToGeodetic(pv.position, gmst);
    const v = pv.velocity;
    return {
      date,
      lat: sat.degreesLat(geo.latitude),
      lon: sat.degreesLong(geo.longitude),
      altKm: geo.height,
      speedKmS: Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z),
      sunlit: isSunlit(pv.position, date),
    };
  }

  function sunEciAu(date) {
    return sat.sunPos(sat.jday(date)).rsun;
  }

  function isSunlit(eciKm, date) {
    return sat.shadowFraction(sunEciAu(date), eciKm) < 0.5;
  }

  function observerGd(obs) {
    return {
      latitude: obs.lat / DEG,
      longitude: obs.lon / DEG,
      height: (obs.heightM || 0) / 1000,
    };
  }

  function lookAt(satrec, date, obs) {
    const pv = eciAt(satrec, date);
    if (!pv) return null;
    const gmst = sat.gstime(date);
    const la = sat.ecfToLookAngles(observerGd(obs), sat.eciToEcf(pv.position, gmst));
    return {
      elevation: la.elevation * DEG,
      azimuth: ((la.azimuth * DEG) % 360 + 360) % 360,
      rangeKm: la.rangeSat,
      eci: pv.position,
    };
  }

  /** Sun elevation in degrees as seen by the observer. */
  function sunElevation(date, obs) {
    const r = sunEciAu(date);
    const km = { x: r.x * AU_KM, y: r.y * AU_KM, z: r.z * AU_KM };
    const la = sat.ecfToLookAngles(observerGd(obs), sat.eciToEcf(km, sat.gstime(date)));
    return la.elevation * DEG;
  }

  /** Ground track as an array of [lat, lon] segments, split at the antimeridian. */
  function groundTrack(satrec, start, minutes, stepSec) {
    const segments = [];
    let seg = [];
    let prevLon = null;
    const steps = Math.ceil((minutes * 60) / stepSec);
    for (let k = 0; k <= steps; k++) {
      const s = stateAt(satrec, new Date(start.getTime() + k * stepSec * 1000));
      if (!s) continue;
      if (prevLon !== null && Math.abs(s.lon - prevLon) > 180) {
        // Interpolate the crossing so lines reach the map edge.
        const edge = prevLon > 0 ? 180 : -180;
        const last = seg[seg.length - 1];
        const lonNext = s.lon + (prevLon > 0 ? 360 : -360);
        const t = (edge - last[1]) / (lonNext - last[1]);
        const latEdge = last[0] + t * (s.lat - last[0]);
        seg.push([latEdge, edge]);
        segments.push(seg);
        seg = [[latEdge, -edge]];
      }
      seg.push([s.lat, s.lon]);
      prevLon = s.lon;
    }
    if (seg.length) segments.push(seg);
    return segments;
  }

  /** Radius (km, along the ground) of the area that can see the ISS above the horizon. */
  function footprintRadiusKm(altKm) {
    return EARTH_RADIUS_KM * Math.acos(EARTH_RADIUS_KM / (EARTH_RADIUS_KM + altKm));
  }

  function refineCrossing(satrec, obs, tBelow, tAbove, horizonDeg) {
    // Bisection on elevation == horizonDeg, to ~1 s.
    let a = tBelow, b = tAbove;
    while (Math.abs(b - a) > 1000) {
      const m = (a + b) / 2;
      const el = lookAt(satrec, new Date(m), obs).elevation;
      if (el >= horizonDeg) b = m; else a = m;
    }
    return new Date(b);
  }

  /**
   * Predict passes over an observer.
   * options: { hours, minElevation, horizon, stepSec }
   * A pass runs from rise to set over `horizon` (default 0 deg); it is kept only
   * if its peak reaches `minElevation`. `visible` means at some point the ISS is
   * sunlit, above 10 deg, and the observer's sun is below -6 deg (civil twilight).
   */
  function predictPasses(satrec, obs, start, options) {
    const o = Object.assign({ hours: 72, minElevation: 10, horizon: 0, stepSec: 20 }, options);
    const end = start.getTime() + o.hours * 3600000;
    const step = o.stepSec * 1000;
    const passes = [];

    let t = start.getTime();
    let prev = lookAt(satrec, new Date(t), obs);
    if (!prev) return passes;
    let current = null;

    if (prev.elevation >= o.horizon) {
      current = { rise: new Date(t), riseAz: prev.azimuth, inProgress: true, peakEl: prev.elevation, peakTime: new Date(t), peakAz: prev.azimuth };
    }

    while (t < end + (current ? 30 * 60000 : 0)) {
      const tn = t + step;
      const la = lookAt(satrec, new Date(tn), obs);
      if (!la) break;
      if (!current && prev.elevation < o.horizon && la.elevation >= o.horizon) {
        if (tn > end) break;
        const rise = refineCrossing(satrec, obs, t, tn, o.horizon);
        current = { rise, riseAz: lookAt(satrec, rise, obs).azimuth, peakEl: -90 };
      }
      if (current) {
        if (la.elevation > current.peakEl) {
          current.peakEl = la.elevation;
          current.peakTime = new Date(tn);
          current.peakAz = la.azimuth;
        }
        if (la.elevation < o.horizon) {
          // Refine set time (reverse bisection).
          let a = t, b = tn;
          while (b - a > 1000) {
            const m = (a + b) / 2;
            if (lookAt(satrec, new Date(m), obs).elevation >= o.horizon) a = m; else b = m;
          }
          current.set = new Date(a);
          current.setAz = lookAt(satrec, current.set, obs).azimuth;
          finishPass(satrec, obs, current);
          if (current.peakEl >= o.minElevation) passes.push(current);
          current = null;
        }
      }
      prev = la;
      t = tn;
    }
    return passes;
  }

  function finishPass(satrec, obs, p) {
    p.durationSec = Math.round((p.set - p.rise) / 1000);
    let visibleStart = null, visibleEnd = null;
    for (let tt = p.rise.getTime(); tt <= p.set.getTime(); tt += 10000) {
      const d = new Date(tt);
      const la = lookAt(satrec, d, obs);
      const ok = la.elevation >= 10 && isSunlit(la.eci, d) && sunElevation(d, obs) < -6;
      if (ok) {
        if (!visibleStart) visibleStart = d;
        visibleEnd = d;
      }
    }
    p.visible = !!visibleStart;
    p.visibleStart = visibleStart;
    p.visibleEnd = visibleEnd;
    p.daylight = sunElevation(p.peakTime, obs) > -6;
  }

  function compass(az) {
    const pts = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
    return pts[Math.round(az / 22.5) % 16];
  }

  function haversineKm(lat1, lon1, lat2, lon2) {
    const dLat = (lat2 - lat1) / DEG, dLon = (lon2 - lon1) / DEG;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 / DEG) * Math.cos(lat2 / DEG) * Math.sin(dLon / 2) ** 2;
    return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(a));
  }

  root.ISSOrbit = {
    parseTle, tleEpoch, makeSatrec, stateAt, lookAt, sunElevation,
    groundTrack, footprintRadiusKm, predictPasses, compass, haversineKm,
  };
})(typeof window !== 'undefined' ? window : globalThis);

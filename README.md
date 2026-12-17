# ISS Tracker (first version)

A static website that shows the International Space Station live on a map and
lists upcoming passes over a location you choose.

## Run it
No build step. Serve the folder with any static web server, for example:

    python3 -m http.server 8000

then open http://localhost:8000. (Opening index.html straight from disk may block
the data requests in some browsers, so use a server.)

## How it works
- `orbit.js`: orbit math (position, ground track, footprint, pass prediction,
  visibility) on top of satellite.js (SGP4). No page code, so an alerts service
  can reuse it.
- `app.js`: map (Leaflet + CARTO dark tiles), live panel, location and filters
  (saved in the browser), pass list and countdown.
- Orbit data (TLE) comes from CelesTrak, falling back to wheretheiss.at, then
  to the last saved copy. Refreshed every 6 hours.
- The position is computed in the browser every second. wheretheiss.at is
  polled every 15 s as a cross-check (or as the only source if no TLE loads).
- `vendor/`: Leaflet 1.9.4 and a satellite.js 7.2.0 browser bundle, so no CDN
  is needed.

## Pass rules
- A pass runs from rise to set above the horizon; it is kept if its peak
  reaches the "min peak height" filter (10°, 20°, 30°, 45°).
- "Visible" means at some point the ISS is sunlit, at least 10° up, and the sun
  is more than 6° below your horizon.

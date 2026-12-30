// Aircraft in the air around Tallinn, from adsb.lol's open ADS-B feed (community receivers, ODbL, no key).
// One upstream request per 10 s at most, however many people are looking; the reply is trimmed to what the map draws.
const URL = "https://api.adsb.lol/v2/lat/59.41/lon/24.83/dist/160"; // nautical miles: Helsinki to Pärnu
let hit = null, pending = null;

async function load() {
  const r = await fetch(URL, { headers: { accept: "application/json", "user-agent": "tallinn-live/1.0" }, signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`adsb.lol ${r.status}`);
  const j = await r.json();
  const planes = [];
  for (const a of j.ac || []) {
    if (a.lat == null || a.lon == null || a.alt_baro === "ground" || (a.seen_pos ?? 0) > 30) continue;
    planes.push({
      id: a.hex, call: (a.flight || "").trim() || null, reg: a.r || null, type: a.t || null,
      lat: +a.lat.toFixed(5), lon: +a.lon.toFixed(5),
      alt: typeof a.alt_baro === "number" ? Math.round(a.alt_baro * 0.3048) : null, // metres
      kmh: a.gs != null ? Math.round(a.gs * 1.852) : null, track: a.track != null ? Math.round(a.track) : null,
      vs: a.baro_rate != null ? Math.round(a.baro_rate * 0.00508 * 10) / 10 : null, // m/s
      age: Math.round(a.seen_pos ?? 0),
    });
  }
  return JSON.stringify({ updated: new Date().toISOString(), planes });
}

async function planes() {
  if (hit && Date.now() - hit.at < 10000) return hit.body;
  if (!pending) pending = load().then((body) => { hit = { at: Date.now(), body }; return body; }).finally(() => { pending = null; });
  try { return await pending; } catch (e) { if (hit) return hit.body; throw e; }
}

module.exports = { planes };

// Route and airline for a callsign, from adsbdb.com (free, no key). Routes rarely change, so each answer is kept 6 h.
const routes = new Map(); // callsign → { at, body }
async function planeRoute(callsign) {
  const cs = String(callsign || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
  if (!cs) throw new Error("callsign missing");
  const c = routes.get(cs);
  if (c && Date.now() - c.at < 6 * 3600e3) return c.body;
  const r = await fetch(`https://api.adsbdb.com/v0/callsign/${cs}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) });
  let out = { callsign: cs, airline: null, from: null, to: null };
  if (r.ok) {
    const f = (await r.json())?.response?.flightroute;
    const ap = (a) => a && { iata: a.iata_code || a.icao_code, name: a.name, city: a.municipality, lat: a.latitude, lon: a.longitude };
    if (f) out = { callsign: cs, iata: f.callsign_iata || null, airline: f.airline?.name || null, from: ap(f.origin), to: ap(f.destination) };
  } else if (r.status !== 404) throw new Error(`adsbdb ${r.status}`);
  const body = JSON.stringify(out);
  routes.set(cs, { at: Date.now(), body });
  if (routes.size > 2000) routes.delete(routes.keys().next().value);
  return body;
}

module.exports.planeRoute = planeRoute;

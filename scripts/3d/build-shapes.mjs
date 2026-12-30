// Route shapes for the 3D page, so live vehicles drive along the real streets and rails between GPS fixes
// instead of cutting corners in straight lines.
//
// Input: unzipped GTFS feeds from https://eu-gtfs.remix.com/ (Estonia's open public transport register data):
//   tallinn/  harjumaa/  tartu/  elron/
// Output: public/3d/data/shapes.json
//   { origin: [X0, Y0, METRE],
//     shapes: [[x0, y0, dx1, dy1, dx2, dy2, ...], ...]   // whole metres in the page's local frame, delta-coded
//     lines: { "bus|15": [[shapeIndex, articulatedShare], ...], "tram|T4": [...], "county|104A": [...], ... },
//     rail: [shapeIndex, ...] }                            // every Elron shape: trains match by position, not line
//
// The local frame is the same as public/3d.html: metres east/north of a fixed Web Mercator origin.
// articulatedShare: the share of this shape's trips that Tallinn's GTFS runs with an articulated ("L") bus.
//
// Run: node scripts/3d/build-shapes.mjs <gtfs dir> public/3d/data
import fs from "node:fs";
import path from "node:path";

const [, , SRC, OUT] = process.argv;
if (!SRC || !OUT) { console.error("usage: node build-shapes.mjs <gtfs dir> <out dir>"); process.exit(1); }

const LNG0 = 24.75, LAT0 = 59.43;
const mercY = (lat) => { const s = Math.sin(lat * Math.PI / 180); return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI); };
const X0 = (LNG0 + 180) / 360, Y0 = mercY(LAT0);
const METRE = 1 / (40075016.68557849 * Math.cos(LAT0 * Math.PI / 180));
const toLocal = (lng, lat) => [((lng + 180) / 360 - X0) / METRE, -(mercY(lat) - Y0) / METRE];

// A small CSV reader: GTFS fields here are quoted when they hold commas.
function csv(file) {
  const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  const rows = [];
  let row = [], cur = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; continue; }
    if (c === '"') q = true;
    else if (c === ",") { row.push(cur); cur = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; row.push(cur); cur = ""; if (row.length > 1 || row[0]) rows.push(row); row = []; }
    else cur += c;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  const head = rows.shift();
  return rows.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""])));
}

// Douglas–Peucker in metres: keeps the bends, drops points on straight stretches.
function simplify(pts, tol) {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, ay] = pts[a], [bx, by] = pts[b], dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
    let best = -1, bd = tol;
    for (let i = a + 1; i < b; i++) {
      const [px, py] = pts[i];
      const t = L2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L2)) : 0;
      const d = Math.hypot(ax + dx * t - px, ay + dy * t - py);
      if (d > bd) { bd = d; best = i; }
    }
    if (best > 0) { keep[best] = 1; stack.push([a, best], [best, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}

const shapes = [], shapeIndex = new Map(), lines = {}, rail = [];
function addShapes(dir, pick) {
  const routes = new Map(csv(path.join(SRC, dir, "routes.txt")).map((r) => [r.route_id, r]));
  const vtypes = fs.existsSync(path.join(SRC, dir, "vehicle_types.txt"))
    ? new Map(csv(path.join(SRC, dir, "vehicle_types.txt")).map((v) => [v.vehicle_type_id, v.vehicle_type_name])) : new Map();
  // which shapes each line uses, and how many of each shape's trips are articulated buses
  const use = new Map(); // key -> Map(shape_id -> {n, art})
  for (const t of csv(path.join(SRC, dir, "trips.txt"))) {
    const r = routes.get(t.route_id); if (!r || !t.shape_id) continue;
    const key = pick(r); if (!key) continue;
    if (!use.has(key)) use.set(key, new Map());
    const m = use.get(key), u = m.get(t.shape_id) || { n: 0, art: 0 };
    u.n++; if (vtypes.get(t.vehicle_type_id) === "L") u.art++;
    m.set(t.shape_id, u);
  }
  const wanted = new Set([...use.values()].flatMap((m) => [...m.keys()]));
  // shapes.txt: gather points per wanted shape, then order by sequence
  const raw = new Map();
  for (const p of csv(path.join(SRC, dir, "shapes.txt"))) {
    if (!wanted.has(p.shape_id)) continue;
    if (!raw.has(p.shape_id)) raw.set(p.shape_id, []);
    raw.get(p.shape_id).push([Number(p.shape_pt_sequence), Number(p.shape_pt_lon), Number(p.shape_pt_lat)]);
  }
  for (const [id, pts] of raw) {
    pts.sort((a, b) => a[0] - b[0]);
    const local = simplify(pts.map(([, lng, lat]) => toLocal(lng, lat)), 1.2).map(([x, y]) => [Math.round(x), Math.round(y)]);
    const flat = [];
    let px = 0, py = 0;
    for (const [x, y] of local) { if (flat.length && x === px && y === py) continue; flat.push(x - px, y - py); px = x; py = y; }
    if (flat.length < 4) continue;
    shapeIndex.set(`${dir}/${id}`, shapes.length);
    shapes.push(flat);
  }
  for (const [key, m] of use) {
    const list = [];
    for (const [sid, u] of m) { const k = shapeIndex.get(`${dir}/${sid}`); if (k != null) list.push([k, Math.round((u.art / u.n) * 100) / 100]); }
    if (!list.length) continue;
    (lines[key] ||= []).push(...list);
    if (key.startsWith("train|")) rail.push(...list.map(([k]) => k));
  }
}

// Tallinn: route ids name the mode (tallinna-lin_bus_…, _trol_…, _tram_…), the same split as the live feed.
addShapes("tallinn", (r) => {
  const m = /_(bus|trol|tram)_/.exec(r.route_id); if (!m) return null;
  return `${m[1] === "trol" ? "troll" : m[1]}|${r.route_short_name}`;
});
addShapes("harjumaa", (r) => `county|${r.route_short_name}`);
addShapes("tartu", (r) => (r.competent_authority === "Tartu linn" ? `tartu|${r.route_short_name}` : null));
addShapes("elron", (r) => `train|${r.route_short_name}`);

fs.mkdirSync(OUT, { recursive: true });
const body = JSON.stringify({ origin: [X0, Y0, METRE], shapes, lines, rail: [...new Set(rail)] });
fs.writeFileSync(path.join(OUT, "shapes.json"), body);
const pts = shapes.reduce((s, a) => s + a.length / 2, 0);
console.log(`${shapes.length} shapes, ${pts} points, ${Object.keys(lines).length} lines, ${(body.length / 1e6).toFixed(2)} MB`);

#!/usr/bin/env node
// Trees and street lamps for /3d, from OpenStreetMap (© OpenStreetMap contributors, ODbL) via Overpass.
// Usage: node scripts/3d/build-osm-points.mjs <out-dir>
//
// Writes trees.bin and lamps.bin:
//   "TLP1" | u32 count | u32 stride (floats per point) | f32 pad | f64 originX | f64 originY | f64 metre
//   | f32[count*stride]  x, y (metres east / north of the origin, in Web Mercator) [, tree height]
// originX/Y are Web Mercator coordinates (0..1) and `metre` is one metre in those units at the origin, so
// the page places points with one matrix and no float32 jitter.

import fs from "node:fs";
import path from "node:path";

const OUT = process.argv[2];
if (!OUT) { console.error("usage: build-osm-points.mjs <out-dir>"); process.exit(1); }
const BBOX = "59.35,24.55,59.51,24.95"; // Tallinn and its edges
const LNG0 = 24.75, LAT0 = 59.43;

const mx = (lng) => (lng + 180) / 360;
const my = (lat) => { const s = Math.sin((lat * Math.PI) / 180); return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI); };
const X0 = mx(LNG0), Y0 = my(LAT0);
const METRE = 1 / (40075016.68557849 * Math.cos((LAT0 * Math.PI) / 180)); // mercator units per metre at the origin
const local = (lng, lat) => [(mx(lng) - X0) / METRE, -(my(lat) - Y0) / METRE]; // y north

async function overpass(q) {
  const r = await fetch("https://overpass-api.de/api/interpreter", {
    method: "POST", headers: { "user-agent": "tallinn-live-3d-build", "content-type": "application/x-www-form-urlencoded" },
    body: "data=" + encodeURIComponent(`[out:json][timeout:120];${q}`),
  });
  if (!r.ok) throw new Error(`overpass ${r.status}`);
  return (await r.json()).elements;
}

function write(file, rows, stride) {
  const head = 16 + 24, buf = Buffer.alloc(head + rows.length * stride * 4);
  buf.write("TLP1", 0, "ascii"); buf.writeUInt32LE(rows.length, 4); buf.writeUInt32LE(stride, 8);
  buf.writeDoubleLE(X0, 16); buf.writeDoubleLE(Y0, 24); buf.writeDoubleLE(METRE, 32);
  let o = head;
  for (const r of rows) for (let k = 0; k < stride; k++) { buf.writeFloatLE(r[k], o); o += 4; }
  fs.writeFileSync(path.join(OUT, file), buf);
  console.log(`${file}: ${rows.length} points, ${(buf.length / 1024).toFixed(0)} KB`);
}

fs.mkdirSync(OUT, { recursive: true });
// deterministic jitter so a rebuild gives the same forest
let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);

const trees = [];
for (const e of await overpass(`node["natural"="tree"](${BBOX});out;`)) {
  const h = Number.parseFloat(e.tags?.height);
  trees.push([...local(e.lon, e.lat), Number.isFinite(h) && h > 2 && h < 40 ? h : 7 + rnd() * 8]);
}
// tree rows: a tree every ~8 m along the line
for (const w of await overpass(`way["natural"="tree_row"](${BBOX});out geom;`)) {
  const g = (w.geometry || []).map((p) => local(p.lon, p.lat));
  for (let i = 1; i < g.length; i++) {
    const [ax, ay] = g[i - 1], [bx, by] = g[i], len = Math.hypot(bx - ax, by - ay);
    for (let d = i === 1 ? 0 : 8; d < len; d += 8) trees.push([ax + ((bx - ax) * d) / len, ay + ((by - ay) * d) / len, 7 + rnd() * 7]);
  }
}
write("trees.bin", trees, 3);

const lamps = (await overpass(`node["highway"="street_lamp"](${BBOX});out skel;`)).map((e) => local(e.lon, e.lat));
write("lamps.bin", lamps, 2);

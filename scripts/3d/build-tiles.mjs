#!/usr/bin/env node
// Builds the 3D building tiles for /3d from the Estonian LOD2 building models.
//
// Source: Maa- ja Ruumiamet, "Hoonete 3D ruumiandmed" (LOD2, CityGML), one file per municipality:
//   https://geoportaal.maaruum.ee/est/ruumiandmed/geo3d/laadi-3d-andmed-alla-p833.html
// Open data; credit "Hoonete 3D ruumiandmed: Maa- ja Ruumiamet <year>".
//
// Usage: node scripts/3d/build-tiles.mjs <hooned_lod2-Tallinn.gml> <out-dir> [cell-metres]
//
// Output, one binary file per square cell (default 500 m) plus index.json:
//   "TLB2" | u32 vertexCount | u32 indexCount | f32 unit (metres per step)
//   | i16[4*vertexCount] vertices: x east, y north, z up (relative to the cell centre, z from each
//     building's own lowest point so every building stands on the flat map), and u: the distance along
//     the wall the vertex belongs to (0 on roofs)
//   | u32[indexCount] triangle indices
// Normals are not stored: the page shades flat from screen-space derivatives. Roof corners are shared;
// walls get their own corners so each can carry its own u, which the page uses to lay out windows
// exactly (working the wall direction out per pixel is too noisy and made window edges grainy).
// index.json gives each cell's centre in lng/lat plus where 100 m east and 100 m north land, so the page
// can place the cell exactly (L-EST97 grid north is ~0.6° off true north in Tallinn).

import fs from "node:fs";
import path from "node:path";

const [, , SRC, OUT, CELL_ARG] = process.argv;
if (!SRC || !OUT) { console.error("usage: build-tiles.mjs <lod2.gml> <out-dir> [cell-metres]"); process.exit(1); }
const CELL = Number(CELL_ARG) || 500;
const UNIT = 0.02; // 2 cm steps: int16 covers ±655 m around the cell centre and up to 655 m high

// ---------- EPSG:3301 (L-EST97, Lambert conformal conic 2SP on GRS80) → WGS84 lng/lat ----------
const A = 6378137, F = 1 / 298.257222101, E2 = 2 * F - F * F, E = Math.sqrt(E2);
const rad = Math.PI / 180;
const P1 = 59.33333333333334 * rad, P2 = 58 * rad, P0 = 57.51755393055556 * rad, L0 = 24 * rad;
const FE = 500000, FN = 6375000;
const mf = (p) => Math.cos(p) / Math.sqrt(1 - E2 * Math.sin(p) ** 2);
const tf = (p) => Math.tan(Math.PI / 4 - p / 2) / ((1 - E * Math.sin(p)) / (1 + E * Math.sin(p))) ** (E / 2);
const m1 = mf(P1), m2 = mf(P2), t1 = tf(P1), t2 = tf(P2), t0 = tf(P0);
const N_ = (Math.log(m1) - Math.log(m2)) / (Math.log(t1) - Math.log(t2));
const F_ = m1 / (N_ * t1 ** N_);
const R0 = A * F_ * t0 ** N_;
function toLngLat(east, north) {
  const dx = east - FE, dy = R0 - (north - FN);
  const r = Math.sign(N_) * Math.sqrt(dx * dx + dy * dy);
  const t = (r / (A * F_)) ** (1 / N_);
  const theta = Math.atan2(dx, dy);
  let p = Math.PI / 2 - 2 * Math.atan(t);
  for (let k = 0; k < 8; k++) {
    const es = E * Math.sin(p);
    p = Math.PI / 2 - 2 * Math.atan(t * ((1 - es) / (1 + es)) ** (E / 2));
  }
  return [(theta / N_ + L0) / rad, p / rad];
}

// ---------- polygon triangulation (ear clipping on the polygon's dominant plane) ----------
function triangulate(ring) { // ring: [[x,y,z],...] without the closing repeat; returns index triples
  const n = ring.length;
  if (n < 3) return [];
  // Newell normal → drop the axis it points along most
  let nx = 0, ny = 0, nz = 0;
  for (let i = 0; i < n; i++) {
    const a = ring[i], b = ring[(i + 1) % n];
    nx += (a[1] - b[1]) * (a[2] + b[2]); ny += (a[2] - b[2]) * (a[0] + b[0]); nz += (a[0] - b[0]) * (a[1] + b[1]);
  }
  const ax = Math.abs(nx), ay = Math.abs(ny), az = Math.abs(nz);
  if (ax + ay + az < 1e-6) return [];
  const [u, v, s] = az >= ax && az >= ay ? [0, 1, Math.sign(nz)] : ax >= ay ? [1, 2, Math.sign(nx)] : [2, 0, Math.sign(ny)];
  const pts = ring.map((p) => [p[u], p[v] * s]); // flip so the ring is counter-clockwise in 2D
  const idx = [...Array(n).keys()], out = [];
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const inside = (p, a, b, c) => cross(a, b, p) >= -1e-9 && cross(b, c, p) >= -1e-9 && cross(c, a, p) >= -1e-9;
  let guard = 0;
  while (idx.length > 3 && guard++ < 10000) {
    let clipped = false;
    for (let i = 0; i < idx.length; i++) {
      const ia = idx[(i + idx.length - 1) % idx.length], ib = idx[i], ic = idx[(i + 1) % idx.length];
      const a = pts[ia], b = pts[ib], c = pts[ic];
      if (cross(a, b, c) <= 1e-9) continue; // reflex or flat corner
      let ok = true;
      for (const j of idx) { if (j !== ia && j !== ib && j !== ic && inside(pts[j], a, b, c)) { ok = false; break; } }
      if (!ok) continue;
      out.push([ia, ib, ic]); idx.splice(i, 1); clipped = true; break;
    }
    if (!clipped) break; // self-touching ring: fall back to a fan for what is left
  }
  if (idx.length === 3) out.push([idx[0], idx[1], idx[2]]);
  else for (let i = 1; i + 1 < idx.length; i++) out.push([idx[0], idx[i], idx[i + 1]]);
  return out;
}

// ---------- read buildings ----------
const cells = new Map(); // key → { e0, n0, verts: number[], tris: number[], buildings }
function cellFor(e, n) {
  const ce = Math.floor(e / CELL), cn = Math.floor(n / CELL), key = `${ce}_${cn}`;
  let c = cells.get(key);
  if (!c) cells.set(key, (c = { key, e0: (ce + 0.5) * CELL, n0: (cn + 0.5) * CELL, verts: [], tris: [], buildings: 0 }));
  return c;
}
let buildings = 0, polygons = 0, skipped = 0;
function addBuilding(xml) {
  const rings = [];
  for (const m of xml.matchAll(/<gml:posList[^>]*>([^<]+)<\/gml:posList>/g)) {
    const nums = m[1].trim().split(/\s+/).map(Number), ring = [];
    for (let i = 0; i + 2 < nums.length; i += 3) {
      const p = [nums[i + 1], nums[i], nums[i + 2]]; // file order is north, east, height
      const last = ring[ring.length - 1];
      if (!last || Math.abs(last[0] - p[0]) + Math.abs(last[1] - p[1]) + Math.abs(last[2] - p[2]) > 0.005) ring.push(p);
    }
    if (ring.length > 1) { const a = ring[0], b = ring[ring.length - 1]; if (Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]) < 0.005) ring.pop(); }
    if (ring.length >= 3) rings.push(ring);
  }
  if (!rings.length) { skipped++; return; }
  let se = 0, sn = 0, cnt = 0, zmin = Infinity;
  for (const r of rings) for (const p of r) { se += p[0]; sn += p[1]; cnt++; if (p[2] < zmin) zmin = p[2]; }
  const c = cellFor(se / cnt, sn / cnt);
  const local = new Map(); // shared roof corners within this building
  const vid = (p, dir, wall) => {
    const x = Math.round((p[0] - c.e0) / UNIT), y = Math.round((p[1] - c.n0) / UNIT), z = Math.round((p[2] - zmin) / UNIT);
    if (Math.abs(x) > 32767 || Math.abs(y) > 32767 || z > 32767) return -1;
    const u = dir ? Math.max(-32767, Math.min(32767, Math.round(((p[0] - c.e0) * dir[0] + (p[1] - c.n0) * dir[1]) / UNIT))) : 0;
    const k = `${x},${y},${z},${u}`;
    let id = wall.get(k) ?? (dir ? undefined : local.get(k));
    if (id === undefined) { id = c.verts.length / 4; c.verts.push(x, y, z, u); (dir ? wall : local).set(k, id); }
    return id;
  };
  for (const ring of rings) {
    // polygon normal (Newell); a wall gets a horizontal direction along it
    let nx = 0, ny = 0, nz = 0;
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i], b = ring[(i + 1) % ring.length];
      nx += (a[1] - b[1]) * (a[2] + b[2]); ny += (a[2] - b[2]) * (a[0] + b[0]); nz += (a[0] - b[0]) * (a[1] + b[1]);
    }
    const nl = Math.hypot(nx, ny, nz), hl = Math.hypot(nx, ny);
    const dir = nl && Math.abs(nz) / nl < 0.12 && hl ? [-ny / hl, nx / hl] : null;
    const wall = new Map();
    const ids = ring.map((p) => vid(p, dir, wall));
    if (ids.includes(-1)) continue;
    for (const [a, b, d] of triangulate(ring)) if (ids[a] !== ids[b] && ids[b] !== ids[d] && ids[a] !== ids[d]) c.tris.push(ids[a], ids[b], ids[d]);
    polygons++;
  }
  c.buildings++; buildings++;
}

const stream = fs.createReadStream(SRC, { encoding: "utf8", highWaterMark: 1 << 22 });
let buf = "";
for await (const chunk of stream) {
  buf += chunk;
  let end;
  while ((end = buf.indexOf("</bldg:Building>")) !== -1) {
    const start = buf.lastIndexOf("<bldg:Building", end);
    if (start !== -1) addBuilding(buf.slice(start, end));
    buf = buf.slice(end + 16);
  }
  if (buf.length > 1 << 24) buf = buf.slice(-(1 << 20)); // never hold more than a little unparsed text
  if (buildings && buildings % 5000 < 50) process.stdout.write(`\r${buildings} buildings`);
}

// ---------- write tiles ----------
fs.mkdirSync(OUT, { recursive: true });
const index = { source: "Hoonete 3D ruumiandmed: Maa- ja Ruumiamet", crs: "EPSG:3301", cell: CELL, unit: UNIT, tiles: [] };
let bytes = 0;
for (const c of cells.values()) {
  if (!c.tris.length) continue;
  const vc = c.verts.length / 4, ic = c.tris.length;
  const posBytes = vc * 8, pad = 0;
  const out = Buffer.alloc(16 + posBytes + pad + ic * 4);
  out.write("TLB2", 0, "ascii"); out.writeUInt32LE(vc, 4); out.writeUInt32LE(ic, 8); out.writeFloatLE(UNIT, 12);
  let o = 16;
  for (const v of c.verts) { out.writeInt16LE(v, o); o += 2; }
  o += pad;
  for (const t of c.tris) { out.writeUInt32LE(t, o); o += 4; }
  fs.writeFileSync(path.join(OUT, `${c.key}.bin`), out);
  bytes += out.length;
  const [lng, lat] = toLngLat(c.e0, c.n0), east = toLngLat(c.e0 + 100, c.n0), north = toLngLat(c.e0, c.n0 + 100);
  index.tiles.push({ k: c.key, lng: +lng.toFixed(7), lat: +lat.toFixed(7), east: east.map((x) => +x.toFixed(7)), north: north.map((x) => +x.toFixed(7)), b: c.buildings, v: vc, i: ic });
}
fs.writeFileSync(path.join(OUT, "index.json"), JSON.stringify(index));
console.log(`\n${buildings} buildings, ${polygons} polygons, ${skipped} without geometry → ${index.tiles.length} tiles, ${(bytes / 1e6).toFixed(1)} MB`);

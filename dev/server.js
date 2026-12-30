// Tallinn Live — tiny zero-dependency LOCAL dev server (not deployed).
// Serves ../public and the same endpoints that run as Vercel functions in api/.
// It lives under dev/ on purpose: a root server.js with a "start" script makes Vercel treat the
// whole project as one Node server, which bypasses the CDN and the per-route caches.
const http = require("http");
const fs = require("fs");
const path = require("path");
const { getVehicles, getStops, getDepartures, plan, geocode, trip, station, weather, vehicleRoute, lineRoutes, alerts } = require("../lib/transit");

const { sendContact, ContactError } = require("../lib/contact");
const { flights } = require("../lib/flights");
const { planes, planeRoute } = require("../lib/planes");
if (!process.env.RESEND_API_KEY) process.env.CONTACT_DRY_RUN = "1";

const PORT = process.env.PORT || 5180;
const PUBLIC = path.join(__dirname, "..", "public");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
};

http
  .createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    try {
      // Resolve the body first so a failing upstream becomes a 502, never a crash or a half-sent response.
      const json = async (bodyPromise, cache) => {
        const body = await bodyPromise;
        res.writeHead(200, { "content-type": "application/json", "cache-control": cache });
        res.end(body);
      };
      const q = (k) => url.searchParams.get(k);
      if (url.pathname === "/api/vehicles") return await json(getVehicles(), "no-store");
      if (url.pathname === "/api/stops") return await json(getStops(), "no-cache");
      if (url.pathname === "/api/departures") return await json(getDepartures(q("ids")), "no-store");
      if (url.pathname === "/api/plan") return await json(plan(q("from"), q("to"), q("time"), q("arriveBy") === "1", q("n")), "no-store");
      if (url.pathname === "/api/geocode") return await json(geocode(q("q")), "no-cache");
      if (url.pathname === "/api/trip") return await json(trip(q("id")), "no-cache");
      if (url.pathname === "/api/vroute") return await json(q("mode") === "line" ? lineRoutes(q("type"), q("line")) : vehicleRoute(q("type"), q("line"), q("lat"), q("lon"), q("heading"), q("dest"), q("start")), "no-store");
      if (url.pathname === "/api/alerts") return await json(alerts(), "no-cache");
      if (url.pathname === "/api/weather") return await json(weather(q("city")), "no-cache");
      if (url.pathname === "/api/station" && q("plane")) return await json(planeRoute(q("plane")), "no-cache");
      if (url.pathname === "/api/station" && q("planes") != null) return await json(planes(), "no-store");
      if (url.pathname === "/api/station" && q("airport") != null) return await json(flights(q("lang")), "no-store");
      if (url.pathname === "/api/station") return await json(station(q("name"), q("lat"), q("lon")), "no-store");
      if (url.pathname === "/api/contact") {
        // Locally, without RESEND_API_KEY, messages are only printed (CONTACT_DRY_RUN=1 is set below).
        const send = (status, obj) => { res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(obj)); };
        if (req.method !== "POST") return send(405, { error: "method" });
        let raw = ""; for await (const c of req) { raw += c; if (raw.length > 20000) break; }
        let body = {}; try { body = JSON.parse(raw); } catch {}
        try { return send(200, await sendContact(body, req.socket.remoteAddress)); }
        catch (e) { return send(e instanceof ContactError ? e.status : 502, { error: e.code || "send" }); }
      }

      let p = url.pathname === "/" ? "/index.html" : url.pathname;
      if (p === "/install") p = "/install.html";
      p = path.normalize(p).replace(/^(\.\.[\/\\])+/, "");
      const file = path.join(PUBLIC, p);
      if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404); return res.end("not found");
      }
      res.writeHead(200, { "content-type": MIME[path.extname(file)] || "application/octet-stream" });
      fs.createReadStream(file).pipe(res);
    } catch (e) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String(e.message || e) }));
    }
  })
  .listen(PORT, () => console.log(`Tallinn Live → http://localhost:${PORT}`));

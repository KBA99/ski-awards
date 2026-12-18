#!/usr/bin/env node
// Ski trip awards server: serves index.html and keeps every name, award, ballot and result
// in one JSON file, pushing changes to every open phone live. No dependencies.
//
//   node server.js                  (PORT=3000, DATA=./data.json by default)
//
// On first run it makes a host key and prints a host link. Open that link once on the host's
// phone; everyone else just opens the plain address.
"use strict";
const http = require("http"), fs = require("fs"), path = require("path"), crypto = require("crypto"), os = require("os");

const PORT = +process.env.PORT || 3000;
const DATA = path.resolve(process.env.DATA || path.join(__dirname, "data.json"));
const PAGE = path.join(__dirname, "index.html");
const DOC_PATH = /^(config\/event|(people|awards|results|votes|drafts)\/[A-Za-z0-9_-]{1,64})$/;
const GUEST_ID = /^g_[A-Za-z0-9_-]{10,64}$/;

let store = {hostKey: process.env.HOST_KEY || "", docs: {}};
try { store = {...store, ...JSON.parse(fs.readFileSync(DATA, "utf8"))}; } catch (e){ if (e.code !== "ENOENT") throw e; }
if (process.env.HOST_KEY) store.hostKey = process.env.HOST_KEY;
if (!store.hostKey) store.hostKey = crypto.randomBytes(12).toString("base64url");
save();

function save(){
  const tmp = DATA + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(store, null, 1));
  fs.renameSync(tmp, DATA);
}
const isHost = key => typeof key === "string" && key.length > 0 && key.length === store.hostKey.length &&
  crypto.timingSafeEqual(Buffer.from(key), Buffer.from(store.hostKey));

// Guests see everything except other people's ballots and drafts, and the Admin page code.
function view(client){
  if (client.host) return store.docs;
  const out = {};
  for (const [p, d] of Object.entries(store.docs)){
    if ((p.startsWith("votes/") || p.startsWith("drafts/")) && p.split("/")[1] !== client.uid) continue;
    if (p === "config/event"){ const {code, ...rest} = d; out[p] = rest; } else out[p] = d;
  }
  return out;
}
const clients = new Set();
function push(client){ client.res.write("data: " + JSON.stringify({docs: view(client)}) + "\n\n"); }
const broadcast = () => clients.forEach(push);
setInterval(() => clients.forEach(c => c.res.write(": ping\n\n")), 25000).unref();

function guestMayWrite(op, uid){
  if (!GUEST_ID.test(uid || "") || (op.path !== "votes/" + uid && op.path !== "drafts/" + uid)) return false;
  if (op.op === "delete") return true;
  const d = op.data;
  return op.op === "set" && d && typeof d.voter === "string" && store.docs["people/" + d.voter] &&
    d.picks && typeof d.picks === "object" && !Array.isArray(d.picks) && Object.keys(d.picks).length <= 200;
}
function apply(ops, client){
  if (!Array.isArray(ops) || !ops.length || ops.length > 200) return [400, "bad_request"];
  for (const op of ops){
    if (!op || typeof op.path !== "string" || !DOC_PATH.test(op.path) || !["set", "update", "delete"].includes(op.op)) return [400, "bad_request"];
    if (op.op !== "delete" && (!op.data || typeof op.data !== "object" || Array.isArray(op.data))) return [400, "bad_request"];
    if (!client.host && !guestMayWrite(op, client.uid)) return [403, "permission_denied"];
  }
  const next = {...store.docs};
  for (const op of ops){
    if (op.op === "set") next[op.path] = op.data;
    else if (op.op === "delete") delete next[op.path];
    else if (!next[op.path]) return [400, "invalid_argument"];
    else next[op.path] = {...next[op.path], ...op.data};
  }
  store.docs = next; save(); broadcast();
  return [200, "ok"];
}

function readBody(req){
  return new Promise((ok, no) => {
    let size = 0; const parts = [];
    req.on("data", c => { size += c.length; if (size > 256 * 1024){ no(new Error("too big")); req.destroy(); } else parts.push(c); });
    req.on("end", () => { try { ok(JSON.parse(Buffer.concat(parts).toString("utf8"))); } catch (e){ no(e); } });
    req.on("error", no);
  });
}
const json = (res, code, body) => { res.writeHead(code, {"Content-Type": "application/json", "Cache-Control": "no-store"}); res.end(JSON.stringify(body)); };

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const who = {host: isHost(req.headers["x-host-key"] || url.searchParams.get("key")), uid: req.headers["x-uid"] || url.searchParams.get("uid") || ""};
  try {
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")){
      res.writeHead(200, {"Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache"});
      return fs.createReadStream(PAGE).pipe(res);
    }
    if (req.method === "GET" && url.pathname === "/api/hello") return json(res, 200, {ok: true, host: who.host});
    if (req.method === "GET" && url.pathname === "/api/events"){
      res.writeHead(200, {"Content-Type": "text/event-stream", "Cache-Control": "no-store", "X-Accel-Buffering": "no"});
      const client = {...who, res};
      clients.add(client); push(client);
      req.on("close", () => clients.delete(client));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/write"){
      const body = await readBody(req).catch(() => null);
      if (!body) return json(res, 400, {code: "bad_request"});
      const [code, msg] = apply(body.ops, who);
      return json(res, code, {code: msg});
    }
    json(res, 404, {code: "not_found"});
  } catch (e){
    console.error(e); if (!res.headersSent) json(res, 500, {code: "internal"});
  }
}).listen(PORT, () => {
  const ips = Object.values(os.networkInterfaces()).flat().filter(i => i && i.family === "IPv4" && !i.internal).map(i => i.address);
  const base = "http://" + (ips[0] || "localhost") + ":" + PORT + "/";
  console.log("Ski trip awards running on port " + PORT + ", saving to " + DATA);
  console.log("Voting link (share this): " + base);
  console.log("Host link (open once on your phone, keep private): " + base + "#host=" + store.hostKey);
  console.log("Use your server's public address in place of " + (ips[0] || "localhost") + " if phones connect over the internet.");
});

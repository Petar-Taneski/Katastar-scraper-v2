// @ts-check
// Local network server: serves the web page and runs lookup jobs.
// Open http://<this-computer-name>.local:8765 from any device on the same Wi-Fi.
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { loadConfig, APP_ROOT, DATA_DIR, CONFIG_FILE } from "./config.js";
import { Portal } from "./portal.js";
import { JobManager, jobSummary, loadMunicipalities } from "./jobs.js";
import { Matcher } from "./matcher.js";
import { parseFile, parseText } from "./parse.js";
import { planItems } from "./plan.js";
import { buildWorkbook } from "./excel.js";

const PUBLIC_DIR = path.join(APP_ROOT, "public");
const LOG_FILE = path.join(DATA_DIR, "server.log");
const MAX_BODY_BYTES = 30 * 1024 * 1024;

const { config, created } = loadConfig();

function log(msg) {
  const line = `${new Date().toISOString()} ${msg}`;
  console.log(line);
  try {
    // Keep the log from growing forever.
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 5 * 1024 * 1024) {
      fs.renameSync(LOG_FILE, `${LOG_FILE}.old`);
    }
    fs.appendFileSync(LOG_FILE, line + "\n");
  } catch {
    /* logging must never crash the app */
  }
}

const portal = new Portal({ delayMs: config.requestDelayMs, timeoutMs: config.requestTimeoutMs, log });
const jobs = new JobManager(portal, log);

/** @type {Matcher|null} */
let matcher = null;
async function getMatcher() {
  if (!matcher) matcher = new Matcher(await loadMunicipalities(portal, log));
  return matcher;
}

// ---------- HTTP helpers ----------

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("Датотеката е преголема."));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readJson(req) {
  const buf = await readBody(req);
  return buf.length ? JSON.parse(buf.toString("utf8")) : {};
}

/** Constant-time password check for HTTP Basic auth (any username). */
function authorized(req) {
  if (!config.requirePassword) return true;
  // The computer running the app does not need the password; other devices do.
  const remote = req.socket.remoteAddress || "";
  if (remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1") return true;
  const header = req.headers.authorization || "";
  if (!header.startsWith("Basic ")) return false;
  const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
  const password = decoded.slice(decoded.indexOf(":") + 1);
  const a = crypto.createHash("sha256").update(password).digest();
  const b = crypto.createHash("sha256").update(config.password).digest();
  return crypto.timingSafeEqual(a, b);
}

function serveStatic(res, urlPath) {
  const file = path.join(PUBLIC_DIR, urlPath === "/" ? "index.html" : urlPath);
  if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404);
    res.end("Not found");
    return;
  }
  res.writeHead(200, {
    "Content-Type": CONTENT_TYPES[path.extname(file)] || "application/octet-stream",
    "Cache-Control": "no-cache",
  });
  fs.createReadStream(file).pipe(res);
}

/** Safe ASCII + UTF-8 filename for downloads. */
function contentDisposition(name) {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

// ---------- API ----------

/**
 * Parses input and matches KO names, without starting anything. Used for the preview.
 * Body: { text } or { filename, contentBase64 }
 */
async function apiPreview(body) {
  const parsed = body.contentBase64
    ? await parseFile(String(body.filename || "input.txt"), Buffer.from(body.contentBase64, "base64"))
    : parseText(String(body.text || ""));
  const m = await getMatcher();
  const { items, duplicates, route } = planItems(parsed.rows, m, parsed.context);
  return { items, duplicates, route, skipped: parsed.skipped, inputRows: parsed.rows.length };
}

/** Routes /api/* requests. */
async function handleApi(req, res, url) {
  const parts = url.pathname.split("/").filter(Boolean); // ["api", ...]
  const method = req.method || "GET";

  if (parts[1] === "info" && method === "GET") {
    return sendJson(res, 200, { addresses: lanAddresses(), requestDelayMs: config.requestDelayMs });
  }

  if (parts[1] === "preview" && method === "POST") {
    return sendJson(res, 200, await apiPreview(await readJson(req)));
  }

  if (parts[1] === "jobs" && parts.length === 2) {
    if (method === "GET") return sendJson(res, 200, jobs.list());
    if (method === "POST") {
      const body = await readJson(req);
      const preview = await apiPreview(body);
      if (!preview.items.length) return sendJson(res, 400, { error: "Нема парцели за пребарување." });
      const job = jobs.create(String(body.name || "").trim(), preview.items, preview.route);
      return sendJson(res, 201, jobSummary(job));
    }
  }

  const id = parts[2];
  const job = id ? jobs.get(id) : null;
  if (parts[1] === "jobs" && id) {
    if (!job) return sendJson(res, 404, { error: "Не постои." });
    const action = parts[3];
    if (!action && method === "GET") {
      return sendJson(res, 200, {
        ...jobSummary(job),
        items: job.items.map(({ key, parcel, inputKo, inputDept, departmentName, municipalityName, match, matchNote, state, error, certificates }) => ({
          key, parcel, inputKo, inputDept, departmentName, municipalityName, match, matchNote, state, error, certificates,
        })),
      });
    }
    if (!action && method === "DELETE") {
      jobs.delete(job.id);
      return sendJson(res, 200, { ok: true });
    }
    if (method === "POST" && action === "pause") return sendJson(res, 200, jobSummary(jobs.pause(job.id)));
    if (method === "POST" && action === "resume") return sendJson(res, 200, jobSummary(jobs.resume(job.id)));
    if (method === "POST" && action === "retry-failed") return sendJson(res, 200, jobSummary(jobs.retryFailed(job.id)));
    if (method === "GET" && action === "excel") {
      const buf = await buildWorkbook(job);
      const safeName = job.name.replace(/[\\/:*?"<>|]+/g, "_").slice(0, 80);
      res.writeHead(200, {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": contentDisposition(`${safeName}.xlsx`),
        "Cache-Control": "no-store",
      });
      return res.end(buf);
    }
  }

  sendJson(res, 404, { error: "Not found" });
}

const server = http.createServer(async (req, res) => {
  try {
    if (!authorized(req)) {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="Katastar", charset="UTF-8"' });
      res.end("Потребна е лозинка.");
      return;
    }
    const url = new URL(req.url || "/", "http://localhost");
    if (url.pathname.startsWith("/api/")) await handleApi(req, res, url);
    else serveStatic(res, decodeURIComponent(url.pathname));
  } catch (err) {
    log(`request error ${req.method} ${req.url}: ${err?.stack || err}`);
    if (!res.headersSent) sendJson(res, 500, { error: err?.message || "Грешка" });
    else res.end();
  }
});

/** Addresses that open the app: this computer only, or also other devices on the network. */
function lanAddresses() {
  if (!config.allowOtherDevices) return [`http://localhost:${config.port}`];
  const host = os.hostname().replace(/\.local$/i, "");
  const urls = [`http://${host}.local:${config.port}`];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === "IPv4" && !a.internal) urls.push(`http://${a.address}:${config.port}`);
    }
  }
  return urls;
}

// Local-only by default: only this computer can connect (no firewall prompt, invisible to the network).
const LISTEN_HOST = config.allowOtherDevices ? "0.0.0.0" : "127.0.0.1";

server.listen(config.port, LISTEN_HOST, () => {
  const lines = [
    "",
    "  Катастар пребарување работи.",
    "",
    "  Отвори во прелистувач:         http://localhost:" + config.port,
    ...(config.allowOtherDevices
      ? [
          "  Од друг уред на истата мрежа:",
          ...lanAddresses().map((u) => "     " + u),
          "",
          config.requirePassword
            ? `  Лозинка: ${config.password}${created ? "   (нова, зачувана во " + CONFIG_FILE + ")" : ""}`
            : `  Без лозинка (може да се вклучи во ${CONFIG_FILE}).`,
        ]
      : []),
    "",
    "  Не го затворај овој прозорец додека се користи (може да се минимизира).",
    "",
  ];
  console.log(lines.join("\n"));
  log(`server listening on port ${config.port}`);
  jobs.load();
  getMatcher().catch((err) => log(`could not load municipality list yet: ${err.message}`));
});

server.on("error", (err) => {
  // @ts-ignore
  if (err.code === "EADDRINUSE") {
    console.error(`\n  Апликацијата веќе работи (портата ${config.port} е зафатена). Отвори http://localhost:${config.port}\n`);
    process.exit(2); // start.bat: already running, nothing to show
  }
  throw err;
});

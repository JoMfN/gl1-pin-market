#!/usr/bin/env node
// GL1 ingest node ("attestor"): the customs office in front of the cluster.
//
// It takes bytes in (upload) or pulls a public CID (fetch), inspects them in quarantine,
// computes the CID with a frozen profile, measures the DAG, publishes a scan report and
// signs an EIP-712 attestation that PinMarket.requestPin() checks on-chain.
// The cluster never talks to the uploader: its sidecar pulls a CAR file from here.
// This node needs no chain access and no swarm.key; it can run on a strong local machine.
//
//   POST /v1/sessions                       -> { id }
//   PUT  /v1/sessions/:id/files/:name       body = raw file bytes (streamed to disk)
//   POST /v1/sessions/:id/seal              -> { job }     one file: file CID; several: folder CID
//   POST /v1/fetch      { cid }             -> { job }     user 3: pull a public CID
//   POST /v1/renew      { cid }             -> attestation for a CID attested before (hash lists re-checked)
//   GET  /v1/jobs/:id                       -> { state, ..., attestation, signature }
//   GET  /v1/reports/:hash                  -> public scan report (its sha256 is on-chain)
//   GET  /v1/car/:cid                       -> CAR stream, Authorization: Bearer <sidecar token>
//   GET  /v1/info                           -> attestor address, chain, contract, profile, limits
import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { signAttestation } from "../lib/attestation.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const env = process.env;
const GiB = 1024 ** 3;

const cfg = {
  listen: env.LISTEN ?? "127.0.0.1:8090",
  dataDir: path.resolve(env.DATA_DIR ?? "./ingest-data"),
  chainId: Number(env.CHAIN_ID ?? 29),
  market: env.MARKET_ADDRESS,
  keyFile: env.ATTESTOR_KEY_FILE,
  ipfs: env.IPFS_BIN ?? "ipfs",
  scanCmd: env.SCAN_CMD ?? process.execPath,
  scanArgs: env.SCAN_CMD ? [] : [path.join(here, "scan.mjs")],
  ttl: Number(env.ATTESTATION_TTL ?? 3600),
  maxSessionBytes: Number(env.MAX_SESSION_BYTES ?? 10 * GiB),
  maxFiles: Number(env.MAX_FILES ?? 1000),
  maxFetchBytes: Number(env.MAX_FETCH_BYTES ?? 10 * GiB),
  fetchTimeout: Number(env.FETCH_TIMEOUT ?? 1800),
  sessionTtl: Number(env.SESSION_TTL ?? 6 * 3600),
  retainHours: Number(env.RETAIN_HOURS ?? 48),
  renewMaxDays: Number(env.RENEW_MAX_DAYS ?? 365),
  workers: Number(env.JOBS ?? 1),
  carTokens: new Set((env.SIDECAR_TOKENS ?? "").split(",").map((s) => s.trim()).filter(Boolean)),
  corsOrigins: (env.CORS_ORIGINS ?? "*").split(",").map((s) => s.trim()),
  publicReports: Number(env.REPORT_FILES ?? 10_000),
};

// The frozen add profile. Same bytes + same flags = same CID, on any machine, forever.
// Change it only together with PROFILE_ID, because old and new CIDs will differ.
const PROFILE_ID = "gl1-unixfs-v1-256k";
const ADD_FLAGS = ["--cid-version=1", "--raw-leaves", "--chunker=size-262144", "--hash=sha2-256", "--trickle=false"];

if (!cfg.market || !ethers.isAddress(cfg.market)) throw new Error("MARKET_ADDRESS is required");
if (!cfg.keyFile) throw new Error("ATTESTOR_KEY_FILE is required (a file holding the hex private key, chmod 600)");
const wallet = new ethers.Wallet(fs.readFileSync(cfg.keyFile, "utf8").trim());

const dirs = Object.fromEntries(["quarantine", "jobs", "reports", "attested", "hashes"].map((d) => [d, path.join(cfg.dataDir, d)]));
for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });

const CID_RE = /^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{20,120})$/;
const ID_RE = /^[a-f0-9]{24}$/;
const log = (...a) => console.log(new Date().toISOString(), ...a);

// ------------------------------------------------------------------ kubo
function ipfs(args, { timeout = 0, maxBuffer = 64 << 20 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(cfg.ipfs, args, { timeout: timeout * 1000, maxBuffer, env: process.env }, (err, stdout, stderr) => {
      if (err) reject(new Error(`ipfs ${args[0]} ${args[1] ?? ""}: ${(stderr || err.message).trim().slice(0, 300)}`));
      else resolve(stdout.trim());
    });
  });
}

async function dagStat(cid) {
  const j = JSON.parse(await ipfs(["dag", "stat", "--enc=json", "--progress=false", cid]));
  // Kubo >= 0.23: { TotalSize, DagStats: [{ Size, NumBlocks }] }; older: { Size, NumBlocks }
  const s = j.DagStats?.[0] ?? j;
  return { sizeBytes: Number(j.TotalSize ?? s.Size), numBlocks: Number(s.NumBlocks) };
}

// ------------------------------------------------------------------ jobs
const jobs = new Map();
const queue = [];
let running = 0;

function newId() {
  return crypto.randomBytes(12).toString("hex");
}

async function saveJob(job) {
  jobs.set(job.id, job);
  await fsp.writeFile(path.join(dirs.jobs, job.id + ".json"), JSON.stringify(job));
}

function enqueue(job, work) {
  queue.push({ job, work });
  pump();
}

function pump() {
  while (running < cfg.workers && queue.length) {
    const { job, work } = queue.shift();
    running++;
    work(job)
      .catch(async (e) => {
        log("job", job.id, "error", e.message);
        Object.assign(job, { state: "error", error: e.message });
        await saveJob(job);
      })
      .finally(() => { running--; pump(); });
  }
}

async function setState(job, state, extra = {}) {
  Object.assign(job, { state, ...extra, updatedAt: new Date().toISOString() });
  await saveJob(job);
}

function runScanner(folder) {
  return new Promise((resolve, reject) => {
    const p = spawn(cfg.scanCmd, [...cfg.scanArgs, folder], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, SCAN_TMP: dirs.quarantine } });
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (code) => {
      if (code !== 0) return reject(new Error(`scanner exit ${code}: ${err.trim().slice(0, 300)}`));
      try { resolve(JSON.parse(out)); } catch { reject(new Error("scanner printed no JSON")); }
    });
  });
}

/** Scan -> (add) -> measure -> report -> sign.  source = { type, ... }; cid given for fetched content. */
async function inspectAndAttest(job, folder, source, cid) {
  await setState(job, "scanning");
  const scan = await runScanner(folder);
  if (scan.verdict !== "clean") {
    // Nothing about rejected content is published. The operator sees the reasons in the job file.
    await setState(job, "rejected", { error: "rejected by inspection", findings: scan.findings.map((f) => f.reason) });
    log("job", job.id, "rejected", JSON.stringify(scan.findings).slice(0, 500));
    if (cid) await ipfs(["pin", "rm", cid]).catch(() => {});
    return;
  }

  if (!cid) {
    await setState(job, "hashing");
    const entries = await fsp.readdir(folder);
    const target = entries.length === 1 && !source.folder ? path.join(folder, entries[0]) : folder;
    cid = (await ipfs(["add", "-Q", "-r", ...ADD_FLAGS, target])).split("\n").pop();
  }
  const { sizeBytes, numBlocks } = await dagStat(cid);
  const kubo = await ipfs(["version", "--number"]).catch(() => "unknown");

  const files = scan.files;
  const report = {
    schema: "gl1-ingest-report/1",
    cid,
    sizeBytes,
    numBlocks,
    profile: { id: PROFILE_ID, flags: ADD_FLAGS, kubo },
    source,
    attestor: wallet.address,
    createdAt: new Date().toISOString(),
    scan: { verdict: scan.verdict, scanners: scan.scanners, hashLists: scan.hashLists, limits: scan.limits, policy: scan.policy },
    archives: scan.archives,
    fileCount: files.length,
    filesTruncated: files.length > cfg.publicReports,
    files: files.slice(0, cfg.publicReports).map((f) => (f.symlink ? { path: f.path, symlink: f.symlink } : { path: f.path, bytes: f.bytes, sha256: f.sha256 })),
  };
  const bytes = Buffer.from(JSON.stringify(report, null, 1));
  const reportHash = "0x" + crypto.createHash("sha256").update(bytes).digest("hex");
  await fsp.writeFile(path.join(dirs.reports, reportHash.slice(2) + ".json"), bytes);
  // Every file's md5/sha1/sha256 stays here (not public), so /v1/renew can re-check new hash lists.
  await fsp.writeFile(path.join(dirs.hashes, reportHash.slice(2) + ".jsonl"), files.filter((f) => f.sha256).map((f) => JSON.stringify([f.md5, f.sha1, f.sha256])).join("\n"));
  await fsp.writeFile(path.join(dirs.attested, cidFile(cid)), JSON.stringify({ cid, reportHash, sizeBytes, numBlocks, attestedAt: Date.now() }));

  const signed = await sign(cid, sizeBytes, reportHash);
  await setState(job, "attested", { cid, sizeBytes, numBlocks, reportHash, ...signed });
  log("job", job.id, "attested", cid, sizeBytes, "bytes", numBlocks, "blocks");
}

async function sign(cid, sizeBytes, reportHash) {
  const attestation = { cid, sizeBytes, reportHash, validUntil: Math.floor(Date.now() / 1000) + cfg.ttl };
  const signature = await signAttestation(wallet, cfg.chainId, cfg.market, attestation);
  return { attestation, signature, attestor: wallet.address };
}

function cidFile(cid) {
  return cid + ".json"; // CID_RE guarantees a safe file name
}

// ------------------------------------------------------------------ sessions (user 1 and user 2)
const sessions = new Map();

function sessionDir(id) {
  return path.join(dirs.quarantine, "s-" + id);
}

async function sealSession(job) {
  const s = sessions.get(job.session);
  const folder = path.join(sessionDir(job.session), "files");
  try {
    await inspectAndAttest(job, folder, { type: "upload", files: s.files.length, folder: s.files.length > 1 }, null);
  } finally {
    sessions.delete(job.session);
    await fsp.rm(sessionDir(job.session), { recursive: true, force: true }); // bytes now live in Kubo only
  }
}

// ------------------------------------------------------------------ fetch (user 3)
async function fetchCid(job) {
  const cid = job.cid;
  await setState(job, "probing");
  // The root's own size claim is cheap to read but written by whoever built the DAG: a first filter only.
  const st = JSON.parse(await ipfs(["files", "stat", "--enc=json", "/ipfs/" + cid], { timeout: 120 }));
  if (Number(st.CumulativeSize) > cfg.maxFetchBytes) throw new Error(`claimed size ${st.CumulativeSize} exceeds ${cfg.maxFetchBytes}`);
  await setState(job, "fetching", { claimedBytes: Number(st.CumulativeSize) });
  await ipfs(["pin", "add", "--progress=false", cid], { timeout: cfg.fetchTimeout });
  const measured = await dagStat(cid); // computed from blocks we now hold and have hash-checked
  if (measured.sizeBytes > cfg.maxFetchBytes) {
    await ipfs(["pin", "rm", cid]).catch(() => {});
    throw new Error(`size ${measured.sizeBytes} exceeds ${cfg.maxFetchBytes}`);
  }
  const folder = path.join(dirs.quarantine, "f-" + job.id);
  await fsp.mkdir(folder, { recursive: true });
  try {
    await setState(job, "unpacking");
    try {
      await ipfs(["get", "-o", path.join(folder, "content"), cid], { timeout: cfg.fetchTimeout });
    } catch (e) {
      await ipfs(["pin", "rm", cid]).catch(() => {});
      throw new Error("only UnixFS files and folders can be inspected: " + e.message);
    }
    await inspectAndAttest(job, folder, { type: "fetch" }, cid);
  } finally {
    await fsp.rm(folder, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------ renew
async function renew(cid) {
  const rec = JSON.parse(await fsp.readFile(path.join(dirs.attested, cidFile(cid)), "utf8"));
  const ageDays = (Date.now() - rec.attestedAt) / 86400e3;
  if (ageDays > cfg.renewMaxDays) throw httpError(409, "report too old; upload or fetch again");
  // re-check the stored file hashes against today's hash lists
  const lists = new Set();
  if (env.HASHLIST_DIR && fs.existsSync(env.HASHLIST_DIR)) {
    for (const n of fs.readdirSync(env.HASHLIST_DIR)) {
      if (!/\.(md5|sha1|sha256)$/.test(n)) continue;
      for (const l of fs.readFileSync(path.join(env.HASHLIST_DIR, n), "utf8").split(/\r?\n/)) {
        const h = l.trim().toLowerCase().split(/[\s,;]/)[0];
        if (h) lists.add(h);
      }
    }
  }
  const hashes = (await fsp.readFile(path.join(dirs.hashes, rec.reportHash.slice(2) + ".jsonl"), "utf8")).split("\n").filter(Boolean);
  for (const line of hashes) if (JSON.parse(line).some((h) => lists.has(h))) throw httpError(451, "content now matches a hash list");
  return { cid, sizeBytes: rec.sizeBytes, numBlocks: rec.numBlocks, reportHash: rec.reportHash, ...(await sign(cid, rec.sizeBytes, rec.reportHash)) };
}

// ------------------------------------------------------------------ janitor
// The ingest node is a waiting room, not storage: after RETAIN_HOURS (longer than the
// 24 h confirmation window) attested content is unpinned here and the repo is collected.
async function janitor() {
  const now = Date.now();
  for (const [id, s] of sessions) {
    if (now - s.created > cfg.sessionTtl * 1000 && !s.sealed) {
      sessions.delete(id);
      await fsp.rm(sessionDir(id), { recursive: true, force: true });
    }
  }
  let removed = 0;
  for (const f of await fsp.readdir(dirs.attested)) {
    const rec = JSON.parse(await fsp.readFile(path.join(dirs.attested, f), "utf8"));
    if (!rec.unpinned && now - rec.attestedAt > cfg.retainHours * 3600e3) {
      await ipfs(["pin", "rm", rec.cid]).catch(() => {});
      rec.unpinned = true;
      await fsp.writeFile(path.join(dirs.attested, f), JSON.stringify(rec));
      removed++;
    }
  }
  if (removed) await ipfs(["repo", "gc", "--quiet"], { timeout: 3600 }).catch((e) => log("gc", e.message));
}

// ------------------------------------------------------------------ http
function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function send(res, status, body, headers = {}) {
  const data = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(data);
}

async function readJson(req, max = 4096) {
  let s = "";
  for await (const c of req) { s += c; if (s.length > max) throw httpError(413, "body too large"); }
  try { return JSON.parse(s || "{}"); } catch { throw httpError(400, "invalid JSON"); }
}

function cors(req, res) {
  const origin = req.headers.origin;
  const allowed = cfg.corsOrigins.includes("*") ? "*" : cfg.corsOrigins.includes(origin) ? origin : null;
  if (allowed) {
    res.setHeader("access-control-allow-origin", allowed);
    res.setHeader("access-control-allow-methods", "GET, POST, PUT, OPTIONS");
    res.setHeader("access-control-allow-headers", "content-type, authorization");
    res.setHeader("vary", "origin");
  }
}

function safeName(name) {
  const n = decodeURIComponent(name);
  if (!n || n.length > 200 || n.startsWith(".") || /[\/\\\0-\x1f]/.test(n)) throw httpError(400, "bad file name");
  return n;
}

async function route(req, res) {
  cors(req, res);
  if (req.method === "OPTIONS") return send(res, 204, "");
  const url = new URL(req.url, "http://x");
  const p = url.pathname.split("/").filter(Boolean); // ["v1", ...]
  if (p[0] !== "v1") throw httpError(404, "not found");

  if (req.method === "GET" && p[1] === "info") {
    return send(res, 200, {
      attestor: wallet.address, chainId: cfg.chainId, market: cfg.market,
      profile: { id: PROFILE_ID, flags: ADD_FLAGS }, ttl: cfg.ttl,
      limits: { maxSessionBytes: cfg.maxSessionBytes, maxFiles: cfg.maxFiles, maxFetchBytes: cfg.maxFetchBytes },
    });
  }

  if (req.method === "POST" && p[1] === "sessions" && p.length === 2) {
    const open = [...sessions.values()].filter((s) => !s.sealed).length;
    if (open >= Number(env.MAX_OPEN_SESSIONS ?? 20)) throw httpError(429, "too many open uploads, try later");
    const id = newId();
    await fsp.mkdir(path.join(sessionDir(id), "files"), { recursive: true });
    sessions.set(id, { id, created: Date.now(), bytes: 0, files: [], sealed: false });
    return send(res, 201, { id });
  }

  if (p[1] === "sessions" && p[2]) {
    if (!ID_RE.test(p[2])) throw httpError(404, "no such session");
    const s = sessions.get(p[2]);
    if (!s || s.sealed) throw httpError(404, "no such session");

    if (req.method === "PUT" && p[3] === "files" && p[4]) {
      const name = safeName(p[4]);
      if (s.files.includes(name)) throw httpError(409, "file already uploaded");
      if (s.files.length >= cfg.maxFiles) throw httpError(413, "too many files");
      const dest = path.join(sessionDir(s.id), "files", name);
      const h = crypto.createHash("sha256");
      const out = fs.createWriteStream(dest);
      let n = 0;
      try {
        for await (const chunk of req) {
          n += chunk.length;
          if (s.bytes + n > cfg.maxSessionBytes) throw httpError(413, `upload exceeds ${cfg.maxSessionBytes} bytes`);
          h.update(chunk);
          if (!out.write(chunk)) await new Promise((r) => out.once("drain", r));
        }
        await new Promise((r, j) => out.end((e) => (e ? j(e) : r())));
      } catch (e) {
        out.destroy();
        await fsp.rm(dest, { force: true });
        throw e;
      }
      s.bytes += n;
      s.files.push(name);
      return send(res, 201, { name, bytes: n, sha256: h.digest("hex") });
    }

    if (req.method === "POST" && p[3] === "seal") {
      if (!s.files.length) throw httpError(400, "no files uploaded");
      s.sealed = true;
      const job = { id: newId(), kind: "upload", session: s.id, state: "queued", createdAt: new Date().toISOString() };
      await saveJob(job);
      enqueue(job, sealSession);
      return send(res, 202, { job: job.id });
    }
  }

  if (req.method === "POST" && p[1] === "fetch") {
    const { cid } = await readJson(req);
    if (typeof cid !== "string" || !CID_RE.test(cid)) throw httpError(400, "not a CID");
    const job = { id: newId(), kind: "fetch", cid, state: "queued", createdAt: new Date().toISOString() };
    await saveJob(job);
    enqueue(job, fetchCid);
    return send(res, 202, { job: job.id });
  }

  if (req.method === "POST" && p[1] === "renew") {
    const { cid } = await readJson(req);
    if (typeof cid !== "string" || !CID_RE.test(cid)) throw httpError(400, "not a CID");
    if (!fs.existsSync(path.join(dirs.attested, cidFile(cid)))) throw httpError(404, "this attestor never attested that CID");
    return send(res, 200, await renew(cid));
  }

  if (req.method === "GET" && p[1] === "jobs" && p[2]) {
    if (!ID_RE.test(p[2])) throw httpError(404, "no such job");
    let job = jobs.get(p[2]);
    if (!job) {
      try { job = JSON.parse(await fsp.readFile(path.join(dirs.jobs, p[2] + ".json"), "utf8")); }
      catch { throw httpError(404, "no such job"); }
    }
    const { session, findings, ...pub } = job; // findings stay with the operator
    return send(res, 200, pub);
  }

  if (req.method === "GET" && p[1] === "reports" && p[2]) {
    const h = p[2].replace(/^0x/, "").replace(/\.json$/, "");
    if (!/^[a-f0-9]{64}$/.test(h)) throw httpError(404, "no such report");
    try { return send(res, 200, await fsp.readFile(path.join(dirs.reports, h + ".json"), "utf8"), { "cache-control": "public, max-age=31536000, immutable" }); }
    catch { throw httpError(404, "no such report"); }
  }

  if (req.method === "GET" && p[1] === "car" && p[2]) {
    const token = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    if (!cfg.carTokens.size || !cfg.carTokens.has(token)) throw httpError(401, "sidecar token required");
    const cid = p[2];
    if (!CID_RE.test(cid) || !fs.existsSync(path.join(dirs.attested, cidFile(cid)))) throw httpError(404, "not attested here");
    res.writeHead(200, { "content-type": "application/vnd.ipld.car" });
    const child = spawn(cfg.ipfs, ["dag", "export", "--progress=false", cid], { stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.pipe(res);
    child.on("close", (code) => { if (code !== 0) res.destroy(new Error("dag export failed")); });
    res.on("close", () => child.kill()); // client went away: stop exporting
    return;
  }

  throw httpError(404, "not found");
}

// Jobs that were running when the process stopped cannot resume (their quarantine is gone).
for (const f of fs.readdirSync(dirs.jobs)) {
  const job = JSON.parse(fs.readFileSync(path.join(dirs.jobs, f), "utf8"));
  if (!["attested", "rejected", "error"].includes(job.state)) {
    Object.assign(job, { state: "error", error: "attestor restarted; please submit again" });
    fs.writeFileSync(path.join(dirs.jobs, f), JSON.stringify(job));
  }
}

const server = http.createServer((req, res) => {
  route(req, res).catch((e) => {
    if (!e.status) log("error", req.method, req.url, e.stack);
    if (!res.headersSent) send(res, e.status ?? 500, { error: e.status ? e.message : "internal error" });
    else res.destroy();
  });
});
server.requestTimeout = 0; // large uploads
const [host, port] = cfg.listen.split(":");
server.listen(Number(port), host, () => log(`attestor ${wallet.address} listening on ${cfg.listen}, market ${cfg.market}, chain ${cfg.chainId}`));
setInterval(() => janitor().catch((e) => log("janitor", e.message)), 10 * 60e3).unref();

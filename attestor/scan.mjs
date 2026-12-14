#!/usr/bin/env node
// Inspect a quarantine folder before anything gets a CID attested.
//   node scan.mjs <folder>       -> prints one JSON object on stdout, exit 0
//   exit code != 0 only when the scanner itself failed (the job is then retried / errored)
//
// What it does, in order:
//   1. walks every file (symlinks are recorded, never followed; devices and fifos are refused)
//   2. hashes every file with md5, sha1 and sha256 and looks them up in hash lists
//      (HASHLIST_DIR/*.md5|*.sha1|*.sha256, one hex digest per line)
//   3. opens archives (tar, zip, gzip, bzip2, xz, zstd) inside limits, and scans what is inside,
//      down to MAX_DEPTH levels
//   4. refuses what it cannot read: encrypted zip entries, age and PGP messages, 7z and rar
//      (unless ALLOW_ENCRYPTED=1 / ALLOW_OPAQUE=1)
//   5. optionally runs ClamAV (CLAMAV=1) and one external hook (EXTRA_SCAN_CMD <folder>,
//      exit 0 clean, 1 reject) where a perceptual-hash service can plug in
//
// Hash matching only recognises material that is already known. It is the industry baseline
// (PhotoDNA, Microsoft & Hany Farid 2009; IWF and NCMEC hash lists), not a guarantee: the
// on-chain takedown path exists for what slips through.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";

const env = process.env;
const GiB = 1024 ** 3;
const LIMITS = {
  maxDepth: Number(env.MAX_DEPTH ?? 3),
  maxEntries: Number(env.MAX_ENTRIES ?? 100_000),
  maxExpandBytes: Number(env.MAX_EXPAND_BYTES ?? 64 * GiB),
  maxRatio: Number(env.MAX_RATIO ?? 100),
  reportFiles: Number(env.REPORT_FILES ?? 10_000),
};
const ALLOW_ENCRYPTED = env.ALLOW_ENCRYPTED === "1";
const ALLOW_OPAQUE = env.ALLOW_OPAQUE === "1";

const root = path.resolve(process.argv[2] ?? "");
if (!process.argv[2] || !fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
  console.error("usage: scan.mjs <folder>");
  process.exit(2);
}
const scratch = await fsp.mkdtemp(path.join(env.SCAN_TMP ?? path.dirname(root), ".scan-"));

const findings = []; // { path, reason }
const files = []; // { path, bytes, md5, sha1, sha256 }
const archives = []; // { path, type, entries, expandedBytes }
let entriesSeen = 0;
let expandedTotal = 0;

// ------------------------------------------------------------------ hash lists
const lists = { md5: new Map(), sha1: new Map(), sha256: new Map() };
const listInfo = [];
if (env.HASHLIST_DIR && fs.existsSync(env.HASHLIST_DIR)) {
  for (const name of fs.readdirSync(env.HASHLIST_DIR).sort()) {
    const kind = path.extname(name).slice(1);
    if (!(kind in lists)) continue;
    const buf = fs.readFileSync(path.join(env.HASHLIST_DIR, name));
    let n = 0;
    for (const line of buf.toString("utf8").split(/\r?\n/)) {
      const h = line.trim().toLowerCase().split(/[\s,;]/)[0];
      if (/^[0-9a-f]+$/.test(h)) { lists[kind].set(h, name); n++; }
    }
    // The report names each list by its own sha256, so anyone can see which version was used,
    // without the list itself (which is confidential) being published.
    listInfo.push({ name, kind, entries: n, sha256: crypto.createHash("sha256").update(buf).digest("hex") });
  }
}

// ------------------------------------------------------------------ helpers
function reject(p, reason) {
  findings.push({ path: p, reason });
}

async function hashFile(file) {
  const h = { md5: crypto.createHash("md5"), sha1: crypto.createHash("sha1"), sha256: crypto.createHash("sha256") };
  let bytes = 0;
  const head = Buffer.alloc(512);
  let headLen = 0;
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 1 << 20 })) {
    if (headLen < 512) { const n = Math.min(512 - headLen, chunk.length); chunk.copy(head, headLen, 0, n); headLen += n; }
    h.md5.update(chunk); h.sha1.update(chunk); h.sha256.update(chunk);
    bytes += chunk.length;
  }
  return { bytes, md5: h.md5.digest("hex"), sha1: h.sha1.digest("hex"), sha256: h.sha256.digest("hex"), head: head.subarray(0, headLen) };
}

function sniff(head) {
  const s = (o, sig) => head.length >= o + sig.length && sig.every((b, i) => head[o + i] === b);
  const txt = head.toString("latin1");
  if (s(0, [0x1f, 0x8b])) return "gzip";
  if (s(0, [0x42, 0x5a, 0x68])) return "bzip2";
  if (s(0, [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00])) return "xz";
  if (s(0, [0x28, 0xb5, 0x2f, 0xfd])) return "zstd";
  if (s(0, [0x50, 0x4b, 0x03, 0x04]) || s(0, [0x50, 0x4b, 0x05, 0x06])) return "zip";
  if (s(257, [0x75, 0x73, 0x74, 0x61, 0x72])) return "tar"; // "ustar"
  if (s(0, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) return "7z";
  if (s(0, [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07])) return "rar";
  if (txt.startsWith("age-encryption.org/v1")) return "age";
  if (txt.startsWith("-----BEGIN PGP MESSAGE-----")) return "pgp";
  return null;
}

/** Stream-decompress `file` into `out`, stopping as soon as the output passes `cap` bytes. */
function decompress(type, file, out, cap) {
  const cmd = { gzip: ["gzip", ["-dc", file]], bzip2: ["bzip2", ["-dc", file]], xz: ["xz", ["-dc", file]], zstd: ["zstd", ["-dcq", file]] }[type];
  return new Promise((resolve) => {
    const p = spawn(cmd[0], cmd[1], { stdio: ["ignore", "pipe", "pipe"] });
    const w = fs.createWriteStream(out);
    let n = 0, over = false, err = "";
    p.on("error", (e) => resolve({ ok: false, error: `${cmd[0]} not available: ${e.code}` }));
    p.stderr.on("data", (d) => (err += d));
    p.stdout.on("data", (chunk) => {
      n += chunk.length;
      if (n > cap) { over = true; p.kill("SIGKILL"); return; }
      if (!w.write(chunk)) { p.stdout.pause(); w.once("drain", () => p.stdout.resume()); }
    });
    p.on("close", (code) => w.end(() => resolve(over ? { ok: false, bomb: true, bytes: n } : code === 0 ? { ok: true, bytes: n } : { ok: false, error: err.trim().slice(0, 200) || `exit ${code}` })));
  });
}

/** Read tar headers only (data is skipped), so sizes are known before anything is extracted. */
async function listTar(file) {
  const fd = await fsp.open(file, "r");
  const entries = [];
  try {
    const st = await fd.stat();
    let off = 0, longName = null, paxSize = null, paxPath = null;
    const hdr = Buffer.alloc(512);
    while (off + 512 <= st.size) {
      await fd.read(hdr, 0, 512, off);
      if (hdr.every((b) => b === 0)) break;
      const field = (o, l) => hdr.subarray(o, o + l).toString("utf8").replace(/\0.*$/s, "");
      let size;
      if (hdr[124] & 0x80) { size = 0; for (let i = 125; i < 136; i++) size = size * 256 + hdr[i]; } // GNU base-256
      else size = parseInt(field(124, 12).trim() || "0", 8);
      const type = String.fromCharCode(hdr[156] || 0x30);
      const data = off + 512;
      const next = data + Math.ceil(size / 512) * 512;
      if (type === "L" || type === "x") {
        const b = Buffer.alloc(size);
        await fd.read(b, 0, size, data);
        if (type === "L") longName = b.toString("utf8").replace(/\0.*$/s, "");
        else for (const rec of b.toString("utf8").split("\n")) {
          const m = rec.match(/^\d+ (\w+)=(.*)$/s);
          if (m?.[1] === "size") paxSize = Number(m[2]);
          if (m?.[1] === "path") paxPath = m[2];
        }
      } else if (type !== "g" && type !== "K") {
        const prefix = field(345, 155);
        const name = paxPath ?? longName ?? (prefix ? prefix + "/" : "") + field(0, 100);
        const real = paxSize ?? size;
        entries.push({ name, type, size: real });
        longName = paxSize = paxPath = null;
        off = data + Math.ceil(real / 512) * 512;
        continue;
      }
      off = next;
    }
  } finally { await fd.close(); }
  return entries;
}

function listZip(file) {
  const r = spawnSync("zipinfo", [file], { encoding: "utf8", maxBuffer: 256 << 20 });
  if (r.error) return { error: "zipinfo not available" };
  const entries = [];
  for (const line of r.stdout.split("\n")) {
    const m = line.match(/^(\S{10})\s+\S+\s+\S+\s+(\d+)\s+([tTbB])\S\s+\S+\s+\S+\s+\S+\s+(.*)$/);
    if (m) entries.push({ name: m[4], mode: m[1], size: Number(m[2]), encrypted: m[3] === "T" || m[3] === "B" });
  }
  return { entries };
}

// regular file, regular file (old), contiguous file, directory, hard link, symlink
const TAR_TYPES_OK = new Set(["0", "\0", "7", "5", "1", "2"]);

function unsafeName(n) {
  return n.startsWith("/") || n.split("/").includes("..");
}

// ------------------------------------------------------------------ the walk
async function inspectFile(abs, rel, depth, containerBytes) {
  const h = await hashFile(abs);
  files.push({ path: rel, bytes: h.bytes, md5: h.md5, sha1: h.sha1, sha256: h.sha256 });
  for (const kind of ["md5", "sha1", "sha256"]) {
    const list = lists[kind].get(h[kind]);
    if (list) reject(rel, `hash-list match (${kind}, ${list})`);
  }
  const type = sniff(h.head);
  if (!type) return;
  if (type === "age" || type === "pgp") {
    if (!ALLOW_ENCRYPTED) reject(rel, `encrypted (${type}): contents cannot be inspected`);
    return;
  }
  if (type === "7z" || type === "rar") {
    if (!ALLOW_OPAQUE) reject(rel, `${type} archives are not inspected here; repack as tar or zip`);
    return;
  }
  if (depth >= LIMITS.maxDepth) { reject(rel, `archives nested deeper than ${LIMITS.maxDepth} levels`); return; }

  const work = await fsp.mkdtemp(path.join(scratch, "a-"));
  try {
    if (["gzip", "bzip2", "xz", "zstd"].includes(type)) {
      const cap = Math.min(LIMITS.maxExpandBytes - expandedTotal, Math.max(h.bytes, 1) * LIMITS.maxRatio);
      const out = path.join(work, path.basename(rel).replace(/\.(gz|tgz|bz2|xz|zst)$/i, "") || "data");
      const r = await decompress(type, abs, out, cap);
      if (r.bomb) { reject(rel, `${type} expands beyond ${cap} bytes (ratio ${LIMITS.maxRatio}x / total cap)`); return; }
      if (!r.ok) { reject(rel, `${type} could not be decompressed: ${r.error}`); return; }
      expandedTotal += r.bytes;
      archives.push({ path: rel, type, expandedBytes: r.bytes });
      await inspectFile(out, `${rel}!`, depth + 1, h.bytes);
      return;
    }
    if (type === "tar") {
      const entries = await listTar(abs);
      const total = entries.reduce((a, e) => a + e.size, 0);
      entriesSeen += entries.length;
      archives.push({ path: rel, type, entries: entries.length, expandedBytes: total });
      const bad = entries.find((e) => !TAR_TYPES_OK.has(e.type));
      if (bad) { reject(`${rel}/${bad.name}`, `tar entry of type '${bad.type}' (device, fifo or unknown) refused`); return; }
      const unsafe = entries.find((e) => unsafeName(e.name));
      if (unsafe) { reject(`${rel}/${unsafe.name}`, "absolute path or '..' in archive"); return; }
      if (entriesSeen > LIMITS.maxEntries) { reject(rel, `more than ${LIMITS.maxEntries} archive entries`); return; }
      if (expandedTotal + total > LIMITS.maxExpandBytes) { reject(rel, "archive contents exceed the total expansion cap"); return; }
      // A plain tar is not compressed, so only a tar inside a compressor can be a bomb; that was capped above.
      expandedTotal += total;
      const r = spawnSync("tar", ["-xf", abs, "-C", work, "--no-same-owner", "--no-same-permissions"], { encoding: "utf8" });
      if (r.status !== 0) { reject(rel, `tar extraction failed: ${(r.stderr || "").trim().slice(0, 200)}`); return; }
      await walk(work, `${rel}/`, depth + 1);
      return;
    }
    if (type === "zip") {
      const z = listZip(abs);
      if (z.error) { reject(rel, z.error); return; }
      entriesSeen += z.entries.length;
      const total = z.entries.reduce((a, e) => a + e.size, 0);
      archives.push({ path: rel, type, entries: z.entries.length, expandedBytes: total });
      const enc = z.entries.find((e) => e.encrypted);
      if (enc && !ALLOW_ENCRYPTED) { reject(`${rel}/${enc.name}`, "encrypted zip entry: contents cannot be inspected"); return; }
      const unsafe = z.entries.find((e) => unsafeName(e.name));
      if (unsafe) { reject(`${rel}/${unsafe.name}`, "absolute path or '..' in archive"); return; }
      if (entriesSeen > LIMITS.maxEntries) { reject(rel, `more than ${LIMITS.maxEntries} archive entries`); return; }
      if (total > Math.max(h.bytes, 1) * LIMITS.maxRatio || expandedTotal + total > LIMITS.maxExpandBytes) {
        reject(rel, `zip expands to ${total} bytes (ratio ${LIMITS.maxRatio}x / total cap)`); return;
      }
      expandedTotal += total;
      const r = spawnSync("unzip", ["-qq", "-o", abs, "-d", work], { encoding: "utf8" });
      if (r.status !== 0 && r.status !== 1) { reject(rel, `unzip failed: ${(r.stderr || "").trim().slice(0, 200)}`); return; }
      await walk(work, `${rel}/`, depth + 1);
    }
  } finally {
    await fsp.rm(work, { recursive: true, force: true });
  }
}

async function walk(dir, prefix, depth) {
  const items = await fsp.readdir(dir, { withFileTypes: true });
  items.sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const it of items) {
    const abs = path.join(dir, it.name);
    const rel = prefix + it.name;
    const st = await fsp.lstat(abs);
    if (st.isSymbolicLink()) { files.push({ path: rel, symlink: await fsp.readlink(abs) }); continue; }
    if (st.isDirectory()) { await walk(abs, rel + "/", depth); continue; }
    if (!st.isFile()) { reject(rel, "not a regular file (device, socket or fifo)"); continue; }
    await inspectFile(abs, rel, depth);
  }
}

// ------------------------------------------------------------------ run
const scanners = ["builtin-hashlists+archives"];
try {
  await walk(root, "", 0);

  if (env.CLAMAV === "1") {
    scanners.push("clamav");
    const r = spawnSync("clamscan", ["-r", "--no-summary", "--infected", root], { encoding: "utf8", maxBuffer: 64 << 20 });
    if (r.status === 1) for (const line of r.stdout.trim().split("\n")) reject(line.split(":")[0].replace(root + "/", ""), `clamav: ${line.split(":").slice(1).join(":").trim()}`);
    else if (r.status !== 0) throw new Error(`clamscan failed: ${r.stderr || r.error}`);
  }
  if (env.EXTRA_SCAN_CMD) {
    scanners.push(path.basename(env.EXTRA_SCAN_CMD));
    const r = spawnSync(env.EXTRA_SCAN_CMD, [root], { encoding: "utf8", maxBuffer: 64 << 20 });
    if (r.status === 1) reject("*", `${path.basename(env.EXTRA_SCAN_CMD)}: ${(r.stdout || "").trim().slice(0, 300)}`);
    else if (r.status !== 0) throw new Error(`${env.EXTRA_SCAN_CMD} failed: ${r.stderr || r.error}`);
  }

  const out = {
    verdict: findings.length ? "reject" : "clean",
    findings,
    scanners,
    hashLists: listInfo,
    limits: LIMITS,
    policy: { allowEncrypted: ALLOW_ENCRYPTED, allowOpaque: ALLOW_OPAQUE },
    archives,
    fileCount: files.length,
    files,
  };
  process.stdout.write(JSON.stringify(out));
} finally {
  await fsp.rm(scratch, { recursive: true, force: true });
}

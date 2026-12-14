// Deterministic stand-in for a CID: same bytes -> same id, any change -> a different id.
// (A real CID is the root of a Merkle DAG; this is a flat hash with the same property for tests.)
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const B32 = "abcdefghijklmnopqrstuvwxyz234567";
function base32(buf) {
  let bits = 0, value = 0, out = "";
  for (const b of buf) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

function treeHash(p) {
  const st = fs.lstatSync(p);
  if (st.isFile()) return crypto.createHash("sha256").update(fs.readFileSync(p)).digest();
  const h = crypto.createHash("sha256").update("dir");
  for (const n of fs.readdirSync(p).sort()) h.update(n).update(treeHash(path.join(p, n)));
  return h.digest();
}

export function fakeCid(p) {
  return "bafy" + base32(treeHash(p));
}

export function treeStats(p) {
  const st = fs.lstatSync(p);
  if (st.isFile()) return { bytes: st.size, blocks: Math.max(1, Math.ceil(st.size / 262144)) + (st.size > 262144 ? 1 : 0) };
  let bytes = 100, blocks = 1;
  for (const n of fs.readdirSync(p)) { const s = treeStats(path.join(p, n)); bytes += s.bytes + 40; blocks += s.blocks; }
  return { bytes, blocks };
}

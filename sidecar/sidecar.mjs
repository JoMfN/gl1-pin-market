#!/usr/bin/env node
// GL1 cluster sidecar: runs next to the cluster's writer (cipfs1 in Method A).
//
// It reads PinMarket events for ONE cluster id and turns them into cluster operations:
//   PinRequested  -> pull the CAR from the attestor, `ipfs-cluster-ctl add --format car`
//                    with the paid replicas and expiry, then confirm() on-chain
//                    (or reject() with a reason, which refunds the user in full)
//   PinCancelled / PinRefunded / PinRejected / PinTakenDown -> unpin (unless another deal still pays)
//   every CLAIM_EVERY_HOURS -> claim() the rent earned so far (paid to the cold payout address)
//
// The chain is the source of truth: delete the state file and the sidecar rebuilds it
// from START_BLOCK. GenesisL1 runs CometBFT, so a block is final once it exists
// (Kwon 2014; Buchman, Kwon & Milosevic 2018): no confirmations to wait for.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";

const here = path.dirname(fileURLToPath(import.meta.url));
const env = process.env;
const req = (k) => env[k] ?? (() => { throw new Error(`${k} is required`); })();

const cfg = {
  rpc: env.RPC_URL ?? "https://rpc.genesisl1.org",
  market: req("MARKET_ADDRESS"),
  clusterId: BigInt(req("CLUSTER_ID")),
  keyFile: req("OPERATOR_KEY_FILE"),
  startBlock: Number(env.START_BLOCK ?? 0),
  attestors: Object.fromEntries((env.ATTESTORS ?? "").split(",").filter(Boolean).map((kv) => {
    const i = kv.indexOf("=");
    return [kv.slice(0, i).trim().toLowerCase(), kv.slice(i + 1).trim().replace(/\/$/, "")];
  })),
  carToken: env.CAR_TOKEN ?? "",
  ctl: env.CLUSTER_CTL ?? "ipfs-cluster-ctl",
  ctlArgs: (env.CLUSTER_CTL_ARGS ?? "").split(" ").filter(Boolean),
  stateFile: path.resolve(env.STATE_FILE ?? "./sidecar-state.json"),
  workDir: path.resolve(env.WORK_DIR ?? "./sidecar-work"),
  poll: Number(env.POLL_SECONDS ?? 15),
  chunk: Number(env.LOG_CHUNK ?? 2000),
  maxPinBytes: Number(env.MAX_PIN_BYTES ?? 50 * 1024 ** 3),
  graceHours: Number(env.GRACE_HOURS ?? 48),
  waitTimeout: Number(env.WAIT_TIMEOUT ?? 3600),
  claimEveryHours: Number(env.CLAIM_EVERY_HOURS ?? 24),
  maxTries: Number(env.MAX_TRIES ?? 20),
};

const abi = JSON.parse(fs.readFileSync(path.join(here, "../build/PinMarket.json"), "utf8")).abi;
const provider = new ethers.JsonRpcProvider(cfg.rpc, undefined, { cacheTimeout: -1 });
const wallet = new ethers.Wallet(fs.readFileSync(cfg.keyFile, "utf8").trim(), provider);
const market = new ethers.Contract(cfg.market, abi, wallet);
const STATUS = ["None", "Requested", "Active", "Rejected", "Refunded", "Cancelled", "TakenDown", "Completed"];
const CONFIRM_WINDOW = 86400;
const log = (...a) => console.log(new Date().toISOString(), ...a);
fs.mkdirSync(cfg.workDir, { recursive: true });

// ------------------------------------------------------------------ state
let state = { cursor: cfg.startBlock - 1, deals: {}, lastClaim: 0 };
if (fs.existsSync(cfg.stateFile)) state = JSON.parse(fs.readFileSync(cfg.stateFile, "utf8"));
async function save() {
  const tmp = cfg.stateFile + ".tmp";
  await fsp.writeFile(tmp, JSON.stringify(state, null, 1));
  await fsp.rename(tmp, cfg.stateFile); // atomic: a crash never leaves half a file
}

/** Send a transaction with 30 % headroom over the estimate (state can move between estimate and block). */
async function tx(method, ...args) {
  const gas = await market[method].estimateGas(...args);
  return (await market[method](...args, { gasLimit: (gas * 13n) / 10n })).wait();
}

// ------------------------------------------------------------------ cluster
class Permanent extends Error {} // reject the deal right away instead of retrying

function ctl(args, timeout = 0) {
  return new Promise((resolve, reject) => {
    execFile(cfg.ctl, [...cfg.ctlArgs, ...args], { timeout: timeout * 1000, maxBuffer: 16 << 20 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`ipfs-cluster-ctl ${args.slice(0, 2).join(" ")}: ${(stderr || err.message).trim().split("\n").pop()}`));
      else resolve(stdout.trim());
    });
  });
}

async function inCluster(cid) {
  try { await ctl(["pin", "ls", cid]); return true; } catch { return false; }
}

/** What the cluster should hold for this CID, given every deal that still pays for it. */
function wanted(cid) {
  const now = Math.floor(Date.now() / 1000);
  const live = Object.entries(state.deals).filter(([, d]) => d.cid === cid && (d.status === "Active" || d.status === "Requested"));
  if (!live.length) return null;
  const replicas = Math.max(...live.map(([, d]) => d.replicas));
  const until = Math.max(...live.map(([, d]) => (d.status === "Active" ? d.end : now + d.durationDays * 86400)));
  const hours = Math.ceil((until - now) / 3600) + cfg.graceHours;
  return { replicas, hours, ids: live.map(([id]) => id) };
}

function pinFlags(cid, w) {
  return ["--name", `gl1-${cid.slice(-12)}`, "--rmin", String(w.replicas), "--rmax", String(w.replicas),
    "--expire-in", `${w.hours}h`, "--metadata", `gl1deals=${w.ids.join(".")}`, "--metadata", `gl1market=${cfg.market}`];
}

/** Bring the cluster in line with the deals: update the pin, or remove it when nobody pays any more. */
async function reconcile(cid) {
  const w = wanted(cid);
  if (!w) {
    if (await inCluster(cid)) { await ctl(["pin", "rm", cid]); log("unpinned", cid); }
    return;
  }
  if (await inCluster(cid)) await ctl(["pin", "add", ...pinFlags(cid, w), cid]);
  else if (w.ids.some((id) => state.deals[id].status === "Active")) log("WARNING paid CID missing from cluster:", cid, "deals", w.ids.join(","));
}

async function downloadCar(dealId, d) {
  const base = cfg.attestors[d.attestor.toLowerCase()];
  if (!base) throw new Permanent(`attestor ${d.attestor} is not trusted by this cluster`);
  const file = path.join(cfg.workDir, `deal-${dealId}.car`);
  const res = await fetch(`${base}/car/${d.cid}`, { headers: { authorization: `Bearer ${cfg.carToken}` } });
  if (res.status === 404) throw new Permanent("attestor no longer holds this CID");
  if (!res.ok) throw new Error(`attestor answered ${res.status}`);
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(file));
  return file;
}

// ------------------------------------------------------------------ deal handling
async function handleRequested(id) {
  const d = state.deals[id];
  const onchain = await market.getDeal(id);
  const status = STATUS[Number(onchain.status)];
  if (status !== "Requested") { d.status = status; return; }
  const now = (await provider.getBlock("latest")).timestamp; // the contract's clock, not ours
  if (now > d.requestedAt + CONFIRM_WINDOW - 300) { d.status = "Lapsed"; log("deal", id, "window closed; the requester can refund"); return; }

  try {
    if (d.sizeBytes > cfg.maxPinBytes) throw new Permanent(`larger than this cluster accepts (${cfg.maxPinBytes} bytes)`);
    const w = wanted(d.cid);
    if (await inCluster(d.cid)) {
      await ctl(["pin", "add", ...pinFlags(d.cid, w), d.cid]); // already here: only raise replicas / expiry
      log("deal", id, "CID already in cluster, pin updated");
    } else {
      const car = await downloadCar(id, d);
      try {
        const out = await ctl(["add", "--format", "car", ...pinFlags(d.cid, w), "--wait", "--wait-timeout", `${cfg.waitTimeout}s`, "-Q", car], cfg.waitTimeout + 60);
        const root = out.split("\n").pop().trim();
        if (root !== d.cid) {
          await ctl(["pin", "rm", root]).catch(() => {});
          throw new Permanent(`CAR root ${root} does not match the paid CID`);
        }
      } finally {
        await fsp.rm(car, { force: true });
      }
      log("deal", id, "pinned", d.cid, `x${d.replicas}`);
    }
    const rc = await tx("confirm", id);
    d.status = "Active";
    log("deal", id, "confirmed in block", rc.blockNumber);
  } catch (e) {
    d.tries = (d.tries ?? 0) + 1;
    d.lastError = e.message;
    if (e instanceof Permanent || d.tries >= cfg.maxTries) {
      log("deal", id, "rejecting:", e.message);
      await tx("reject", id, e.message.slice(0, 200));
      d.status = "Rejected";
      dirty.add(d.cid);
    } else {
      d.retryAt = Date.now() + Math.min(d.tries * cfg.poll * 1000 * 2, 30 * 60e3);
      log("deal", id, `try ${d.tries} failed:`, e.message);
    }
  }
}

// CIDs whose deals changed. They are reconciled after the scan reaches the chain head,
// so a replay from START_BLOCK never unpins a CID that a later deal still pays for.
const dirty = new Set();

async function applyLog(ev, blockTs) {
  const id = ev.args.dealId.toString();
  const d = state.deals[id];
  switch (ev.name) {
    case "PinRequested": {
      if (d) return; // replay
      const deal = await market.getDeal(id);
      state.deals[id] = {
        cid: ev.args.cid, sizeBytes: Number(ev.args.sizeBytes), replicas: Number(ev.args.replicas),
        durationDays: Number(ev.args.durationDays), requestedAt: Number(deal.requestedAt),
        attestor: deal.attestor, status: "Requested",
      };
      log("deal", id, "requested", ev.args.cid, `${ev.args.sizeBytes} bytes x${ev.args.replicas} for ${ev.args.durationDays} d`);
      return;
    }
    case "PinConfirmed":
      if (d) Object.assign(d, { status: "Active", end: Number(ev.args.end) });
      return;
    case "PinCompleted":
      if (d) d.status = "Completed"; // the pin's own expiry (end + grace) removes it
      return;
    case "PinTakenDown":
      if (!d) return;
      d.status = "TakenDown";
      log("deal", id, "taken down:", ev.args.reason);
      // The content is the problem, not the deal: take down every other deal for the same CID too.
      for (const [other, o] of Object.entries(state.deals)) {
        if (other === id || o.cid !== d.cid) continue;
        const live = STATUS[Number((await market.getDeal(other)).status)];
        if (live === "Active" || live === "Requested") await tx("takedown", other, `same CID taken down in deal ${id}`);
        o.status = live === "Active" || live === "Requested" ? "TakenDown" : live;
      }
      dirty.add(d.cid);
      return;
    case "PinCancelled":
    case "PinRefunded":
    case "PinRejected":
      if (!d) return;
      d.status = { PinCancelled: "Cancelled", PinRefunded: "Refunded", PinRejected: "Rejected" }[ev.name];
      if (ev.name === "PinCancelled") d.end = blockTs;
      dirty.add(d.cid);
  }
}

async function scan() {
  const head = await provider.getBlockNumber();
  const topic = ethers.zeroPadValue(ethers.toBeHex(cfg.clusterId), 32);
  while (state.cursor < head) {
    const from = state.cursor + 1;
    const to = Math.min(head, from + cfg.chunk - 1);
    const logs = await provider.getLogs({ address: cfg.market, fromBlock: from, toBlock: to, topics: [null, null, topic] });
    for (const l of logs) {
      const ev = market.interface.parseLog(l);
      if (!ev) continue;
      const ts = (await provider.getBlock(l.blockNumber)).timestamp;
      await applyLog(ev, ts);
    }
    state.cursor = to;
    await save();
  }
  for (const cid of [...dirty]) {
    await reconcile(cid);
    dirty.delete(cid);
  }
}

async function work() {
  for (const [id, d] of Object.entries(state.deals)) {
    if (d.status !== "Requested" || (d.retryAt && Date.now() < d.retryAt)) continue;
    await handleRequested(id);
    await save();
  }
}

async function claimDue() {
  if (Date.now() - state.lastClaim < cfg.claimEveryHours * 3600e3) return;
  const ids = Object.entries(state.deals).filter(([, d]) => d.status === "Active").map(([id]) => id);
  for (let i = 0; i < ids.length; i += 50) {
    const rc = await tx("claim", ids.slice(i, i + 50));
    const ev = rc.logs.map((l) => market.interface.parseLog(l)).find((e) => e?.name === "Claimed");
    if (ev) log("claimed", ethers.formatEther(ev.args.amount), "L1 for payout", ev.args.payout);
  }
  state.lastClaim = Date.now();
  await save();
}

// ------------------------------------------------------------------ main loop
const c = await market.getCluster(cfg.clusterId);
if (c.operator.toLowerCase() !== wallet.address.toLowerCase()) {
  throw new Error(`OPERATOR_KEY_FILE holds ${wallet.address}, but cluster ${cfg.clusterId} is operated by ${c.operator}`);
}
log(`sidecar for cluster ${cfg.clusterId} "${c.name}" as ${wallet.address}; payout ${c.payout}; from block ${state.cursor + 1}`);
let stopping = false;
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { stopping = true; log("stopping after this round"); });
while (!stopping) {
  try {
    await scan();
    await work();
    await claimDue();
  } catch (e) {
    log("round failed:", e.message); // RPC hiccup, node restart, ...: try again next round
  }
  for (let i = 0; i < cfg.poll * 10 && !stopping; i++) await new Promise((r) => setTimeout(r, 100));
}
await save();

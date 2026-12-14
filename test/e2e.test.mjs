// End to end on one machine: local chain + attestor + sidecar, with fake `ipfs` and
// `ipfs-cluster-ctl` standing in for Kubo and IPFS Cluster.   node --test test/e2e.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { startChain, deploy, increaseTime } from "../lib/chain.mjs";
import { signAttestation } from "../lib/attestation.mjs";
import { fakeCid } from "./fakes/fakecid.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const W = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "gl1e2e-"));
const L1 = ethers.parseEther;
const ATT = "http://127.0.0.1:28090/v1";
const procs = [];
let chain, provider, market, gov, alice, op, cold, attestorKey, chainId, sidecarEnv;

function startProc(name, script, envExtra) {
  const out = fs.openSync(path.join(W, name + ".log"), "a");
  const p = spawn(process.execPath, [script], { cwd: W, env: { ...process.env, ...envExtra }, stdio: ["ignore", out, out] });
  procs.push(p);
  return p;
}

async function until(what, fn, ms = 30000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() - t0 > ms) {
      const logs = ["attestor", "sidecar"].map((n) => `--- ${n}\n` + (fs.existsSync(path.join(W, n + ".log")) ? fs.readFileSync(path.join(W, n + ".log"), "utf8").slice(-2000) : "")).join("\n");
      throw new Error(`timed out waiting for ${what}\n${logs}`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}

const json = (r) => r.json();
const clusterPins = () => {
  const f = path.join(W, "cluster/pins.json");
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : {};
};
const status = async (id) => ["None", "Requested", "Active", "Rejected", "Refunded", "Cancelled", "TakenDown", "Completed"][Number((await market.getDeal(id)).status)];

async function attestedJob(jobId) {
  return until(`job ${jobId}`, async () => {
    const j = await fetch(`${ATT}/jobs/${jobId}`).then(json);
    if (j.state === "error" || j.state === "rejected") throw Object.assign(new Error(j.error), { final: j });
    return j.state === "attested" ? j : null;
  });
}

async function uploadFiles(files) {
  const { id } = await fetch(`${ATT}/sessions`, { method: "POST" }).then(json);
  for (const [name, bytes] of files) await fetch(`${ATT}/sessions/${id}/files/${encodeURIComponent(name)}`, { method: "PUT", body: bytes });
  const { job } = await fetch(`${ATT}/sessions/${id}/seal`, { method: "POST" }).then(json);
  return attestedJob(job);
}

async function requestPin(signer, a, replicas, days) {
  const price = await market.quote(0, a.attestation.sizeBytes, replicas, days);
  const r = { clusterId: 0, ...a.attestation, replicas, durationDays: days };
  const rc = await (await market.connect(signer).requestPin(r, a.signature, { value: price })).wait();
  return rc.logs.map((l) => market.interface.parseLog(l)).find((e) => e?.name === "PinRequested").args.dealId;
}

before(async () => {
  chain = await startChain(28545);
  provider = chain.provider;
  chainId = 29;
  [gov, alice] = await Promise.all([0, 2].map((i) => provider.getSigner(i)));
  op = ethers.Wallet.createRandom().connect(provider);
  cold = ethers.Wallet.createRandom();
  await provider.send("hardhat_setBalance", [op.address, "0x56BC75E2D63100000"]); // 100 L1 for gas
  attestorKey = ethers.Wallet.createRandom();
  market = await deploy(gov);
  await (await market.setAttestor(attestorKey.address, true)).wait();
  await (await market.connect(op).registerCluster("fchp", "https://fchp.cloud", cold.address, L1("0.01"), L1("2"), 4)).wait();

  for (const d of ["ipfs", "net", "cluster", "ingest"]) fs.mkdirSync(path.join(W, d), { recursive: true });
  fs.writeFileSync(path.join(W, "attestor.key"), attestorKey.privateKey, { mode: 0o600 });
  fs.writeFileSync(path.join(W, "operator.key"), op.privateKey, { mode: 0o600 });
  const fakes = { FAKE_IPFS_DIR: path.join(W, "ipfs"), FAKE_NET_DIR: path.join(W, "net"), FAKE_CLUSTER_DIR: path.join(W, "cluster") };
  startProc("attestor", path.join(root, "attestor/attestor.mjs"), {
    ...fakes, IPFS_BIN: path.join(root, "test/fakes/ipfs"), DATA_DIR: path.join(W, "ingest"), ATTESTOR_KEY_FILE: path.join(W, "attestor.key"),
    MARKET_ADDRESS: await market.getAddress(), CHAIN_ID: "29", SIDECAR_TOKENS: "car-secret", LISTEN: "127.0.0.1:28090",
  });
  sidecarEnv = {
    ...fakes, RPC_URL: chain.url, MARKET_ADDRESS: await market.getAddress(), CLUSTER_ID: "0", OPERATOR_KEY_FILE: path.join(W, "operator.key"),
    START_BLOCK: "0", ATTESTORS: `${attestorKey.address}=${ATT}`, CAR_TOKEN: "car-secret", CLUSTER_CTL: path.join(root, "test/fakes/ipfs-cluster-ctl"),
    STATE_FILE: path.join(W, "sidecar-state.json"), WORK_DIR: path.join(W, "sidecar-work"), POLL_SECONDS: "0.3", CLAIM_EVERY_HOURS: "0", GRACE_HOURS: "48",
  };
  startProc("sidecar", path.join(root, "sidecar/sidecar.mjs"), sidecarEnv);
  await until("attestor up", () => fetch(`${ATT}/info`).then((r) => r.ok));
});

after(() => {
  for (const p of procs) p.kill();
  chain?.proc.kill();
});

let butterflies, butterflyDeal;

test("user 2: 100 butterfly images -> one folder CID -> paid -> pinned x3 -> confirmed", async () => {
  const files = Array.from({ length: 100 }, (_, i) => [`butterfly_${String(i).padStart(3, "0")}.jpg`, ethers.randomBytes(3000 + i)]);
  butterflies = await uploadFiles(files);
  assert.equal(butterflies.attestor, attestorKey.address);
  const report = await fetch(`${ATT}/reports/${butterflies.reportHash}`).then(json);
  assert.equal(report.fileCount, 100);
  assert.equal(report.cid, butterflies.cid);

  butterflyDeal = await requestPin(alice, butterflies, 3, 30);
  await until("deal active", async () => (await status(butterflyDeal)) === "Active");
  const pin = clusterPins()[butterflies.cid];
  assert.equal(pin.rmin, 3);
  assert.equal(pin.rmax, 3);
  assert.equal(pin.metadata.gl1deals, String(butterflyDeal));
  assert.match(pin.expireIn, /^\d+h$/);
  assert.ok(Math.abs(parseInt(pin.expireIn) - (30 * 24 + 48)) <= 1, pin.expireIn);
});

test("user 1: one tarball -> its own file CID", async () => {
  const tar = ethers.randomBytes(200_000);
  const a = await uploadFiles([["dataset.tar.gz", tar]]);
  const id = await requestPin(alice, a, 1, 7);
  await until("deal active", async () => (await status(id)) === "Active");
  assert.equal(clusterPins()[a.cid].rmax, 1);
});

test("user 3: a public CID is fetched, inspected, attested and pinned", async () => {
  const src = path.join(W, "pub-src");
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, "sheet1.tif"), ethers.randomBytes(5000));
  const cid = fakeCid(src);
  fs.cpSync(src, path.join(W, "net", cid, "data"), { recursive: true });
  const { job } = await fetch(`${ATT}/fetch`, { method: "POST", body: JSON.stringify({ cid }) }).then(json);
  const a = await attestedJob(job);
  assert.equal(a.cid, cid);
  const report = await fetch(`${ATT}/reports/${a.reportHash}`).then(json);
  assert.equal(report.source.type, "fetch");
  const id = await requestPin(alice, a, 2, 30);
  await until("deal active", async () => (await status(id)) === "Active");
  assert.equal(clusterPins()[cid].rmax, 2);
});

test("a CAR whose blocks do not hash to the paid CID is refused and refunded", async () => {
  // Real Kubo would never accept such blocks; the fake network can lie, and the CAR root check catches it.
  const cid = "bafypublicherbariumsheetsthatlie";
  fs.mkdirSync(path.join(W, "net", cid, "data"), { recursive: true });
  fs.writeFileSync(path.join(W, "net", cid, "data", "sheet2.tif"), ethers.randomBytes(5000));
  const { job } = await fetch(`${ATT}/fetch`, { method: "POST", body: JSON.stringify({ cid }) }).then(json);
  const a = await attestedJob(job);
  const id = await requestPin(alice, a, 2, 30);
  await until("deal rejected", async () => (await status(id)) === "Rejected");
  assert.equal(clusterPins()[cid], undefined);
});

test("a second deal for the same CID raises the pin without a new transfer; cancels unpin only when nobody pays", async () => {
  const renewed = await fetch(`${ATT}/renew`, { method: "POST", body: JSON.stringify({ cid: butterflies.cid }) }).then(json);
  const carsBefore = fs.readFileSync(path.join(W, "cluster/calls.log"), "utf8").split("\n").filter((l) => l.startsWith("add")).length;
  const second = await requestPin(alice, renewed, 4, 60);
  await until("second active", async () => (await status(second)) === "Active");
  const carsAfter = fs.readFileSync(path.join(W, "cluster/calls.log"), "utf8").split("\n").filter((l) => l.startsWith("add")).length;
  assert.equal(carsAfter, carsBefore, "no second CAR import");
  let pin = clusterPins()[butterflies.cid];
  assert.equal(pin.rmax, 4);
  assert.equal(pin.metadata.gl1deals, `${butterflyDeal}.${second}`);

  await (await market.connect(alice).cancel(butterflyDeal)).wait();
  await until("pin follows remaining deal", async () => clusterPins()[butterflies.cid]?.metadata.gl1deals === String(second));
  await (await market.connect(alice).cancel(second)).wait();
  await until("unpinned", async () => !clusterPins()[butterflies.cid]);
});

test("an attestation for content the attestor does not hold is rejected and refunded", async () => {
  const a = { cid: "bafynothingbehindthisoneatall", sizeBytes: 1000, reportHash: ethers.ZeroHash, validUntil: Math.floor(Date.now() / 1000) + 3600 };
  const signature = await signAttestation(attestorKey, chainId, await market.getAddress(), a);
  const owed0 = await market.owed(await alice.getAddress());
  const id = await requestPin(alice, { attestation: a, signature }, 1, 1);
  await until("rejected", async () => (await status(id)) === "Rejected");
  assert.ok((await market.owed(await alice.getAddress())) > owed0);
});

test("governance takedown removes the pin; the sidecar claims rent to the cold payout address", async () => {
  const a = await uploadFiles([["notes.txt", Buffer.from("field notes")]]);
  const id = await requestPin(alice, a, 1, 30);
  await until("active", async () => (await status(id)) === "Active");
  await increaseTime(provider, 10 * 86400);
  await until("rent claimed", async () => (await market.owed(cold.address)) > L1("0.05"));
  await (await market.connect(gov).takedown(id, "test takedown")).wait();
  await until("unpinned after takedown", async () => !clusterPins()[a.cid]);
  assert.equal(await market.owed(op.address), 0n, "the hot key holds nothing");
});

test("a sidecar restarted with no state rebuilds it from the chain without touching the pins", async () => {
  const sidecar = procs[1];
  const pinsBefore = clusterPins();
  sidecar.kill("SIGTERM");
  await new Promise((r) => sidecar.once("exit", r));
  const stateBefore = JSON.parse(fs.readFileSync(path.join(W, "sidecar-state.json"), "utf8"));
  fs.rmSync(path.join(W, "sidecar-state.json"));
  const logFile = path.join(W, "sidecar.log");
  const mark = fs.readFileSync(logFile, "utf8").length;
  procs[1] = startProc("sidecar", path.join(root, "sidecar/sidecar.mjs"), sidecarEnv);
  await until("caught up", async () => {
    const st = fs.existsSync(path.join(W, "sidecar-state.json")) && JSON.parse(fs.readFileSync(path.join(W, "sidecar-state.json"), "utf8"));
    return st && st.cursor >= (await provider.getBlockNumber()) - 1 && Object.keys(st.deals).length === Object.keys(stateBefore.deals).length;
  });
  await new Promise((r) => setTimeout(r, 1500)); // a few more rounds
  const rebuilt = JSON.parse(fs.readFileSync(path.join(W, "sidecar-state.json"), "utf8"));
  // the chain may have moved on meanwhile (rent claims complete deals), so compare with the chain itself
  for (const id of Object.keys(stateBefore.deals)) assert.equal(rebuilt.deals[id].status, await status(id), `deal ${id}`);
  const strip = (p) => Object.fromEntries(Object.entries(p).map(([c, v]) => [c, [v.rmin, v.rmax, v.metadata.gl1deals]]));
  assert.deepEqual(strip(clusterPins()), strip(pinsBefore));
  const newLog = fs.readFileSync(logFile, "utf8").slice(mark);
  assert.doesNotMatch(newLog, /round failed|rejecting|confirmed|unpinned/);
});

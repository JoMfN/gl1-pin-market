// Contract tests on a local chain (chainId 29, paris EVM).  Run: node --test test/contract.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { startChain, deploy, setNextTimestamp, increaseTime } from "../lib/chain.mjs";
import { signAttestation } from "../lib/attestation.mjs";

const GIB = 1n << 30n;
const MIB = 1n << 20n;
const DAY = 86400;
const L1 = ethers.parseEther;
const CID = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";

let chain, provider, gov, op, alice, bob, mallory, cold, market, attestor, chainId;

before(async () => {
  chain = await startChain(18545);
  provider = chain.provider;
  [gov, op, alice, bob, mallory, cold] = await Promise.all([0, 1, 2, 3, 4, 5].map((i) => provider.getSigner(i)));
  chainId = Number((await provider.getNetwork()).chainId);
  market = await deploy(gov);
  attestor = ethers.Wallet.createRandom();
  await (await market.setAttestor(attestor.address, true)).wait();
  // cluster 0: 0.01 L1 per pin, 2 L1 per GiB-month, up to 4 replicas; op is the hot key, cold gets paid
  await (await market.connect(op).registerCluster("fchp", "https://fchp.cloud", await cold.getAddress(), L1("0.01"), L1("2"), 4)).wait();
});
after(() => chain?.proc.kill());

async function now() {
  return (await provider.getBlock("latest")).timestamp;
}

async function attest(cid, sizeBytes, { signer = attestor, validFor = 3600, reportHash = ethers.id("report:" + cid) } = {}) {
  const validUntil = (await now()) + validFor;
  const a = { cid, sizeBytes, reportHash, validUntil };
  return { ...a, signature: await signAttestation(signer, chainId, await market.getAddress(), a) };
}

function req(clusterId, a, replicas, durationDays) {
  return [{ clusterId, cid: a.cid, sizeBytes: a.sizeBytes, replicas, durationDays, reportHash: a.reportHash, validUntil: a.validUntil }, a.signature];
}

async function expectRevert(p, name) {
  try { await (await p).wait?.(); } catch (e) {
    // calls decode the error themselves; signer transactions leave the raw data in e.data
    const data = e.data ?? e.info?.error?.data;
    const parsed = e.revert ?? (typeof data === "string" ? market.interface.parseError(data) : null);
    const got = parsed?.name ?? e.shortMessage ?? e.message;
    assert.equal(got, name, `expected ${name}, got ${got}`);
    return;
  }
  assert.fail(`expected revert ${name}`);
}

async function request(signer, a, replicas, days, extra = 0n) {
  const price = await market.quote(0, a.sizeBytes, replicas, days);
  const tx = await market.connect(signer).requestPin(...req(0, a, replicas, days), { value: price + extra });
  const rc = await tx.wait();
  const ev = rc.logs.map((l) => market.interface.parseLog(l)).find((l) => l?.name === "PinRequested");
  return { id: ev.args.dealId, price, rc };
}

// Money is neither created nor destroyed: what the contract holds equals
// everything credited to `owed` plus the escrow of deals not yet settled.
async function assertConservation(accounts) {
  const bal = await provider.getBalance(await market.getAddress());
  let owed = 0n;
  for (const a of accounts) owed += await market.owed(await a.getAddress());
  let escrow = 0n;
  const n = await market.dealCount();
  for (let i = 0n; i < n; i++) {
    const d = await market.getDeal(i);
    if (d.status === 1n) escrow += d.fee + d.rent;            // Requested
    else if (d.status === 2n) escrow += d.rent - d.rentPaid;  // Active
  }
  assert.equal(bal, owed + escrow, `balance ${bal} != owed ${owed} + escrow ${escrow}`);
}

test("quote: fixed fee per pin plus rent by size x replicas x days", async () => {
  // 1 GiB, 1 replica, 30 days at 2 L1 per GiB-month -> rent exactly 2 L1
  let [fee, rent] = await market.quoteParts(0, GIB, 1, 30);
  assert.equal(fee, L1("0.01"));
  assert.equal(rent, L1("2"));
  // 5 GiB tarball, 3 replicas, 365 days: 5*3*365/30 * 2 = 365 L1
  [, rent] = await market.quoteParts(0, 5n * GIB, 3, 365);
  assert.equal(rent, L1("365"));
  // 50 MiB, 1 replica, 1 day: rounded up to the next wei
  [, rent] = await market.quoteParts(0, 50n * MIB, 1, 1);
  const exact = (50n * MIB * 1n * 1n * L1("2")) / (GIB * 30n);
  assert.ok(rent === exact || rent === exact + 1n);
  await expectRevert(market.quote(0, GIB, 5, 30), "BadReplicas");
  await expectRevert(market.quote(0, GIB, 0, 30), "BadReplicas");
  await expectRevert(market.quote(0, GIB, 1, 0), "BadDuration");
  await expectRevert(market.quote(0, 0, 1, 30), "BadSize");
  await expectRevert(market.quote(7, GIB, 1, 30), "UnknownCluster");
});

test("requestPin: only a valid, unexpired attestation from an allowed attestor", async () => {
  const a = await attest(CID, 50n * MIB);
  // someone changes the size after signing -> signature no longer matches
  const forged = { ...a, sizeBytes: 1n };
  const price = await market.quote(0, a.sizeBytes, 1, 30);
  const p1 = market.connect(alice).requestPin(...req(0, forged, 1, 30), { value: price });
  await expectRevert(p1, "NotAttestor");
  // an attestor nobody allowed
  const b = await attest(CID, 50n * MIB, { signer: ethers.Wallet.createRandom() });
  await expectRevert(market.connect(alice).requestPin(...req(0, b, 1, 30), { value: price }), "NotAttestor");
  // expired
  const c = await attest(CID, 50n * MIB, { validFor: 10 });
  await increaseTime(provider, 60);
  await expectRevert(market.connect(alice).requestPin(...req(0, c, 1, 30), { value: price }), "AttestationExpired");
  // underpaid
  await expectRevert(market.connect(alice).requestPin(...req(0, a, 1, 30), { value: price - 1n }), "Underpaid");
  // overpaid: change is credited, not lost
  const before = await market.owed(await alice.getAddress());
  const { id } = await request(alice, a, 1, 30, 123n);
  assert.equal(await market.owed(await alice.getAddress()), before + 123n);
  const d = await market.getDeal(id);
  assert.equal(d.cid, CID);
  assert.equal(d.status, 1n);
  assert.equal(d.attestor, attestor.address);
  await assertConservation([gov, op, alice, bob, mallory, cold]);
});

test("confirm -> rent streams -> claim -> cancel splits the rest", async () => {
  const a = await attest(CID, GIB);
  const { id } = await request(alice, a, 1, 30); // rent 2 L1, fee 0.01
  await expectRevert(market.connect(mallory).confirm(id), "NotOperator");
  const t0 = (await now()) + 10;
  await setNextTimestamp(provider, t0);
  await (await market.connect(op).confirm(id)).wait();
  let d = await market.getDeal(id);
  assert.equal(Number(d.start), t0);
  assert.equal(Number(d.end), t0 + 30 * DAY);
  const opOwed0 = await market.owed(await cold.getAddress());

  // after 15 of 30 days: half the rent is earned
  await setNextTimestamp(provider, t0 + 15 * DAY);
  await (await market.connect(op).claim([id])).wait();
  assert.equal(await market.owed(await cold.getAddress()), opOwed0 + L1("1"));

  // alice stops the meter at day 21
  const aliceOwed0 = await market.owed(await alice.getAddress());
  await setNextTimestamp(provider, t0 + 21 * DAY);
  await (await market.connect(alice).cancel(id)).wait();
  const toCluster = (L1("2") * 21n) / 30n - L1("1");
  assert.equal(await market.owed(await cold.getAddress()), opOwed0 + L1("1") + toCluster);
  assert.equal(await market.owed(await alice.getAddress()), aliceOwed0 + L1("2") - (L1("2") * 21n) / 30n);
  d = await market.getDeal(id);
  assert.equal(d.status, 5n); // Cancelled
  await expectRevert(market.connect(alice).cancel(id), "WrongStatus");
  await assertConservation([gov, op, alice, bob, mallory, cold]);
});

test("no confirmation within a day -> requester refunds everything; late confirm fails", async () => {
  const a = await attest(CID, GIB);
  const { id, price } = await request(bob, a, 2, 10);
  await expectRevert(market.connect(bob).refund(id), "WindowOpen");
  await expectRevert(market.connect(alice).refund(id), "NotRequester");
  await increaseTime(provider, DAY + 1);
  await expectRevert(market.connect(op).confirm(id), "WindowClosed");
  const b0 = await market.owed(await bob.getAddress());
  await (await market.connect(bob).refund(id)).wait();
  assert.equal(await market.owed(await bob.getAddress()), b0 + price);
  await assertConservation([gov, op, alice, bob, mallory, cold]);
});

test("reject refunds in full; takedown by governance splits like cancel", async () => {
  const a = await attest(CID, GIB);
  const r1 = await request(bob, a, 1, 30);
  const b0 = await market.owed(await bob.getAddress());
  await (await market.connect(op).reject(r1.id, "CID not retrievable")).wait();
  assert.equal(await market.owed(await bob.getAddress()), b0 + r1.price);

  const r2 = await request(bob, a, 1, 30);
  await (await market.connect(op).confirm(r2.id)).wait();
  await expectRevert(market.connect(mallory).takedown(r2.id, "x"), "NotOperator");
  await increaseTime(provider, 3 * DAY);
  await (await market.connect(gov).takedown(r2.id, "hash-list match")).wait();
  const d = await market.getDeal(r2.id);
  assert.equal(d.status, 6n); // TakenDown
  await assertConservation([gov, op, alice, bob, mallory, cold]);
});

test("claim after the end completes the deal and pays the full rent; withdraw pays out", async () => {
  const a = await attest(CID, GIB);
  const { id } = await request(alice, a, 1, 1);
  await (await market.connect(op).confirm(id)).wait();
  await increaseTime(provider, 2 * DAY);
  const [earnedRent] = await market.earned(id);
  assert.equal(earnedRent, (await market.getDeal(id)).rent);
  await (await market.connect(op).claim([id])).wait();
  assert.equal((await market.getDeal(id)).status, 7n); // Completed
  await assertConservation([gov, op, alice, bob, mallory, cold]);

  const amount = await market.owed(await cold.getAddress());
  const w0 = await provider.getBalance(await cold.getAddress());
  const rc = await (await market.connect(cold).withdraw()).wait();
  const gas = rc.gasUsed * rc.gasPrice;
  assert.equal(await provider.getBalance(await cold.getAddress()), w0 + amount - gas);
  await expectRevert(market.connect(cold).withdraw(), "NothingOwed");
  await expectRevert(market.connect(op).withdraw(), "NothingOwed"); // the hot key never holds earnings
  await assertConservation([gov, op, alice, bob, mallory, cold]);
});

test("prices change for new deals only; inactive clusters take no requests", async () => {
  const a = await attest(CID, GIB);
  const { id } = await request(alice, a, 1, 30);
  const rentBefore = (await market.getDeal(id)).rent;
  await expectRevert(market.connect(mallory).updateCluster(0, 0, 0, 4, true), "NotOperator");
  await (await market.connect(op).updateCluster(0, L1("0.02"), L1("3"), 4, false)).wait();
  assert.equal((await market.getDeal(id)).rent, rentBefore);
  const price = await market.quote(0, GIB, 1, 30);
  assert.equal(price, L1("3.02"));
  await expectRevert(market.connect(alice).requestPin(...req(0, a, 1, 30), { value: price }), "ClusterInactive");
  await (await market.connect(op).updateCluster(0, L1("0.01"), L1("2"), 4, true)).wait();
});

test("a stolen hot key cannot redirect the earnings", async () => {
  await expectRevert(market.connect(op).setPayout(0, await mallory.getAddress()), "NotPayout");
  await (await market.connect(cold).setPayout(0, await cold.getAddress())).wait();
  assert.equal((await market.getCluster(0)).payout, await cold.getAddress());
});

test("dealsOf lists a requester's deals", async () => {
  const ids = await market.dealsOf(await bob.getAddress());
  assert.ok(ids.length >= 3);
  for (const id of ids) assert.equal((await market.getDeal(id)).requester, await bob.getAddress());
  assert.equal((await market.dealsOf(await mallory.getAddress())).length, 0);
});

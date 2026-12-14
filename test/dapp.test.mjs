// The dApp in a real browser (Chromium via Playwright), against a local chain, attestor and
// sidecar. The wallet is a small EIP-1193 shim that forwards to the chain's unlocked account.
//   node --test test/dapp.test.mjs        (SHOTS=dir to keep screenshots)
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { startChain, deploy } from "../lib/chain.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const W = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "gl1dapp-"));
const L1 = ethers.parseEther;
const procs = [];
let chain, server, browser, page, market, user, attestorUrl, pageUrl;

function startProc(name, script, envExtra) {
  const out = fs.openSync(path.join(W, name + ".log"), "a");
  const p = spawn(process.execPath, [script], { cwd: W, env: { ...process.env, ...envExtra }, stdio: ["ignore", out, out] });
  procs.push(p);
}

before(async () => {
  chain = await startChain(38545);
  const provider = chain.provider;
  const gov = await provider.getSigner(0);
  user = (await provider.listAccounts())[2].address;
  const op = ethers.Wallet.createRandom().connect(provider);
  await provider.send("hardhat_setBalance", [op.address, "0x56BC75E2D63100000"]);
  const attestor = ethers.Wallet.createRandom();
  market = await deploy(gov);
  await (await market.setAttestor(attestor.address, true)).wait();
  await (await market.connect(op).registerCluster("fchp.cloud", "https://fchp.cloud", ethers.Wallet.createRandom().address, L1("0.01"), L1("2"), 4)).wait();
  await (await market.connect(gov).registerCluster("Museum backbone", "https://ipfs.example.org", ethers.ZeroAddress, L1("0.05"), L1("1.5"), 5)).wait();

  for (const d of ["ipfs", "net", "cluster", "ingest"]) fs.mkdirSync(path.join(W, d), { recursive: true });
  fs.writeFileSync(path.join(W, "attestor.key"), attestor.privateKey, { mode: 0o600 });
  fs.writeFileSync(path.join(W, "operator.key"), op.privateKey, { mode: 0o600 });
  const fakes = { FAKE_IPFS_DIR: path.join(W, "ipfs"), FAKE_NET_DIR: path.join(W, "net"), FAKE_CLUSTER_DIR: path.join(W, "cluster") };
  attestorUrl = "http://127.0.0.1:38090/v1";
  startProc("attestor", path.join(root, "attestor/attestor.mjs"), {
    ...fakes, IPFS_BIN: path.join(root, "test/fakes/ipfs"), DATA_DIR: path.join(W, "ingest"), ATTESTOR_KEY_FILE: path.join(W, "attestor.key"),
    MARKET_ADDRESS: await market.getAddress(), SIDECAR_TOKENS: "t", LISTEN: "127.0.0.1:38090",
  });
  startProc("sidecar", path.join(root, "sidecar/sidecar.mjs"), {
    ...fakes, RPC_URL: chain.url, MARKET_ADDRESS: await market.getAddress(), CLUSTER_ID: "0", OPERATOR_KEY_FILE: path.join(W, "operator.key"),
    ATTESTORS: `${attestor.address}=${attestorUrl}`, CAR_TOKEN: "t", CLUSTER_CTL: path.join(root, "test/fakes/ipfs-cluster-ctl"),
    STATE_FILE: path.join(W, "state.json"), WORK_DIR: path.join(W, "work"), POLL_SECONDS: "0.5",
  });

  // static server for the page; /rpc is passed through to the chain so the page stays same-origin
  server = http.createServer(async (req, res) => {
    if (req.url === "/rpc") {
      let body = ""; for await (const c of req) body += c;
      const r = await fetch(chain.url, { method: "POST", headers: { "content-type": "application/json" }, body });
      res.writeHead(r.status, { "content-type": "application/json" }); res.end(await r.text()); return;
    }
    if (req.url === "/config.js") {
      res.writeHead(200, { "content-type": "text/javascript" });
      res.end(`window.GL1_PIN_CONFIG = ${JSON.stringify({
        chainId: 29, chainName: "GenesisL1 (local test)", currency: "L1", rpcUrl: `http://127.0.0.1:${server.address().port}/rpc`,
        explorerTx: "https://explorer.genesisl1.org/tx/{hash}", explorerAddress: "https://explorer.genesisl1.org/address/{address}",
        market: await market.getAddress(), attestorUrl,
      })};`);
      return;
    }
    const f = path.join(root, "dapp", decodeURIComponent(req.url.split("?")[0]) === "/" ? "index.html" : req.url.split("?")[0]);
    if (!f.startsWith(path.join(root, "dapp")) || !fs.existsSync(f)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "content-type": f.endsWith(".js") ? "text/javascript" : "text/html" });
    fs.createReadStream(f).pipe(res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  pageUrl = `http://127.0.0.1:${server.address().port}/`;
  for (let i = 0; i < 50 && !(await fetch(attestorUrl + "/info").then((r) => r.ok).catch(() => false)); i++) await new Promise((r) => setTimeout(r, 100));

  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  server?.close();
  for (const p of procs) p.kill();
  chain?.proc.kill();
});

async function openPage(opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 900 }, ...opts });
  await ctx.addInitScript(({ rpc, account }) => {
    window.ethereum = {
      async request({ method, params }) {
        if (method === "eth_requestAccounts" || method === "eth_accounts") return [account];
        if (method === "wallet_switchEthereumChain" || method === "wallet_addEthereumChain") return null;
        const r = await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params: params ?? [] }) });
        const j = await r.json();
        if (j.error) throw Object.assign(new Error(j.error.message), { code: j.error.code, data: j.error.data });
        return j.result;
      },
      on() {}, removeListener() {},
    };
  }, { rpc: pageUrl + "rpc", account: user });
  const p = await ctx.newPage();
  const errors = [];
  p.on("pageerror", (e) => errors.push(e.message));
  p.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  await p.goto(pageUrl);
  return { p, errors };
}

const shots = process.env.SHOTS;
async function shot(p, name) {
  if (shots) { fs.mkdirSync(shots, { recursive: true }); await p.screenshot({ path: path.join(shots, name + ".png"), fullPage: true }); }
}

test("upload three images, see the price per pin, pay, get confirmed, cancel, withdraw", async () => {
  const { p, errors } = await openPage();
  page = p;
  await p.waitForSelector("#c0");
  assert.match(await p.textContent("#clusterRows"), /fchp\.cloud[\s\S]*0\.01 L1[\s\S]*2 L1/);
  assert.match(await p.textContent("#attestorInfo"), /approved on-chain/);

  await p.setInputFiles("#fileInput", [1, 2, 3].map((i) => ({ name: `butterfly_${i}.jpg`, mimeType: "image/jpeg", buffer: Buffer.from(ethers.randomBytes(50_000 * i)) })));
  await p.waitForFunction(() => /estimate/.test(document.querySelector("#price").textContent));
  await shot(p, "1-estimate");

  await p.click("#connectBtn");
  await p.waitForSelector("#acctPill:not([hidden])");
  await p.click("#uploadBtn");
  await p.waitForSelector("#attResult:not([hidden])", { timeout: 20000 });
  await p.waitForFunction(() => !/estimate/.test(document.querySelector("#price").textContent) && /Price per pin/.test(document.querySelector("#price").textContent));
  const cid = (await p.textContent("#attResult dd.mono")).trim();
  assert.match(cid, /^bafy/);

  // 3 copies x 365 days by default; check the page shows what the contract charges
  const attSize = BigInt(await p.evaluate(() => att.sizeBytes));
  const [fee, rent] = await market.quoteParts(0, attSize, 3, 365);
  const total = ethers.formatEther(fee + rent);
  const btnText = await p.textContent("#payBtn");
  assert.ok(btnText.includes(total.slice(0, 6)), `${btnText} vs ${total}`);
  await shot(p, "2-quoted");

  await p.click("#payBtn");
  await p.waitForFunction(() => /is active/.test(document.querySelector("#payStatus").textContent), null, { timeout: 30000 });
  await p.waitForSelector("#dealRows .st.Active");
  await shot(p, "3-active");

  await p.click('#dealRows button[data-act="cancel"]');
  await p.waitForSelector("#dealRows .st.Cancelled", { timeout: 20000 });
  await p.waitForSelector("#withdrawBtn:not([hidden])");
  const before = await market.owed(user);
  assert.ok(before > 0n);
  await p.click("#withdrawBtn");
  await p.waitForFunction(() => document.querySelector("#withdrawBtn").hidden, null, { timeout: 20000 });
  assert.equal(await market.owed(user), 0n);
  await shot(p, "4-cancelled");
  assert.deepEqual(errors, []);
});

test("renew an existing CID from the deal list", async () => {
  await page.click('#dealRows button[data-act="renew"]');
  await page.waitForFunction(() => /Fresh stamp/.test(document.querySelector("#jobStatus").textContent));
  await page.click('[data-days="30"]');
  await page.waitForFunction(() => /30 days/.test(document.querySelector("#price").textContent));
  await page.click("#payBtn");
  await page.waitForFunction(() => /is active/.test(document.querySelector("#payStatus").textContent), null, { timeout: 30000 });
  assert.equal(await page.locator("#dealRows .st.Active").count(), 1);
});

test("a wrong CID is refused by the ingest node with a readable message", async () => {
  await page.click("#tabCid");
  await page.fill("#cidInput", "not-a-cid");
  await page.click("#fetchBtn");
  await page.waitForFunction(() => /not a CID/.test(document.querySelector("#jobStatus").textContent));
});

test("phone width and dark mode render without horizontal scroll", async () => {
  for (const scheme of ["light", "dark"]) {
    const { p, errors } = await openPage({ viewport: { width: 390, height: 844 }, colorScheme: scheme });
    await p.waitForSelector("#c0");
    const overflow = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 0, `${scheme}: page is ${overflow}px too wide`);
    await shot(p, `5-phone-${scheme}`);
    assert.deepEqual(errors, []);
    await p.context().close();
  }
});

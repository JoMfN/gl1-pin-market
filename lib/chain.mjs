// Start a throwaway local chain (Hardhat node) for tests, and deploy PinMarket on it.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

export async function startChain(port = 8545) {
  const proc = spawn(path.join(root, "node_modules/.bin/hardhat"), ["node", "--port", String(port)], {
    cwd: root, stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  proc.stdout.on("data", (d) => (log += d));
  proc.stderr.on("data", (d) => (log += d));
  const url = `http://127.0.0.1:${port}`;
  const provider = new ethers.JsonRpcProvider(url, undefined, { pollingInterval: 50, cacheTimeout: -1 });
  for (let i = 0; i < 300; i++) {
    try { await provider.getBlockNumber(); return { proc, url, provider, log: () => log }; }
    catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  proc.kill();
  throw new Error("hardhat node did not start:\n" + log);
}

export function artifact() {
  return JSON.parse(fs.readFileSync(path.join(root, "build/PinMarket.json"), "utf8"));
}

export async function deploy(signer, owner) {
  const a = artifact();
  const f = new ethers.ContractFactory(a.abi, a.bytecode, signer);
  const c = await f.deploy(owner ?? (await signer.getAddress()));
  await c.waitForDeployment();
  return c;
}

export async function increaseTime(provider, seconds) {
  await provider.send("evm_increaseTime", [seconds]);
  await provider.send("evm_mine", []);
}

export async function setNextTimestamp(provider, ts) {
  await provider.send("evm_setNextBlockTimestamp", [ts]);
}

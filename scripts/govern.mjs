// Owner actions (give ownership to a multisig in production).
//   node scripts/govern.mjs attestor <address> on|off
//   node scripts/govern.mjs takedown <dealId> "<reason>"
//   node scripts/govern.mjs owner <new owner address>
// env: RPC_URL, MARKET_ADDRESS, OWNER_KEY_FILE
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const env = process.env;
const provider = new ethers.JsonRpcProvider(env.RPC_URL ?? "https://rpc.genesisl1.org");
const wallet = new ethers.Wallet(fs.readFileSync(env.OWNER_KEY_FILE, "utf8").trim(), provider);
const { abi } = JSON.parse(fs.readFileSync(path.join(root, "build/PinMarket.json"), "utf8"));
const m = new ethers.Contract(env.MARKET_ADDRESS, abi, wallet);
const [cmd, a, b] = process.argv.slice(2);
const tx = { attestor: () => m.setAttestor(a, b === "on"), takedown: () => m.takedown(a, b ?? ""), owner: () => m.transferOwnership(a) }[cmd];
if (!tx) { console.error("usage: govern.mjs attestor <addr> on|off | takedown <dealId> <reason> | owner <addr>"); process.exit(2); }
const rc = await (await tx()).wait();
console.log(`${cmd} done in block ${rc.blockNumber}, tx ${rc.hash}`);

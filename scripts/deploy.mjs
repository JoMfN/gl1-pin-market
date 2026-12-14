// Deploy PinMarket to GenesisL1 and allow the first attestor.
//   RPC_URL=https://rpc.genesisl1.org DEPLOYER_KEY_FILE=~/.gl1/deployer.key \
//   ATTESTOR=0x<ingest node address> [OWNER=0x<governance multisig>] node scripts/deploy.mjs
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const env = process.env;
const rpc = env.RPC_URL ?? "https://rpc.genesisl1.org";
const provider = new ethers.JsonRpcProvider(rpc);
const wallet = new ethers.Wallet(fs.readFileSync(env.DEPLOYER_KEY_FILE, "utf8").trim(), provider);
const net = await provider.getNetwork();
if (net.chainId !== 29n && env.ALLOW_OTHER_CHAIN !== "1") throw new Error(`chain id ${net.chainId} is not GenesisL1 (29)`);
const a = JSON.parse(fs.readFileSync(path.join(root, "build/PinMarket.json"), "utf8"));

console.log(`deployer ${wallet.address}  balance ${ethers.formatEther(await provider.getBalance(wallet.address))} L1  chain ${net.chainId}`);
const c = await new ethers.ContractFactory(a.abi, a.bytecode, wallet).deploy(wallet.address);
const rc = await c.deploymentTransaction().wait();
const address = await c.getAddress();
console.log(`PinMarket  ${address}`);
console.log(`block      ${rc.blockNumber}   <- START_BLOCK for the sidecar`);
if (env.ATTESTOR) {
  await (await c.setAttestor(env.ATTESTOR, true)).wait();
  console.log(`attestor   ${env.ATTESTOR} allowed`);
}
if (env.OWNER && env.OWNER.toLowerCase() !== wallet.address.toLowerCase()) {
  await (await c.transferOwnership(env.OWNER)).wait();
  console.log(`owner      ${env.OWNER}`);
}
console.log(`compiler   ${a.compiler.version}, evm ${a.compiler.settings.evmVersion}, optimizer ${a.compiler.settings.optimizer.runs} runs, via-IR`);

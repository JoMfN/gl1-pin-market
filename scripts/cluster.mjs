// Register a cluster, or change its prices.  Prices are in L1.
//   register: NAME=fchp ENDPOINT=https://fchp.cloud PAYOUT=0x<cold address> PIN_FEE=0.1 RATE=1 MAX_REPLICAS=4 \
//             RPC_URL=... MARKET_ADDRESS=0x... OPERATOR_KEY_FILE=... node scripts/cluster.mjs
//   update:   CLUSTER_ID=0 PIN_FEE=0.1 RATE=1.2 MAX_REPLICAS=4 [ACTIVE=0] ... node scripts/cluster.mjs
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const env = process.env;
const provider = new ethers.JsonRpcProvider(env.RPC_URL ?? "https://rpc.genesisl1.org");
const wallet = new ethers.Wallet(fs.readFileSync(env.OPERATOR_KEY_FILE, "utf8").trim(), provider);
const { abi } = JSON.parse(fs.readFileSync(path.join(root, "build/PinMarket.json"), "utf8"));
const m = new ethers.Contract(env.MARKET_ADDRESS, abi, wallet);
const fee = ethers.parseEther(env.PIN_FEE), rate = ethers.parseEther(env.RATE), maxR = Number(env.MAX_REPLICAS);

if (env.CLUSTER_ID === undefined) {
  const rc = await (await m.registerCluster(env.NAME, env.ENDPOINT, env.PAYOUT ?? ethers.ZeroAddress, fee, rate, maxR)).wait();
  const ev = rc.logs.map((l) => m.interface.parseLog(l)).find((e) => e?.name === "ClusterRegistered");
  console.log(`cluster ${ev.args.clusterId} registered, operator ${wallet.address}`);
} else {
  await (await m.updateCluster(env.CLUSTER_ID, fee, rate, maxR, env.ACTIVE !== "0")).wait();
  console.log(`cluster ${env.CLUSTER_ID} updated`);
}
const id = env.CLUSTER_ID ?? (Number(await m.clusterCount()) - 1);
const c = await m.getCluster(id);
console.log(`  ${c.name}  fee ${ethers.formatEther(c.pinFee)} L1/pin  rent ${ethers.formatEther(c.ratePerGiBMonth)} L1/GiB-month  max ${c.maxReplicas} copies  payout ${c.payout}  active ${c.active}`);
console.log(`  1 GiB x 3 copies x 1 year = ${ethers.formatEther(await m.quote(id, 1n << 30n, Math.min(3, maxR), 365))} L1`);

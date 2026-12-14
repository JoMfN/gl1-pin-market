# GL1 Pin Market

Users of the GenesisL1 chain pay in L1 to keep data pinned on an IPFS cluster. A cluster posts a
steady price, a user gets a **price per pin** from the contract, pays it into escrow, and the
cluster's sidecar pins the content and confirms on-chain. Nothing reaches the cluster before a
detached ingest node has inspected it, measured it and signed for it.

```
 user ──files or a CID──▶ INGEST NODE (attestor)                       GENESISL1                CLUSTER WRITER (cipfs1)
                          quarantine → inspect → CID → size → report
      ◀── signed stamp ── (EIP-712: cid, size, report hash, valid-until)
 user ── requestPin(stamp) + price in L1 ─────────────────────────▶ PinMarket: escrow ─event─▶ sidecar
                                                                                    CAR ◀────── GET /v1/car/<cid>
                                                                                    ipfs-cluster-ctl add --format car
                                                                                         --rmin/--rmax = copies paid
                                                                                         --expire-in   = days paid + grace
                                                                    confirm() ◀──────────
                                                                    fee → cluster payout now, rent streams per second
```

## The price per pin

```
price = pinFee + size × copies × days × rate ÷ (1 GiB × 30)
```

* **pinFee** (L1, once): the fixed work of a pin: the transfer, the pinset entry, the announcement.
  It goes to the cluster when it confirms.
* **rate** (L1 per GiB per 30 days per copy): the rent for disk. It is paid up front and earned
  linearly, second by second, between confirm and end. The user can cancel at any time and gets the
  part not yet earned back.
* **size** is the DAG size the ingest node measured, not a number the user types.

A pin is not the unit of cost; bytes × copies × time is. The same 100 images can be one pin (one
folder) or 100 pins, so a flat per-pin price would make the same storage cost 1× or 100×. The fixed
fee keeps "price per pin" meaningful without that distortion.

**Choosing a rate.** Cost per GiB-month per copy = monthly cost of the cluster ÷ (storage peers ×
usable GiB per peer). Four storage peers with 900 GiB each for €200 a month: 200 ÷ 3600 ≈ €0.056.
Divide by the euro price of L1 and add your margin. Change it any time with `scripts/cluster.mjs`;
deals keep the price they were made at.

## The pieces

| Piece | File | Runs on | Holds |
|---|---|---|---|
| Contract | `contracts/PinMarket.sol` | GenesisL1 EVM (chain id 29) | escrow, prices, deals, who may attest |
| Ingest node | `attestor/attestor.mjs`, `attestor/scan.mjs` | a strong machine, may be local; its own Kubo on the **public** network; no swarm.key, no chain access | attestor key; content for 48 h |
| Sidecar | `sidecar/sidecar.mjs` | the cluster writer (cipfs1) | operator hot key (gas only) |
| dApp | `dapp/` (static files) | any nginx, e.g. fchp.cloud | nothing |

The private swarm and the public network never touch: the CAR file is the sealed container passed
from one side to the other, and the cluster recomputes every block hash on import.

**Users 1, 2 and 3.** One file becomes one file CID. Several files become one folder CID. An
existing CID is fetched by the ingest node from the public network, size-checked, unpacked,
inspected and then handled exactly like an upload. Content that is not UnixFS cannot be inspected
and is refused.

**What the inspection does** (`attestor/scan.mjs`): hashes every file (md5, sha1, sha256) against
hash lists in `HASHLIST_DIR`; opens tar, zip, gzip, bzip2, xz and zstd archives down to three levels
with caps on expansion ratio, total size and entry count; refuses encrypted zips, age and PGP
messages, 7z and rar, devices, fifos and `..` paths; optional ClamAV and one external hook. Hash
matching only recognises material that is already known. That is the industry baseline, not a
guarantee, which is why the contract has a takedown. Real hash lists (IWF, NCMEC) are only given to
vetted organisations. Rejected content leaves no public trace. What to report, and to whom, is a
legal question for your country's INHOPE member hotline.

**The public report.** For accepted content the report (CID, size, profile, file names, sizes,
SHA-256 values, the sha256 of each hash list used) is served at `/v1/reports/<hash>`. Its sha256 is
signed into the stamp and stored in the deal, so anyone can check that the report they read is the
one that was on-chain.

**The frozen profile.** The ingest node adds with `--cid-version=1 --raw-leaves
--chunker=size-262144 --hash=sha2-256 --trickle=false` (profile id `gl1-unixfs-v1-256k`). Same bytes,
same flags, same CID on any machine. Change the flags only together with the profile id.

## Who can do what

| | can | cannot |
|---|---|---|
| user | pay, cancel (gets unearned rent back), refund if not confirmed in 24 h, withdraw | pin anything the ingest node did not stamp, or change size or CID after stamping |
| cluster hot key | confirm, reject (full refund), claim earned rent, take down its deals | move the money: earnings go to the payout address, and only the payout address can change it |
| ingest node | stamp CIDs for 1 h at a time | touch money or the cluster |
| owner (make it a multisig) | allow or remove attestors, take down any deal | take anyone's money: a takedown refunds unearned rent |

All payouts are credited first and pulled with `withdraw()` ("pull over push"), so no transfer to a
hostile address can block a cancel, a refund or a takedown.

The contract cannot see disks. A cluster that confirms and later drops the data keeps earning until
someone notices and cancels. Noticing means spot checks: fetching a few random blocks of the CID
from the cluster's gateway now and then, each of which verifies itself against its hash. Such
checks are not part of this release.

## Test it on one machine

```bash
npm ci
npm run build      # solc 0.8.28 → build/PinMarket.json and dapp/pinmarket-abi.js; checks for zero PUSH0 opcodes
npm test
```

* `test/contract.test.mjs` (9 tests): the price formula, signature checks, the per-second meter,
  refunds, takedown, payout separation. After every step it checks that the contract's balance is
  exactly what it owes plus the escrow still open: no wei appears or disappears.
* `test/e2e.test.mjs` (8 tests): chain + ingest node + sidecar, with `test/fakes/ipfs` and
  `test/fakes/ipfs-cluster-ctl` standing in for Kubo and Cluster. 100 images, a tarball, a public
  CID, a lying CAR, a second deal for the same CID, cancels, a takedown, rent claims, and a sidecar
  restarted with no state that rebuilds itself from the chain without touching a pin.
* `test/dapp.test.mjs` (4 tests): the page in Chromium with an injected wallet: upload, quote, pay,
  confirmation, cancel, withdraw, renew, phone width, dark mode.

The local chain uses chain id 29 and the `paris` EVM, like GenesisL1.

## Going live

**1. On the ingest node** (as its service user; Node.js 22 and Kubo installed)

```bash
git clone <this repo> ~/gl1-pin-market && cd ~/gl1-pin-market && npm ci --omit=dev
mkdir -p ~/.config/gl1 && node -e 'console.log(require("ethers").Wallet.createRandom().privateKey)' > ~/.config/gl1/attestor.key && chmod 600 ~/.config/gl1/attestor.key
node -e 'const {Wallet}=require("ethers");console.log(new Wallet(require("fs").readFileSync(process.argv[1],"utf8").trim()).address)' ~/.config/gl1/attestor.key
IPFS_PATH=/srv/gl1-ingest/kubo ipfs init --profile server && IPFS_PATH=/srv/gl1-ingest/kubo ipfs config Datastore.StorageMax 1TB
```

The printed address is `ATTESTOR` for step 2. Start that Kubo as its own service with the same
`IPFS_PATH`. It joins the public network, so the Kubo version limit of the private swarm does not
apply here. The add flags above are what must stay fixed.

**2. On your workstation** (deployer key funded with a little L1 for gas)

```bash
RPC_URL=https://rpc.genesisl1.org DEPLOYER_KEY_FILE=~/.gl1/deployer.key ATTESTOR=0x<ingest address> node scripts/deploy.mjs
RPC_URL=https://rpc.genesisl1.org MARKET_ADDRESS=0x<PinMarket> OPERATOR_KEY_FILE=~/.gl1/operator.key \
  NAME=fchp ENDPOINT=https://fchp.cloud PAYOUT=0x<cold wallet> PIN_FEE=0.1 RATE=1 MAX_REPLICAS=4 node scripts/cluster.mjs
```

Note the PinMarket address, the deploy block (`START_BLOCK`) and the cluster id. Copy `operator.key`
to cipfs1 and fund it with a little L1 for gas. When governance is ready:
`OWNER_KEY_FILE=~/.gl1/deployer.key node scripts/govern.mjs owner 0x<multisig>`.

**3. Back on the ingest node**

```bash
cd ~/gl1-pin-market && cp deploy/attestor.env.example ~/.config/gl1/attestor.env && nano ~/.config/gl1/attestor.env
cp deploy/gl1-attestor.service ~/.config/systemd/user/ && systemctl --user daemon-reload && systemctl --user enable --now gl1-attestor
```

Put `deploy/nginx-ingest.conf` into the TLS server block in front of it, and `sudo loginctl
enable-linger $USER` once, so user services run without a login.

**4. On cipfs1** (the writer; `operator.key` in `~/.config/gl1/`, chmod 600)

```bash
git clone <this repo> ~/gl1-pin-market && cd ~/gl1-pin-market && npm ci --omit=dev
cp deploy/sidecar.env.example ~/.config/gl1/sidecar.env && nano ~/.config/gl1/sidecar.env
cp deploy/gl1-sidecar.service ~/.config/systemd/user/ && systemctl --user daemon-reload && systemctl --user enable --now gl1-sidecar
journalctl --user -u gl1-sidecar -f
```

`CAR_TOKEN` must be one of the ingest node's `SIDECAR_TOKENS`.

**5. On the nginx host of fchp.cloud**

Copy `dapp/` (index.html, config.js, pinmarket-abi.js, vendor/) to a folder nginx serves, and fill
in `config.js`: the PinMarket address and the ingest node URL. ethers.js is served from `vendor/`,
so the page needs no CDN.

## Check on the real network before announcing it

These were not reachable from the test machine and are only simulated in the tests:

1. **Cluster commands on cipfs1.** `ipfs-cluster-ctl add --format car --rmin --rmax --expire-in
   --metadata --wait --wait-timeout 3600s -Q <car>` prints the root, and `ipfs-cluster-ctl pin add`
   on a CID that is already pinned updates its copies and expiry. One manual run of each is enough.
2. **GenesisL1 JSON-RPC.** `eth_getLogs` over 2000 blocks (`LOG_CHUNK`), fee estimation for the
   sidecar's transactions, and EIP-712 signing in MetaMask on chain 29.
3. **Explorer links.** `explorerTx` and `explorerAddress` in `dapp/config.js` assume `/tx/<hash>` and
   `/address/<addr>`.
4. **Kubo output.** `ipfs dag stat --enc=json` is parsed in both its old and new shape; confirm it
   on the ingest node's version.

## Credits

IPFS (Juan Benet, 2014) and IPFS Cluster (Protocol Labs; Hector Sanjuan); content addressing rests
on Ralph Merkle's hash trees (1979). Pricing storage as bytes × time follows Filecoin. EIP-712 typed
signatures: Remco Bloemen, Leonid Logvinov, Jacob Evans (2017). The "checks, effects, interactions"
order and pull payments came out of the lessons of The DAO (2016) and OpenZeppelin's PullPayment.
CometBFT, formerly Tendermint (Jae Kwon, 2014; Buchman, Kwon & Milosevic, 2018), gives GenesisL1
single-block finality, so the sidecar never waits for confirmations. Hash-list matching of
known abuse material: PhotoDNA (Microsoft with Hany Farid, 2009), IWF and NCMEC. ethers.js (Richard
Moore), solc (Solidity team), Hardhat (Nomic Foundation), Playwright (Microsoft).

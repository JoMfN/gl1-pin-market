// Edit after deploying. Everything the page needs to know lives here.
window.GL1_PIN_CONFIG = {
  chainId: 29,                                   // GenesisL1 EVM (cosmos chain id genesis_29-2)
  chainName: "GenesisL1",
  currency: "L1",
  rpcUrl: "https://rpc.genesisl1.org",
  explorerTx: "https://explorer.genesisl1.org/tx/{hash}",        // check the pattern on the explorer
  explorerAddress: "https://explorer.genesisl1.org/address/{address}",
  market: "0x0000000000000000000000000000000000000000",         // PinMarket address printed by scripts/deploy.mjs
  attestorUrl: "https://ingest.example.org/v1",                  // the ingest node, behind nginx with TLS
};

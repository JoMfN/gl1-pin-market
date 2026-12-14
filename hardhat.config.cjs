// Local test chain only. chainId 29 and the "merge" (= paris) fork mirror GenesisL1's EVM.
module.exports = {
  networks: { hardhat: { chainId: 29, hardfork: "merge", initialBaseFeePerGas: 0 } },
};

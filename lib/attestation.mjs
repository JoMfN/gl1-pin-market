// EIP-712 attestation shared by the attestor, the tests and (copied) the dApp.
export const ATTESTATION_TYPES = {
  Attestation: [
    { name: "cid", type: "string" },
    { name: "sizeBytes", type: "uint64" },
    { name: "reportHash", type: "bytes32" },
    { name: "validUntil", type: "uint64" },
  ],
};

export function domain(chainId, verifyingContract) {
  return { name: "GL1PinMarket", version: "1", chainId, verifyingContract };
}

/** a = { cid, sizeBytes, reportHash, validUntil } */
export function signAttestation(wallet, chainId, verifyingContract, a) {
  return wallet.signTypedData(domain(chainId, verifyingContract), ATTESTATION_TYPES, a);
}

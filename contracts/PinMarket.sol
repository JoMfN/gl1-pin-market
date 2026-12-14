// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title PinMarket: pay-per-pin storage deals between GenesisL1 users and IPFS clusters
/// @notice
///  A cluster posts a steady price. A user asks for a quote, pays it into escrow and
///  names a CID that a trusted ingest node (the "attestor") has inspected and measured.
///  The cluster's sidecar pins the CID and confirms. From then on the cluster earns
///  the rent second by second, like a meter; the user can stop the meter at any time
///  and take back what has not been earned yet.
///
///  price per pin = pinFee                                  (fixed: transfer, pinset entry, announce)
///                + size x replicas x days x rate / (GiB x 30)  (rent, streamed over the deal)
///
///  Money never leaves through a push: every payout is credited to `owed` and the
///  receiver pulls it with withdraw() ("pull over push", OpenZeppelin PullPayment;
///  Checks-Effects-Interactions from the Solidity docs, written after The DAO, 2016).
///
///  Compiled for evmVersion "paris" (no PUSH0) so it runs on Ethermint-based EVMs
///  such as GenesisL1 whatever fork level their EVM module has reached.
contract PinMarket {
    // ------------------------------------------------------------------ constants
    uint256 public constant GIB = 1 << 30;
    uint256 public constant DAYS_PER_MONTH = 30;
    uint32 public constant MIN_DAYS = 1;
    uint32 public constant MAX_DAYS = 3650;
    uint256 public constant CONFIRM_WINDOW = 1 days;
    uint256 public constant MAX_CID_LENGTH = 128;

    /// EIP-712 typed data (Bloemen, Logvinov, Evans, 2017): the attestor signs a
    /// readable struct instead of an opaque hash, and MetaMask can show it field by field.
    bytes32 public constant ATTESTATION_TYPEHASH =
        keccak256("Attestation(string cid,uint64 sizeBytes,bytes32 reportHash,uint64 validUntil)");
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("GL1PinMarket");
    bytes32 private constant VERSION_HASH = keccak256("1");

    // ------------------------------------------------------------------ types
    enum Status { None, Requested, Active, Rejected, Refunded, Cancelled, TakenDown, Completed }

    struct Cluster {
        address operator;        // hot key of the sidecar: confirms, rejects, claims
        address payout;          // cold address that receives the earnings
        bool active;
        uint32 maxReplicas;
        uint128 pinFee;          // wei, once per pin
        uint128 ratePerGiBMonth; // wei per GiB per 30 days per replica
        string name;
        string endpoint;         // public gateway, e.g. https://fchp.cloud
    }

    struct Deal {
        address requester;
        uint64 clusterId;
        uint64 sizeBytes;
        uint32 replicas;
        uint32 durationDays;
        Status status;
        uint64 requestedAt;
        uint64 start;            // 0 until confirmed
        uint64 end;              // planned end; moved to "now" on cancel / takedown
        uint128 fee;             // goes to the cluster on confirm
        uint128 rent;            // streams to the cluster between start and end
        uint128 rentPaid;        // rent already credited to the cluster
        address attestor;
        bytes32 reportHash;      // sha256 of the attestor's public scan report
        string cid;
    }

    /// What the user sends; the attestor's signature covers cid, sizeBytes,
    /// reportHash and validUntil.
    struct PinRequest {
        uint256 clusterId;
        string cid;
        uint64 sizeBytes;
        uint32 replicas;
        uint32 durationDays;
        bytes32 reportHash;
        uint64 validUntil;
    }

    // ------------------------------------------------------------------ state
    address public owner;
    mapping(address => bool) public isAttestor;
    Cluster[] private _clusters;
    Deal[] private _deals;
    mapping(address => uint256) public owed;
    mapping(address => uint256[]) private _dealsOf;
    uint256 private _lock = 1;

    // ------------------------------------------------------------------ events
    event OwnerChanged(address indexed previousOwner, address indexed newOwner);
    event AttestorSet(address indexed attestor, bool allowed);
    event ClusterRegistered(uint256 indexed clusterId, address indexed operator, string name, string endpoint);
    event ClusterUpdated(uint256 indexed clusterId, uint128 pinFee, uint128 ratePerGiBMonth, uint32 maxReplicas, bool active);
    event ClusterTransferred(uint256 indexed clusterId, address indexed from, address indexed to);
    event PayoutChanged(uint256 indexed clusterId, address indexed from, address indexed to);
    event PinRequested(
        uint256 indexed dealId,
        uint256 indexed clusterId,
        address indexed requester,
        string cid,
        uint64 sizeBytes,
        uint32 replicas,
        uint32 durationDays,
        uint256 fee,
        uint256 rent
    );
    event PinAttested(uint256 indexed dealId, address indexed attestor, bytes32 reportHash);
    event PinConfirmed(uint256 indexed dealId, uint256 indexed clusterId, uint64 start, uint64 end);
    event PinRejected(uint256 indexed dealId, uint256 indexed clusterId, string reason);
    event PinRefunded(uint256 indexed dealId, uint256 indexed clusterId);
    event PinCancelled(uint256 indexed dealId, uint256 indexed clusterId, uint256 toCluster, uint256 toRequester);
    event PinTakenDown(uint256 indexed dealId, uint256 indexed clusterId, address by, string reason);
    event PinCompleted(uint256 indexed dealId, uint256 indexed clusterId);
    event Claimed(address indexed payout, uint256 amount);
    event Withdrawn(address indexed account, uint256 amount);

    // ------------------------------------------------------------------ errors
    error NotOwner();
    error NotOperator();
    error NotPayout();
    error NotRequester();
    error UnknownCluster();
    error UnknownDeal();
    error ClusterInactive();
    error BadReplicas();
    error BadDuration();
    error BadSize();
    error BadCid();
    error AttestationExpired();
    error NotAttestor(address recovered);
    error Underpaid(uint256 price, uint256 sent);
    error WrongStatus(Status status);
    error WindowClosed();
    error WindowOpen();
    error NothingOwed();
    error TransferFailed();
    error Reentrant();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrant();
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(address initialOwner) {
        owner = initialOwner == address(0) ? msg.sender : initialOwner;
        emit OwnerChanged(address(0), owner);
    }

    // ================================================================== governance
    /// Give this to a GL1 governance multisig: it decides who may attest and can take content down.
    function transferOwnership(address newOwner) external onlyOwner {
        emit OwnerChanged(owner, newOwner);
        owner = newOwner;
    }

    function setAttestor(address attestor, bool allowed) external onlyOwner {
        isAttestor[attestor] = allowed;
        emit AttestorSet(attestor, allowed);
    }

    // ================================================================== clusters
    function registerCluster(
        string calldata name,
        string calldata endpoint,
        address payout,
        uint128 pinFee,
        uint128 ratePerGiBMonth,
        uint32 maxReplicas
    ) external returns (uint256 clusterId) {
        if (maxReplicas == 0) revert BadReplicas();
        clusterId = _clusters.length;
        if (payout == address(0)) payout = msg.sender;
        _clusters.push(Cluster(msg.sender, payout, true, maxReplicas, pinFee, ratePerGiBMonth, name, endpoint));
        emit ClusterRegistered(clusterId, msg.sender, name, endpoint);
        emit ClusterUpdated(clusterId, pinFee, ratePerGiBMonth, maxReplicas, true);
    }

    /// New prices apply to new requests only; a deal keeps the price it was made at.
    function updateCluster(uint256 clusterId, uint128 pinFee, uint128 ratePerGiBMonth, uint32 maxReplicas, bool active)
        external
    {
        Cluster storage c = _cluster(clusterId);
        if (msg.sender != c.operator) revert NotOperator();
        if (maxReplicas == 0) revert BadReplicas();
        (c.pinFee, c.ratePerGiBMonth, c.maxReplicas, c.active) = (pinFee, ratePerGiBMonth, maxReplicas, active);
        emit ClusterUpdated(clusterId, pinFee, ratePerGiBMonth, maxReplicas, active);
    }

    function transferCluster(uint256 clusterId, address newOperator) external {
        Cluster storage c = _cluster(clusterId);
        if (msg.sender != c.operator || newOperator == address(0)) revert NotOperator();
        emit ClusterTransferred(clusterId, c.operator, newOperator);
        c.operator = newOperator;
    }

    /// Only the payout address itself can move the payout, so a stolen hot key cannot redirect earnings.
    function setPayout(uint256 clusterId, address newPayout) external {
        Cluster storage c = _cluster(clusterId);
        if (msg.sender != c.payout) revert NotPayout();
        if (newPayout == address(0)) revert NotPayout();
        emit PayoutChanged(clusterId, c.payout, newPayout);
        c.payout = newPayout;
    }

    // ================================================================== quoting
    /// The price per pin, split in its two parts.
    function quoteParts(uint256 clusterId, uint64 sizeBytes, uint32 replicas, uint32 durationDays)
        public
        view
        returns (uint256 fee, uint256 rent)
    {
        Cluster storage c = _cluster(clusterId);
        if (replicas == 0 || replicas > c.maxReplicas) revert BadReplicas();
        if (durationDays < MIN_DAYS || durationDays > MAX_DAYS) revert BadDuration();
        if (sizeBytes == 0) revert BadSize();
        fee = c.pinFee;
        // size 64 bits x copies 32 x days 12 (<= 3650) x rate 128 = 236 bits: no overflow possible.
        uint256 num = uint256(sizeBytes) * replicas * durationDays * c.ratePerGiBMonth;
        uint256 den = GIB * DAYS_PER_MONTH;
        rent = num == 0 ? 0 : (num - 1) / den + 1; // rounded up, by at most 1 wei
        if (rent > type(uint128).max) revert BadSize(); // deals store rent in 128 bits
    }

    function quote(uint256 clusterId, uint64 sizeBytes, uint32 replicas, uint32 durationDays)
        external
        view
        returns (uint256 price)
    {
        (uint256 fee, uint256 rent) = quoteParts(clusterId, sizeBytes, replicas, durationDays);
        price = fee + rent;
    }

    // ================================================================== the deal
    /// Pay the quote (or more; the change is credited to `owed`) and ask for a pin.
    function requestPin(PinRequest calldata r, bytes calldata signature) external payable returns (uint256 dealId) {
        Cluster storage c = _cluster(r.clusterId);
        if (!c.active) revert ClusterInactive();
        uint256 len = bytes(r.cid).length;
        if (len == 0 || len > MAX_CID_LENGTH) revert BadCid();
        if (block.timestamp > r.validUntil) revert AttestationExpired();

        address attestor = recoverAttestor(r.cid, r.sizeBytes, r.reportHash, r.validUntil, signature);
        if (!isAttestor[attestor]) revert NotAttestor(attestor);

        (uint256 fee, uint256 rent) = quoteParts(r.clusterId, r.sizeBytes, r.replicas, r.durationDays);
        if (msg.value < fee + rent) revert Underpaid(fee + rent, msg.value);
        if (msg.value > fee + rent) owed[msg.sender] += msg.value - fee - rent;

        dealId = _deals.length;
        Deal storage d = _deals.push();
        d.requester = msg.sender;
        d.clusterId = uint64(r.clusterId);
        d.sizeBytes = r.sizeBytes;
        d.replicas = r.replicas;
        d.durationDays = r.durationDays;
        d.status = Status.Requested;
        d.requestedAt = uint64(block.timestamp);
        d.fee = uint128(fee);
        d.rent = uint128(rent);
        d.attestor = attestor;
        d.reportHash = r.reportHash;
        d.cid = r.cid;
        _dealsOf[msg.sender].push(dealId);

        emit PinRequested(dealId, r.clusterId, msg.sender, r.cid, r.sizeBytes, r.replicas, r.durationDays, fee, rent);
        emit PinAttested(dealId, attestor, r.reportHash);
    }

    /// The cluster's sidecar calls this once the CID has reached its replicas.
    function confirm(uint256 dealId) external {
        Deal storage d = _deal(dealId);
        _onlyDealOperator(d);
        if (d.status != Status.Requested) revert WrongStatus(d.status);
        if (block.timestamp > uint256(d.requestedAt) + CONFIRM_WINDOW) revert WindowClosed();
        d.status = Status.Active;
        d.start = uint64(block.timestamp);
        d.end = uint64(block.timestamp + uint256(d.durationDays) * 1 days);
        owed[_clusters[d.clusterId].payout] += d.fee;
        emit PinConfirmed(dealId, d.clusterId, d.start, d.end);
    }

    /// The cluster cannot or will not pin (content unreachable, disk full, ...): full refund.
    function reject(uint256 dealId, string calldata reason) external {
        Deal storage d = _deal(dealId);
        _onlyDealOperator(d);
        if (d.status != Status.Requested) revert WrongStatus(d.status);
        d.status = Status.Rejected;
        owed[d.requester] += uint256(d.fee) + d.rent;
        emit PinRejected(dealId, d.clusterId, reason);
    }

    /// Nobody confirmed within the window: the requester takes everything back.
    function refund(uint256 dealId) external {
        Deal storage d = _deal(dealId);
        if (msg.sender != d.requester) revert NotRequester();
        if (d.status != Status.Requested) revert WrongStatus(d.status);
        if (block.timestamp <= uint256(d.requestedAt) + CONFIRM_WINDOW) revert WindowOpen();
        d.status = Status.Refunded;
        owed[d.requester] += uint256(d.fee) + d.rent;
        emit PinRefunded(dealId, d.clusterId);
    }

    /// The requester stops the meter: the cluster keeps what it earned, the rest comes back.
    function cancel(uint256 dealId) external {
        Deal storage d = _deal(dealId);
        if (msg.sender != d.requester) revert NotRequester();
        if (d.status != Status.Active) revert WrongStatus(d.status);
        (uint256 toCluster, uint256 toRequester) = _stop(d, Status.Cancelled);
        emit PinCancelled(dealId, d.clusterId, toCluster, toRequester);
    }

    /// Abuse or legal takedown, by the cluster or by governance. Unearned money goes back.
    function takedown(uint256 dealId, string calldata reason) external {
        Deal storage d = _deal(dealId);
        if (msg.sender != owner && msg.sender != _clusters[d.clusterId].operator) revert NotOperator();
        if (d.status == Status.Requested) {
            d.status = Status.TakenDown;
            owed[d.requester] += uint256(d.fee) + d.rent;
        } else if (d.status == Status.Active) {
            _stop(d, Status.TakenDown);
        } else {
            revert WrongStatus(d.status);
        }
        emit PinTakenDown(dealId, d.clusterId, msg.sender, reason);
    }

    /// The cluster collects the rent earned so far on its active deals (credited to its payout address).
    function claim(uint256[] calldata dealIds) external returns (uint256 total) {
        if (dealIds.length == 0) return 0;
        uint256 clusterId = _deal(dealIds[0]).clusterId;
        for (uint256 i = 0; i < dealIds.length; i++) {
            Deal storage d = _deal(dealIds[i]);
            if (d.clusterId != clusterId) revert UnknownCluster(); // one cluster per call
            _onlyDealOperator(d);
            if (d.status != Status.Active) continue;
            uint256 earnedRent = _earnedRent(d, block.timestamp);
            total += earnedRent - d.rentPaid;
            d.rentPaid = uint128(earnedRent);
            if (block.timestamp >= d.end) {
                d.status = Status.Completed;
                emit PinCompleted(dealIds[i], d.clusterId);
            }
        }
        if (total > 0) {
            address payout = _clusters[clusterId].payout;
            owed[payout] += total;
            emit Claimed(payout, total);
        }
    }

    function withdraw() external nonReentrant {
        uint256 amount = owed[msg.sender];
        if (amount == 0) revert NothingOwed();
        owed[msg.sender] = 0; // effects before the interaction
        (bool ok,) = msg.sender.call{value: amount}("");
        if (!ok) revert TransferFailed();
        emit Withdrawn(msg.sender, amount);
    }

    // ================================================================== views
    function clusterCount() external view returns (uint256) {
        return _clusters.length;
    }

    function dealCount() external view returns (uint256) {
        return _deals.length;
    }

    function getCluster(uint256 clusterId) external view returns (Cluster memory) {
        return _cluster(clusterId);
    }

    function getDeal(uint256 dealId) external view returns (Deal memory) {
        return _deal(dealId);
    }

    /// Deal ids of one requester, so a wallet can list its deals without scanning logs.
    function dealsOf(address requester) external view returns (uint256[] memory) {
        return _dealsOf[requester];
    }

    /// Rent the cluster has earned so far, and what the requester would get back on cancel now.
    function earned(uint256 dealId) external view returns (uint256 earnedRent, uint256 refundable) {
        Deal storage d = _deal(dealId);
        if (d.status != Status.Active) return (d.rentPaid, 0);
        earnedRent = _earnedRent(d, block.timestamp);
        refundable = d.rent - earnedRent;
    }

    function domainSeparator() public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this)));
    }

    /// Who signed this attestation? (address(0) for a malformed signature)
    function recoverAttestor(
        string calldata cid,
        uint64 sizeBytes,
        bytes32 reportHash,
        uint64 validUntil,
        bytes calldata signature
    ) public view returns (address) {
        bytes32 structHash =
            keccak256(abi.encode(ATTESTATION_TYPEHASH, keccak256(bytes(cid)), sizeBytes, reportHash, validUntil));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash));
        if (signature.length != 65) return address(0);
        bytes32 r = bytes32(signature[0:32]);
        bytes32 s = bytes32(signature[32:64]);
        uint8 v = uint8(signature[64]);
        if (v < 27) v += 27;
        // Reject the high-s twin of every signature (EIP-2), so each signature has one form.
        if (uint256(s) > 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0) return address(0);
        if (v != 27 && v != 28) return address(0);
        return ecrecover(digest, v, r, s);
    }

    // ================================================================== internals
    function _cluster(uint256 clusterId) private view returns (Cluster storage) {
        if (clusterId >= _clusters.length) revert UnknownCluster();
        return _clusters[clusterId];
    }

    function _deal(uint256 dealId) private view returns (Deal storage) {
        if (dealId >= _deals.length) revert UnknownDeal();
        return _deals[dealId];
    }

    function _onlyDealOperator(Deal storage d) private view {
        if (msg.sender != _clusters[d.clusterId].operator) revert NotOperator();
    }

    /// Linear meter: rent x (elapsed / duration), capped at the end of the deal.
    function _earnedRent(Deal storage d, uint256 at) private view returns (uint256) {
        if (at >= d.end) return d.rent;
        if (at <= d.start) return 0;
        return uint256(d.rent) * (at - d.start) / (uint256(d.end) - d.start);
    }

    function _stop(Deal storage d, Status newStatus) private returns (uint256 toCluster, uint256 toRequester) {
        uint256 earnedRent = _earnedRent(d, block.timestamp);
        toCluster = earnedRent - d.rentPaid;
        toRequester = d.rent - earnedRent;
        d.rentPaid = uint128(earnedRent);
        d.status = newStatus;
        if (block.timestamp < d.end) d.end = uint64(block.timestamp);
        owed[_clusters[d.clusterId].payout] += toCluster;
        owed[d.requester] += toRequester;
    }
}

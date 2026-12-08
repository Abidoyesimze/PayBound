// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IdentityRegistry} from "./erc8004/IdentityRegistry.sol";
import {ReputationRegistry} from "./erc8004/ReputationRegistry.sol";

/// @notice EIP-3009 (USDC-style) signed transfers. tUSD8 on Aevum implements this.
/// @dev Interface and the gasless pattern below come from Aevum Starter Kit's Checkout.sol (MIT, PQA Labs).
interface IERC3009 {
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external;
}

/// @title PayBound: pay links for people, bounded budgets for AI agents
/// @notice Anyone can create an invoice ("pay link") in tUSD8 and anyone can pay it. A person can also fund a
///         *mandate* for an ERC-8004 registered agent: tUSD8 held here that the agent may spend only on invoices,
///         only within a per-payment cap, a daily cap, an expiry time and (optionally) an approved payee list. The contract, not
///         the agent, enforces those rules, so a confused or prompt-injected agent cannot overspend.
///
///         Reputation-bounded limits: after an agent pays an invoice, that invoice's payee may rate the agent once
///         (0-100). Each rating is published to the ERC-8004 Reputation Registry (tag "paybound"), so every review
///         is backed by a real payment. Ratings also move a trust score that scales the agent's caps, always
///         inside a ceiling the mandate owner chose:
///           fewer than MIN_RATINGS ratings  -> 100% of base caps (probation)
///           score >= 80                     -> maxBoostBps of base caps (owner-chosen, 100%..300%),
///                                              only when the payee allowlist is on
///           score >= 50                     -> 100%
///           score >= 25                     -> 50%
///           score <  25                     -> 0%: the agent is frozen until its owner steps in
/// @dev tUSD8 on Aevum has 6 decimals; amounts here are raw token units.
contract PayBound is ReentrancyGuard {
    using SafeERC20 for IERC20;

    // ------------------------------------------------------------------ types

    enum InvoiceStatus {
        None,
        Open,
        Paid,
        Cancelled
    }

    struct Invoice {
        address payee;
        uint64 expiresAt; // 0 = never
        InvoiceStatus status;
        bool rated;
        uint256 amount;
        bytes32 memoHash; // hash of the off-chain invoice text / file, so the agent can prove what it read
        address payer; // wallet that sent the funds (the agent's wallet for agent payments)
        uint64 paidAt;
        uint256 mandateId; // 0 when paid directly by a person
    }

    struct Mandate {
        address owner; // the person funding the agent; must own the ERC-8004 agent when opening
        uint64 day; // day index of `spentToday`
        uint64 validUntil; // the agent can't spend after this time (like a session key's validUntil)
        bool active;
        bool payeeAllowlist; // when true, only approved payees can be paid
        uint16 maxBoostBps; // ceiling for reputation boost, 10_000..30_000
        uint256 agentId; // ERC-8004 agent id
        uint256 balance;
        uint256 perPaymentCap;
        uint256 dailyCap;
        uint256 spentToday;
    }

    struct Trust {
        uint32 ratings;
        uint32 scoreX100; // exponential moving average of ratings, 0..10_000
    }

    /// @notice Why a payment would be refused; returned by `checkAgentPayment` and carried by `PaymentRefused`.
    enum Refusal {
        None,
        MandateInactive,
        NotAgentWallet,
        AgentOwnerChanged,
        InvoiceNotOpen,
        InvoiceExpired,
        PayeeNotApproved,
        OverPerPaymentCap,
        OverDailyCap,
        InsufficientBalance,
        AgentFrozen,
        MandateExpired
    }

    // ------------------------------------------------------------------ constants & storage

    uint16 public constant BPS = 10_000;
    uint16 public constant MAX_BOOST_BPS = 30_000;
    uint32 public constant MIN_RATINGS = 3;
    /// @dev New ratings carry 1/EMA_WEIGHT of the score, so a run of bad reviews bites within a few payments.
    uint32 public constant EMA_WEIGHT = 4;
    string public constant FEEDBACK_TAG = "paybound";

    IERC20 public immutable token;
    IdentityRegistry public immutable identity;
    ReputationRegistry public immutable reputation;

    uint256 public invoiceCount;
    uint256 public mandateCount;
    mapping(uint256 => Invoice) public invoices;
    mapping(uint256 => Mandate) public mandates;
    mapping(uint256 mandateId => mapping(address payee => bool)) public approvedPayee;
    mapping(uint256 agentId => Trust) public trust;

    // ------------------------------------------------------------------ events

    event InvoiceCreated(
        uint256 indexed invoiceId, address indexed payee, uint256 amount, uint64 expiresAt, bytes32 memoHash, string uri
    );
    event InvoiceCancelled(uint256 indexed invoiceId);
    event InvoicePaid(uint256 indexed invoiceId, address indexed payer, address indexed payee, uint256 amount);
    event AgentPaid(
        uint256 indexed invoiceId,
        uint256 indexed mandateId,
        uint256 indexed agentId,
        address payee,
        uint256 amount,
        bytes32 reasonHash
    );

    event MandateOpened(
        uint256 indexed mandateId,
        uint256 indexed agentId,
        address indexed owner,
        uint256 perPaymentCap,
        uint256 dailyCap,
        uint16 maxBoostBps,
        bool payeeAllowlist,
        uint64 validUntil
    );
    event MandateFunded(uint256 indexed mandateId, uint256 amount, uint256 balance);
    event MandateWithdrawn(uint256 indexed mandateId, uint256 amount, uint256 balance);
    event MandateLimitsUpdated(
        uint256 indexed mandateId, uint256 perPaymentCap, uint256 dailyCap, uint16 maxBoostBps, bool payeeAllowlist
    );
    event MandateStatus(uint256 indexed mandateId, bool active);
    event MandateExpiry(uint256 indexed mandateId, uint64 validUntil);
    event PayeeApproval(uint256 indexed mandateId, address indexed payee, bool approved);

    event AgentRated(
        uint256 indexed agentId, uint256 indexed invoiceId, address indexed payee, uint8 score, uint32 newScoreX100
    );

    // ------------------------------------------------------------------ errors

    error InvalidAmount();
    error InvalidExpiry();
    error InvalidLimits();
    error InvalidValidUntil();
    error NotPayee();
    error NotMandateOwner();
    error NotAgentOwner();
    error UnknownMandate();
    error InvoiceNotOpen();
    error InvoiceExpired();
    error PaymentRefused(Refusal reason);
    error NotAgentPayment();
    error AlreadyRated();
    error InvalidScore();
    error OwnerCannotRate();

    constructor(IERC20 token_, IdentityRegistry identity_, ReputationRegistry reputation_) {
        token = token_;
        identity = identity_;
        reputation = reputation_;
    }

    // ================================================================== invoices / pay links

    /// @notice Create a pay link for `amount` tUSD8 payable to the caller.
    /// @param expiresAt Unix time after which the invoice can no longer be paid (0 = never).
    /// @param memoHash keccak256 of the invoice document, so payers and agents can check what they are paying for.
    /// @param uri Where the invoice text/file lives (IPFS, https or data URI); emitted only.
    function createInvoice(uint256 amount, uint64 expiresAt, bytes32 memoHash, string calldata uri)
        external
        returns (uint256 invoiceId)
    {
        if (amount == 0) revert InvalidAmount();
        if (expiresAt != 0 && expiresAt <= block.timestamp) revert InvalidExpiry();
        invoiceId = ++invoiceCount;
        Invoice storage inv = invoices[invoiceId];
        inv.payee = msg.sender;
        inv.amount = amount;
        inv.expiresAt = expiresAt;
        inv.memoHash = memoHash;
        inv.status = InvoiceStatus.Open;
        emit InvoiceCreated(invoiceId, msg.sender, amount, expiresAt, memoHash, uri);
    }

    function cancelInvoice(uint256 invoiceId) external {
        Invoice storage inv = invoices[invoiceId];
        if (inv.payee != msg.sender) revert NotPayee();
        if (inv.status != InvoiceStatus.Open) revert InvoiceNotOpen();
        inv.status = InvoiceStatus.Cancelled;
        emit InvoiceCancelled(invoiceId);
    }

    /// @notice Pay an invoice from your own wallet (needs a tUSD8 allowance for this contract).
    function payInvoice(uint256 invoiceId) external nonReentrant {
        Invoice storage inv = _openInvoice(invoiceId);
        _markPaid(inv, 0);
        token.safeTransferFrom(msg.sender, inv.payee, inv.amount);
        emit InvoicePaid(invoiceId, msg.sender, inv.payee, inv.amount);
    }

    /// @notice Gasless pay link: `from` signs an EIP-3009 `ReceiveWithAuthorization` for the invoice amount and
    ///         anyone (the vendor, a relayer) submits it. The payer needs no tQDAY.
    /// @dev The signed nonce must be `authorizationNonce(invoiceId)` and `to` must be this contract, so a signature
    ///      pays exactly one invoice and can't be front-run into a plain transfer.
    function payInvoiceWithAuthorization(
        uint256 invoiceId,
        address from,
        uint256 validAfter,
        uint256 validBefore,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external nonReentrant {
        Invoice storage inv = _openInvoice(invoiceId);
        _markPaid(inv, 0);
        inv.payer = from;
        IERC3009(address(token)).receiveWithAuthorization(
            from, address(this), inv.amount, validAfter, validBefore, authorizationNonce(invoiceId), v, r, s
        );
        token.safeTransfer(inv.payee, inv.amount);
        emit InvoicePaid(invoiceId, from, inv.payee, inv.amount);
    }

    /// @notice The EIP-3009 nonce a payer signs to pay `invoiceId` gaslessly.
    function authorizationNonce(uint256 invoiceId) public view returns (bytes32) {
        return keccak256(abi.encode(address(this), invoiceId));
    }

    // ================================================================== mandates (agent budgets)

    /// @notice Fund a budget for an ERC-8004 agent you own. The agent acts through its registered `agentWallet`.
    /// @param deposit tUSD8 pulled from the caller now (may be 0 and funded later).
    /// @param payees Initial approved payees (used when `payeeAllowlist` is true).
    function openMandate(
        uint256 agentId,
        uint256 perPaymentCap,
        uint256 dailyCap,
        uint16 maxBoostBps,
        bool payeeAllowlist,
        uint64 validUntil,
        uint256 deposit,
        address[] calldata payees
    ) external nonReentrant returns (uint256 mandateId) {
        if (identity.ownerOf(agentId) != msg.sender) revert NotAgentOwner();
        _checkLimits(perPaymentCap, dailyCap, maxBoostBps);
        if (validUntil <= block.timestamp) revert InvalidValidUntil();

        mandateId = ++mandateCount;
        Mandate storage m = mandates[mandateId];
        m.owner = msg.sender;
        m.agentId = agentId;
        m.perPaymentCap = perPaymentCap;
        m.dailyCap = dailyCap;
        m.maxBoostBps = maxBoostBps;
        m.payeeAllowlist = payeeAllowlist;
        m.validUntil = validUntil;
        m.active = true;
        emit MandateOpened(
            mandateId, agentId, msg.sender, perPaymentCap, dailyCap, maxBoostBps, payeeAllowlist, validUntil
        );

        for (uint256 i; i < payees.length; ++i) {
            approvedPayee[mandateId][payees[i]] = true;
            emit PayeeApproval(mandateId, payees[i], true);
        }
        if (deposit != 0) _fund(m, mandateId, deposit);
    }

    function fundMandate(uint256 mandateId, uint256 amount) external nonReentrant {
        Mandate storage m = mandates[mandateId];
        if (m.owner == address(0)) revert UnknownMandate();
        if (amount == 0) revert InvalidAmount();
        _fund(m, mandateId, amount);
    }

    /// @notice Take unspent tUSD8 back. Works whether or not the mandate is paused.
    function withdrawMandate(uint256 mandateId, uint256 amount) external nonReentrant {
        Mandate storage m = _ownedMandate(mandateId);
        if (amount == 0 || amount > m.balance) revert InvalidAmount();
        m.balance -= amount;
        token.safeTransfer(msg.sender, amount);
        emit MandateWithdrawn(mandateId, amount, m.balance);
    }

    function setLimits(uint256 mandateId, uint256 perPaymentCap, uint256 dailyCap, uint16 maxBoostBps, bool payeeAllowlist)
        external
    {
        Mandate storage m = _ownedMandate(mandateId);
        _checkLimits(perPaymentCap, dailyCap, maxBoostBps);
        m.perPaymentCap = perPaymentCap;
        m.dailyCap = dailyCap;
        m.maxBoostBps = maxBoostBps;
        m.payeeAllowlist = payeeAllowlist;
        emit MandateLimitsUpdated(mandateId, perPaymentCap, dailyCap, maxBoostBps, payeeAllowlist);
    }

    function setPayee(uint256 mandateId, address payee, bool approved) external {
        _ownedMandate(mandateId);
        approvedPayee[mandateId][payee] = approved;
        emit PayeeApproval(mandateId, payee, approved);
    }

    /// @notice Extend or shorten how long the agent may spend. A time in the past ends the mandate now.
    function setValidUntil(uint256 mandateId, uint64 validUntil) external {
        _ownedMandate(mandateId).validUntil = validUntil;
        emit MandateExpiry(mandateId, validUntil);
    }

    /// @notice Kill switch: a paused mandate cannot pay anything until resumed.
    function setActive(uint256 mandateId, bool active) external {
        _ownedMandate(mandateId).active = active;
        emit MandateStatus(mandateId, active);
    }

    // ================================================================== agent payments

    /// @notice Called by the agent's ERC-8004 `agentWallet` to pay an invoice from a mandate.
    /// @param reasonHash keccak256 of the agent's written justification, kept off-chain and anchored here.
    function agentPay(uint256 mandateId, uint256 invoiceId, bytes32 reasonHash) external nonReentrant {
        Refusal r = checkAgentPayment(mandateId, invoiceId, msg.sender);
        if (r != Refusal.None) revert PaymentRefused(r);

        Mandate storage m = mandates[mandateId];
        Invoice storage inv = invoices[invoiceId];
        uint64 today = uint64(block.timestamp / 1 days);
        if (m.day != today) {
            m.day = today;
            m.spentToday = 0;
        }
        m.spentToday += inv.amount;
        m.balance -= inv.amount;
        _markPaid(inv, mandateId);

        token.safeTransfer(inv.payee, inv.amount);
        emit InvoicePaid(invoiceId, msg.sender, inv.payee, inv.amount);
        emit AgentPaid(invoiceId, mandateId, m.agentId, inv.payee, inv.amount, reasonHash);
    }

    /// @notice Dry run of `agentPay`: returns the reason it would be refused, or `Refusal.None`.
    ///         The agent calls this before paying, and the UI uses it to explain refusals.
    function checkAgentPayment(uint256 mandateId, uint256 invoiceId, address caller) public view returns (Refusal) {
        Mandate storage m = mandates[mandateId];
        if (!m.active) return Refusal.MandateInactive;
        if (block.timestamp > m.validUntil) return Refusal.MandateExpired;
        if (identity.ownerOf(m.agentId) != m.owner) return Refusal.AgentOwnerChanged;
        if (caller != identity.getAgentWallet(m.agentId)) return Refusal.NotAgentWallet;

        Invoice storage inv = invoices[invoiceId];
        if (inv.status != InvoiceStatus.Open) return Refusal.InvoiceNotOpen;
        if (inv.expiresAt != 0 && block.timestamp > inv.expiresAt) return Refusal.InvoiceExpired;
        if (m.payeeAllowlist && !approvedPayee[mandateId][inv.payee]) return Refusal.PayeeNotApproved;

        (uint256 perPayment, uint256 daily) = effectiveLimits(mandateId);
        if (daily == 0) return Refusal.AgentFrozen;
        if (inv.amount > perPayment) return Refusal.OverPerPaymentCap;
        uint256 spent = _spentToday(m);
        if (spent >= daily || inv.amount > daily - spent) return Refusal.OverDailyCap;
        if (inv.amount > m.balance) return Refusal.InsufficientBalance;
        return Refusal.None;
    }

    // ================================================================== reputation

    /// @notice The payee of an agent-paid invoice rates the agent once (0-100). Published to the ERC-8004
    ///         Reputation Registry and folded into the agent's trust score.
    function rateAgent(uint256 invoiceId, uint8 score, string calldata feedbackURI) external {
        Invoice storage inv = invoices[invoiceId];
        if (inv.payee != msg.sender) revert NotPayee();
        if (inv.mandateId == 0) revert NotAgentPayment();
        if (inv.rated) revert AlreadyRated();
        if (score > 100) revert InvalidScore();
        Mandate storage m = mandates[inv.mandateId];
        uint256 agentId = m.agentId;
        if (msg.sender == m.owner || identity.isOwnerOrOperator(agentId, msg.sender)) revert OwnerCannotRate();
        inv.rated = true;

        Trust storage t = trust[agentId];
        uint32 s = uint32(score) * 100;
        t.scoreX100 = t.ratings == 0 ? s : (t.scoreX100 * (EMA_WEIGHT - 1) + s) / EMA_WEIGHT;
        t.ratings += 1;
        emit AgentRated(agentId, invoiceId, msg.sender, score, t.scoreX100);

        reputation.giveFeedback(
            agentId,
            int128(uint128(score)),
            0,
            FEEDBACK_TAG,
            "invoice",
            "",
            feedbackURI,
            keccak256(abi.encode(block.chainid, address(this), invoiceId, msg.sender, inv.amount))
        );
    }

    /// @notice Multiplier (in bps) applied to a mandate's base caps, from the agent's trust score.
    function trustMultiplierBps(uint256 mandateId) public view returns (uint256) {
        Mandate storage m = mandates[mandateId];
        Trust storage t = trust[m.agentId];
        if (t.ratings < MIN_RATINGS) return BPS;
        // A boost needs the payee allowlist: otherwise the agent could pay a sock-puppet payee and be rated up.
        if (t.scoreX100 >= 8_000) return m.payeeAllowlist ? m.maxBoostBps : BPS;
        if (t.scoreX100 >= 5_000) return BPS;
        if (t.scoreX100 >= 2_500) return BPS / 2;
        return 0;
    }

    /// @notice Caps the agent can actually use right now, after the trust multiplier.
    function effectiveLimits(uint256 mandateId) public view returns (uint256 perPayment, uint256 daily) {
        Mandate storage m = mandates[mandateId];
        uint256 mult = trustMultiplierBps(mandateId);
        perPayment = m.perPaymentCap * mult / BPS;
        daily = m.dailyCap * mult / BPS;
    }

    /// @notice What the agent has spent today and can still spend today.
    function dailyRemaining(uint256 mandateId) external view returns (uint256 spent, uint256 remaining) {
        Mandate storage m = mandates[mandateId];
        (, uint256 daily) = effectiveLimits(mandateId);
        spent = _spentToday(m);
        remaining = daily > spent ? daily - spent : 0;
    }

    // ================================================================== internals

    function _openInvoice(uint256 invoiceId) internal view returns (Invoice storage inv) {
        inv = invoices[invoiceId];
        if (inv.status != InvoiceStatus.Open) revert InvoiceNotOpen();
        if (inv.expiresAt != 0 && block.timestamp > inv.expiresAt) revert InvoiceExpired();
    }

    function _markPaid(Invoice storage inv, uint256 mandateId) internal {
        inv.status = InvoiceStatus.Paid;
        inv.payer = msg.sender;
        inv.paidAt = uint64(block.timestamp);
        inv.mandateId = mandateId;
    }

    function _fund(Mandate storage m, uint256 mandateId, uint256 amount) internal {
        m.balance += amount;
        token.safeTransferFrom(msg.sender, address(this), amount);
        emit MandateFunded(mandateId, amount, m.balance);
    }

    function _ownedMandate(uint256 mandateId) internal view returns (Mandate storage m) {
        m = mandates[mandateId];
        if (m.owner == address(0)) revert UnknownMandate();
        if (m.owner != msg.sender) revert NotMandateOwner();
    }

    function _checkLimits(uint256 perPaymentCap, uint256 dailyCap, uint16 maxBoostBps) internal pure {
        if (perPaymentCap == 0 || dailyCap < perPaymentCap) revert InvalidLimits();
        if (maxBoostBps < BPS || maxBoostBps > MAX_BOOST_BPS) revert InvalidLimits();
    }

    function _spentToday(Mandate storage m) internal view returns (uint256) {
        return m.day == block.timestamp / 1 days ? m.spentToday : 0;
    }
}

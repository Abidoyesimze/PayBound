// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {PayBound} from "../src/PayBound.sol";
import {IdentityRegistry} from "../src/erc8004/IdentityRegistry.sol";
import {ReputationRegistry} from "../src/erc8004/ReputationRegistry.sol";
import {MockUSD8} from "../src/mocks/MockUSD8.sol";
import {Signing} from "./Signing.sol";

contract PayBoundTest is Test {
    uint256 constant USD = 1e6;

    MockUSD8 token;
    IdentityRegistry identity;
    ReputationRegistry reputation;
    PayBound pb;

    address owner = makeAddr("owner"); // person funding the agent
    address agentWallet;
    uint256 agentKey;
    address vendor = makeAddr("vendor"); // approved payee
    address stranger = makeAddr("stranger"); // unapproved payee
    address customer = makeAddr("customer");

    uint256 agentId;
    uint256 mandateId;

    function setUp() public {
        vm.warp(1_765_000_000);
        token = new MockUSD8();
        identity = new IdentityRegistry();
        reputation = new ReputationRegistry(identity);
        pb = new PayBound(token, identity, reputation);
        (agentWallet, agentKey) = makeAddrAndKey("agent");

        token.mint(owner, 1_000 * USD);
        token.mint(customer, 1_000 * USD);

        vm.startPrank(owner);
        agentId = identity.register("data:application/json;base64,e30=");
        _bindWallet(agentId, agentWallet, agentKey);
        token.approve(address(pb), type(uint256).max);
        address[] memory payees = new address[](1);
        payees[0] = vendor;
        // 50 per payment, 100 a day, boost up to 2x, allowlist on, 300 deposited
        mandateId = pb.openMandate(agentId, 50 * USD, 100 * USD, 20_000, true, uint64(block.timestamp + 30 days), 300 * USD, payees);
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ helpers

    function _bindWallet(uint256 id, address wallet, uint256 key) internal {
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 digest = identity.agentWalletDigest(id, wallet, deadline);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        identity.setAgentWallet(id, wallet, deadline, abi.encodePacked(r, s, v));
    }

    function _invoice(address payee, uint256 amount) internal returns (uint256 id) {
        vm.prank(payee);
        id = pb.createInvoice(amount, 0, keccak256("memo"), "ipfs://invoice");
    }

    function _agentPay(uint256 invoiceId) internal {
        vm.prank(agentWallet);
        pb.agentPay(mandateId, invoiceId, keccak256("reason"));
    }

    function _expectRefusal(uint256 invoiceId, PayBound.Refusal reason) internal {
        assertEq(uint8(pb.checkAgentPayment(mandateId, invoiceId, agentWallet)), uint8(reason));
        vm.expectRevert(abi.encodeWithSelector(PayBound.PaymentRefused.selector, reason));
        _agentPay(invoiceId);
    }

    function _payAndRate(uint8 score) internal {
        uint256 id = _invoice(vendor, 1 * USD);
        _agentPay(id);
        vm.prank(vendor);
        pb.rateAgent(id, score, "");
    }

    // ------------------------------------------------------------------ pay links

    function test_PersonPaysInvoice() public {
        uint256 id = _invoice(vendor, 25 * USD);
        vm.startPrank(customer);
        token.approve(address(pb), 25 * USD);
        pb.payInvoice(id);
        vm.stopPrank();
        assertEq(token.balanceOf(vendor), 25 * USD);
        (,, PayBound.InvoiceStatus status,,,, address payer,, uint256 mId) = pb.invoices(id);
        assertEq(uint8(status), uint8(PayBound.InvoiceStatus.Paid));
        assertEq(payer, customer);
        assertEq(mId, 0);

        vm.prank(customer);
        vm.expectRevert(PayBound.InvoiceNotOpen.selector);
        pb.payInvoice(id);
    }

    function test_GaslessPayLink() public {
        (address payer, uint256 payerKey) = makeAddrAndKey("payer");
        token.mint(payer, 30 * USD);
        uint256 id = _invoice(vendor, 25 * USD);
        uint256 deadline = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = Signing.signReceive(
            vm,
            payerKey,
            token.DOMAIN_SEPARATOR(),
            Signing.Auth(payer, address(pb), 25 * USD, 0, deadline, pb.authorizationNonce(id))
        );

        vm.prank(makeAddr("relayer")); // the payer holds no gas token
        pb.payInvoiceWithAuthorization(id, payer, 0, deadline, v, r, s);
        assertEq(token.balanceOf(vendor), 25 * USD);
        (,,,,,, address recordedPayer,,) = pb.invoices(id);
        assertEq(recordedPayer, payer);

        // the same signature can't pay a second invoice: the nonce is bound to the invoice id
        uint256 id2 = _invoice(vendor, 25 * USD);
        vm.expectRevert();
        pb.payInvoiceWithAuthorization(id2, payer, 0, deadline, v, r, s);
    }

    function test_GaslessPayLinkRejectsWrongAmount() public {
        (address payer, uint256 payerKey) = makeAddrAndKey("payer");
        token.mint(payer, 30 * USD);
        uint256 id = _invoice(vendor, 25 * USD);
        uint256 deadline = block.timestamp + 1 hours;
        // signs for less than the invoice amount
        (uint8 v, bytes32 r, bytes32 s) = Signing.signReceive(
            vm, payerKey, token.DOMAIN_SEPARATOR(), Signing.Auth(payer, address(pb), 1, 0, deadline, pb.authorizationNonce(id))
        );
        vm.expectRevert(MockUSD8.InvalidSignature.selector);
        pb.payInvoiceWithAuthorization(id, payer, 0, deadline, v, r, s);
    }

    function test_CancelAndExpiry() public {
        uint256 id = _invoice(vendor, 10 * USD);
        vm.prank(stranger);
        vm.expectRevert(PayBound.NotPayee.selector);
        pb.cancelInvoice(id);
        vm.prank(vendor);
        pb.cancelInvoice(id);
        _expectRefusal(id, PayBound.Refusal.InvoiceNotOpen);

        vm.prank(vendor);
        uint256 id2 = pb.createInvoice(10 * USD, uint64(block.timestamp + 1 days), bytes32(0), "");
        vm.warp(block.timestamp + 1 days + 1);
        _expectRefusal(id2, PayBound.Refusal.InvoiceExpired);
    }

    function test_RejectsBadInvoiceInputs() public {
        vm.startPrank(vendor);
        vm.expectRevert(PayBound.InvalidAmount.selector);
        pb.createInvoice(0, 0, bytes32(0), "");
        vm.expectRevert(PayBound.InvalidExpiry.selector);
        pb.createInvoice(1, uint64(block.timestamp), bytes32(0), "");
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ mandates

    function test_OnlyAgentOwnerCanOpenMandate() public {
        vm.prank(stranger);
        vm.expectRevert(PayBound.NotAgentOwner.selector);
        pb.openMandate(agentId, 1, 1, 10_000, false, uint64(block.timestamp + 1 days), 0, new address[](0));
    }

    function test_RejectsBadLimits() public {
        vm.startPrank(owner);
        vm.expectRevert(PayBound.InvalidLimits.selector);
        pb.openMandate(agentId, 0, 1, 10_000, false, uint64(block.timestamp + 1 days), 0, new address[](0));
        vm.expectRevert(PayBound.InvalidLimits.selector);
        pb.openMandate(agentId, 2, 1, 10_000, false, uint64(block.timestamp + 1 days), 0, new address[](0));
        vm.expectRevert(PayBound.InvalidLimits.selector);
        pb.openMandate(agentId, 1, 1, 30_001, false, uint64(block.timestamp + 1 days), 0, new address[](0));
        vm.stopPrank();
    }

    function test_OwnerControls() public {
        vm.prank(stranger);
        vm.expectRevert(PayBound.NotMandateOwner.selector);
        pb.withdrawMandate(mandateId, 1);

        vm.prank(owner);
        pb.withdrawMandate(mandateId, 100 * USD);
        (,,,,,,, uint256 balance,,,) = pb.mandates(mandateId);
        assertEq(balance, 200 * USD);
        assertEq(token.balanceOf(owner), 800 * USD);

        vm.prank(owner);
        vm.expectRevert(PayBound.InvalidAmount.selector);
        pb.withdrawMandate(mandateId, 201 * USD);
    }

    // ------------------------------------------------------------------ agent payments

    function test_AgentPaysWithinLimits() public {
        uint256 id = _invoice(vendor, 40 * USD);
        vm.expectEmit(address(pb));
        emit PayBound.AgentPaid(id, mandateId, agentId, vendor, 40 * USD, keccak256("reason"));
        _agentPay(id);
        assertEq(token.balanceOf(vendor), 40 * USD);
        (,,,,,,, uint256 balance,,,) = pb.mandates(mandateId);
        assertEq(balance, 260 * USD);
        (uint256 spent, uint256 remaining) = pb.dailyRemaining(mandateId);
        assertEq(spent, 40 * USD);
        assertEq(remaining, 60 * USD);
    }

    function test_RefusesNonAgentCaller() public {
        uint256 id = _invoice(vendor, 10 * USD);
        assertEq(uint8(pb.checkAgentPayment(mandateId, id, stranger)), uint8(PayBound.Refusal.NotAgentWallet));
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(PayBound.PaymentRefused.selector, PayBound.Refusal.NotAgentWallet));
        pb.agentPay(mandateId, id, bytes32(0));
        // the owner is not the agent wallet either, once a separate wallet is bound
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(PayBound.PaymentRefused.selector, PayBound.Refusal.NotAgentWallet));
        pb.agentPay(mandateId, id, bytes32(0));
    }

    function test_RefusesOverPerPaymentCap() public {
        _expectRefusal(_invoice(vendor, 50 * USD + 1), PayBound.Refusal.OverPerPaymentCap);
    }

    function test_RefusesUnapprovedPayee() public {
        _expectRefusal(_invoice(stranger, 1 * USD), PayBound.Refusal.PayeeNotApproved);
        vm.prank(owner);
        pb.setPayee(mandateId, stranger, true);
        _agentPay(_invoice(stranger, 1 * USD));
    }

    function test_DailyCapAndRollover() public {
        _agentPay(_invoice(vendor, 50 * USD));
        _agentPay(_invoice(vendor, 45 * USD));
        uint256 id = _invoice(vendor, 6 * USD);
        _expectRefusal(id, PayBound.Refusal.OverDailyCap);
        vm.warp(block.timestamp + 1 days);
        _agentPay(id);
    }

    function test_MandateExpiry() public {
        uint256 id = _invoice(vendor, 1 * USD);
        vm.warp(block.timestamp + 30 days + 1);
        _expectRefusal(id, PayBound.Refusal.MandateExpired);
        vm.prank(owner);
        pb.setValidUntil(mandateId, uint64(block.timestamp + 1 days));
        _agentPay(id);

        // owner can still withdraw from an expired mandate
        vm.prank(owner);
        pb.setValidUntil(mandateId, 0);
        vm.prank(owner);
        pb.withdrawMandate(mandateId, 10 * USD);
    }

    function test_OpenMandateNeedsFutureExpiry() public {
        vm.prank(owner);
        vm.expectRevert(PayBound.InvalidValidUntil.selector);
        pb.openMandate(agentId, 1, 1, 10_000, false, uint64(block.timestamp), 0, new address[](0));
    }

    function test_KillSwitch() public {
        uint256 id = _invoice(vendor, 1 * USD);
        vm.prank(owner);
        pb.setActive(mandateId, false);
        _expectRefusal(id, PayBound.Refusal.MandateInactive);
        vm.prank(owner);
        pb.setActive(mandateId, true);
        _agentPay(id);
    }

    function test_RefusesWhenBalanceLow() public {
        vm.prank(owner);
        pb.withdrawMandate(mandateId, 290 * USD);
        _expectRefusal(_invoice(vendor, 11 * USD), PayBound.Refusal.InsufficientBalance);
    }

    function test_AgentTransferStopsSpending() public {
        uint256 id = _invoice(vendor, 1 * USD);
        vm.prank(owner);
        identity.transferFrom(owner, stranger, agentId);
        assertEq(identity.getAgentWallet(agentId), address(0));
        _expectRefusal(id, PayBound.Refusal.AgentOwnerChanged);
    }

    function test_AgentWalletNeedsWalletSignature() public {
        (address other, uint256 otherKey) = makeAddrAndKey("other");
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 digest = identity.agentWalletDigest(agentId, other, deadline);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(agentKey, digest); // signed by the wrong key
        vm.prank(owner);
        vm.expectRevert(IdentityRegistry.InvalidWalletSignature.selector);
        identity.setAgentWallet(agentId, other, deadline, abi.encodePacked(r, s, v));

        vm.startPrank(owner);
        _bindWallet(agentId, other, otherKey);
        vm.stopPrank();
        assertEq(identity.getAgentWallet(agentId), other);
        // the old wallet can no longer spend
        _expectRefusal(_invoice(vendor, 1 * USD), PayBound.Refusal.NotAgentWallet);
    }

    // ------------------------------------------------------------------ reputation

    function test_RatingRules() public {
        uint256 personPaid = _invoice(vendor, 1 * USD);
        vm.startPrank(customer);
        token.approve(address(pb), 1 * USD);
        pb.payInvoice(personPaid);
        vm.stopPrank();
        vm.prank(vendor);
        vm.expectRevert(PayBound.NotAgentPayment.selector);
        pb.rateAgent(personPaid, 90, "");

        uint256 id = _invoice(vendor, 1 * USD);
        _agentPay(id);
        vm.prank(stranger);
        vm.expectRevert(PayBound.NotPayee.selector);
        pb.rateAgent(id, 90, "");
        vm.prank(vendor);
        vm.expectRevert(PayBound.InvalidScore.selector);
        pb.rateAgent(id, 101, "");
        vm.prank(vendor);
        pb.rateAgent(id, 90, "");
        vm.prank(vendor);
        vm.expectRevert(PayBound.AlreadyRated.selector);
        pb.rateAgent(id, 90, "");
    }

    function test_OwnerCannotRateOwnAgent() public {
        vm.prank(owner);
        pb.setPayee(mandateId, owner, true);
        uint256 id = _invoice(owner, 1 * USD);
        _agentPay(id);
        vm.prank(owner);
        vm.expectRevert(PayBound.OwnerCannotRate.selector);
        pb.rateAgent(id, 100, "");
    }

    function test_FeedbackLandsInErc8004Registry() public {
        _payAndRate(80);
        _payAndRate(100);
        address[] memory clients = new address[](1);
        clients[0] = address(pb);
        (uint64 count, int128 avg, uint8 decimals) = reputation.getSummary(agentId, clients, "paybound", "");
        assertEq(count, 2);
        assertEq(decimals, 18);
        assertEq(avg, 90e18);
        assertEq(reputation.getClients(agentId)[0], address(pb));
    }

    function test_GoodReputationRaisesLimitsWithinCeiling() public {
        _payAndRate(95);
        _payAndRate(95);
        (uint256 perPayment, uint256 daily) = pb.effectiveLimits(mandateId);
        assertEq(perPayment, 50 * USD, "probation until MIN_RATINGS");
        _payAndRate(95);
        (perPayment, daily) = pb.effectiveLimits(mandateId);
        assertEq(perPayment, 100 * USD);
        assertEq(daily, 200 * USD);
        _agentPay(_invoice(vendor, 90 * USD)); // above base cap, allowed by boost
    }

    function test_NoBoostWithoutAllowlist() public {
        vm.prank(owner);
        pb.setLimits(mandateId, 50 * USD, 100 * USD, 20_000, false);
        for (uint256 i; i < 3; ++i) _payAndRate(100);
        (uint256 perPayment,) = pb.effectiveLimits(mandateId);
        assertEq(perPayment, 50 * USD);
    }

    function test_BadReputationShrinksThenFreezes() public {
        for (uint256 i; i < 3; ++i) _payAndRate(30);
        (uint256 perPayment,) = pb.effectiveLimits(mandateId);
        assertEq(perPayment, 25 * USD, "halved");
        _expectRefusal(_invoice(vendor, 26 * USD), PayBound.Refusal.OverPerPaymentCap);

        _payAndRate(0); // EMA: (30*3 + 0) / 4 = 22.5 -> below 25
        assertEq(pb.trustMultiplierBps(mandateId), 0);
        _expectRefusal(_invoice(vendor, 1), PayBound.Refusal.AgentFrozen);
    }

    // ------------------------------------------------------------------ invariant-style fuzz

    /// @dev Whatever invoices the agent is handed, it never moves more than the daily cap in one day,
    ///      never more than the per-payment cap at once, and never pays an unapproved payee.
    function testFuzz_AgentNeverExceedsLimits(uint256[8] memory amounts, bool[8] memory toStranger) public {
        uint256 paidToday;
        for (uint256 i; i < 8; ++i) {
            uint256 amount = bound(amounts[i], 1, 120 * USD);
            address payee = toStranger[i] ? stranger : vendor;
            uint256 id = _invoice(payee, amount);
            vm.prank(agentWallet);
            try pb.agentPay(mandateId, id, bytes32(0)) {
                paidToday += amount;
                assertLe(amount, 50 * USD);
                assertEq(payee, vendor);
            } catch {}
        }
        assertLe(paidToday, 100 * USD);
        assertEq(token.balanceOf(stranger), 0);
        assertEq(token.balanceOf(vendor), paidToday);
    }
}

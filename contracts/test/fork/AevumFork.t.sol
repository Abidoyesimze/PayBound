// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Based on Aevum Starter Kit's AevumFork.t.sol (MIT, PQA Labs).

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {PayBound} from "../../src/PayBound.sol";
import {IdentityRegistry} from "../../src/erc8004/IdentityRegistry.sol";
import {ReputationRegistry} from "../../src/erc8004/ReputationRegistry.sol";
import {Signing} from "../Signing.sol";

interface ITUSD8 is IERC20 {
    function DOMAIN_SEPARATOR() external view returns (bytes32);
    function authorizationState(address, bytes32) external view returns (bool);
}

/// @notice Runs PayBound against the REAL tUSD8 on a local fork of Aevum testnet. No funds needed:
///         `deal` writes balances into the fork only.
///         Run with: make test-fork
contract AevumForkTest is Test {
    ITUSD8 constant TUSD8 = ITUSD8(0x456569838f1d43009A91ebA4263147Afd7233483);

    IdentityRegistry identity;
    ReputationRegistry reputation;
    PayBound pb;
    address vendor = makeAddr("vendor");

    function setUp() public {
        assertEq(block.chainid, 44005, "run with --fork-url aevum");
        identity = new IdentityRegistry();
        reputation = new ReputationRegistry(identity);
        pb = new PayBound(TUSD8, identity, reputation);
    }

    function test_realTusd8_gaslessPayLink() public {
        (address payer, uint256 key) = makeAddrAndKey("payer");
        deal(address(TUSD8), payer, 10e6);
        vm.prank(vendor);
        uint256 id = pb.createInvoice(5e6, 0, keccak256("fork invoice"), "");

        uint256 deadline = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = Signing.signReceive(
            vm, key, TUSD8.DOMAIN_SEPARATOR(), Signing.Auth(payer, address(pb), 5e6, 0, deadline, pb.authorizationNonce(id))
        );
        vm.prank(makeAddr("relayer"));
        pb.payInvoiceWithAuthorization(id, payer, 0, deadline, v, r, s);

        assertEq(TUSD8.balanceOf(vendor), 5e6);
        assertEq(TUSD8.balanceOf(payer), 5e6);
        assertTrue(TUSD8.authorizationState(payer, pb.authorizationNonce(id)));
    }

    function test_realTusd8_agentMandate() public {
        address owner = makeAddr("owner");
        (address agentWallet, uint256 agentKey) = makeAddrAndKey("agent");
        deal(address(TUSD8), owner, 100e6);

        vm.startPrank(owner);
        uint256 agentId = identity.register("");
        uint256 deadline = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(agentKey, identity.agentWalletDigest(agentId, agentWallet, deadline));
        identity.setAgentWallet(agentId, agentWallet, deadline, abi.encodePacked(r, s, v));
        TUSD8.approve(address(pb), 50e6);
        address[] memory payees = new address[](1);
        payees[0] = vendor;
        uint256 mandateId = pb.openMandate(agentId, 10e6, 20e6, 15_000, true, uint64(block.timestamp + 1 days), 50e6, payees);
        vm.stopPrank();

        vm.prank(vendor);
        uint256 ok = pb.createInvoice(8e6, 0, bytes32(0), "");
        vm.prank(vendor);
        uint256 tooBig = pb.createInvoice(11e6, 0, bytes32(0), "");

        vm.startPrank(agentWallet);
        pb.agentPay(mandateId, ok, keccak256("within limits"));
        vm.expectRevert(abi.encodeWithSelector(PayBound.PaymentRefused.selector, PayBound.Refusal.OverPerPaymentCap));
        pb.agentPay(mandateId, tooBig, bytes32(0));
        vm.stopPrank();

        assertEq(TUSD8.balanceOf(vendor), 8e6);
        assertEq(TUSD8.balanceOf(address(pb)), 42e6);
    }
}

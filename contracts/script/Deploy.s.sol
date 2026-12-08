// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Adapted from Aevum Starter Kit's Deploy.s.sol (MIT, PQA Labs): same token selection and local-chain rules.

import {Script, console} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {PayBound} from "../src/PayBound.sol";
import {IdentityRegistry} from "../src/erc8004/IdentityRegistry.sol";
import {ReputationRegistry} from "../src/erc8004/ReputationRegistry.sol";
import {MockUSD8} from "../src/mocks/MockUSD8.sol";

/// @notice Deploys the ERC-8004 registries and PayBound, then writes deployments/<chainId>.json.
///   - Aevum testnet and `make fork`: uses the real tUSD8.
///   - `make anvil` (chain 31337) only: deploys MockUSD8 first and mints 1,000 to the deployer.
///   - Anywhere else it stops, rather than deploy a token anyone can mint.
///
///   make deploy-local                         # anvil on 127.0.0.1:8545
///   make deploy-aevum ACCOUNT=deployer        # keystore made with `cast wallet import`
contract Deploy is Script {
    address constant AEVUM_TUSD8 = 0x456569838f1d43009A91ebA4263147Afd7233483;
    uint256 constant ANVIL_CHAIN = 31337;

    function run() external returns (PayBound payBound) {
        vm.startBroadcast();
        (, address deployer,) = vm.readCallers();

        address token;
        if (AEVUM_TUSD8.code.length > 0) {
            token = AEVUM_TUSD8;
        } else {
            require(block.chainid == ANVIL_CHAIN, "tUSD8 not found on this chain. Check the RPC (Aevum testnet is 44005).");
            MockUSD8 mock = new MockUSD8();
            mock.mint(deployer, 1_000e6);
            token = address(mock);
        }
        IdentityRegistry identity = new IdentityRegistry();
        ReputationRegistry reputation = new ReputationRegistry(identity);
        payBound = new PayBound(IERC20(token), identity, reputation);
        vm.stopBroadcast();

        console.log("chainId           ", block.chainid);
        console.log("token             ", token);
        console.log("IdentityRegistry  ", address(identity));
        console.log("ReputationRegistry", address(reputation));
        console.log("PayBound          ", address(payBound));

        string memory key = "deployment";
        vm.serializeUint(key, "chainId", block.chainid);
        vm.serializeUint(key, "deployedAtBlock", block.number);
        vm.serializeAddress(key, "tUSD8", token);
        vm.serializeAddress(key, "identityRegistry", address(identity));
        vm.serializeAddress(key, "reputationRegistry", address(reputation));
        string memory json = vm.serializeAddress(key, "payBound", address(payBound));
        vm.writeJson(json, string.concat("deployments/", vm.toString(block.chainid), ".json"));
    }
}

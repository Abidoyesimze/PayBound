// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {ERC721URIStorage} from "@openzeppelin/contracts/token/ERC721/extensions/ERC721URIStorage.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";

/// @title IdentityRegistry
/// @notice ERC-8004 (Draft, "Trustless Agents") Identity Registry: every agent is an ERC-721 token whose
///         URI points at its registration file. Follows the interface in the EIP; deployed by PayBound because
///         QDay has not opened an official registry on Aevum testnet for this challenge.
/// @dev The reserved `agentWallet` key is the address allowed to act for the agent. It starts as the owner,
///      can only be changed with a signature from the new wallet (EIP-712 for EOAs, ERC-1271 for contracts),
///      and is cleared whenever the agent token changes hands.
contract IdentityRegistry is ERC721URIStorage, EIP712 {
    struct MetadataEntry {
        string metadataKey;
        bytes metadataValue;
    }

    event Registered(uint256 indexed agentId, string agentURI, address indexed owner);
    event MetadataSet(uint256 indexed agentId, string indexed indexedMetadataKey, string metadataKey, bytes metadataValue);
    event URIUpdated(uint256 indexed agentId, string newURI, address indexed updatedBy);

    error NotAgentOwnerOrOperator();
    error ReservedMetadataKey();
    error SignatureExpired();
    error InvalidWalletSignature();

    bytes32 private constant AGENT_WALLET_KEY_HASH = keccak256("agentWallet");
    bytes32 public constant SET_AGENT_WALLET_TYPEHASH =
        keccak256("SetAgentWallet(uint256 agentId,address newWallet,uint256 deadline,uint256 nonce)");

    uint256 private _nextId = 1;
    mapping(uint256 agentId => mapping(string key => bytes value)) private _metadata;
    mapping(uint256 agentId => address wallet) private _agentWallet;
    /// @notice Replay protection for setAgentWallet signatures, per agent.
    mapping(uint256 agentId => uint256) public walletNonces;

    constructor() ERC721("ERC-8004 Agent Identity", "AGENT") EIP712("ERC8004IdentityRegistry", "1") {}

    // ---------------------------------------------------------------- registration

    function register(string memory agentURI, MetadataEntry[] calldata metadata) public returns (uint256 agentId) {
        agentId = _register(agentURI);
        for (uint256 i; i < metadata.length; ++i) {
            _setMetadata(agentId, metadata[i].metadataKey, metadata[i].metadataValue);
        }
    }

    function register(string memory agentURI) external returns (uint256 agentId) {
        agentId = _register(agentURI);
    }

    function register() external returns (uint256 agentId) {
        agentId = _register("");
    }

    function setAgentURI(uint256 agentId, string calldata newURI) external {
        _requireOwnerOrOperator(agentId);
        _setTokenURI(agentId, newURI);
        emit URIUpdated(agentId, newURI, msg.sender);
    }

    // ---------------------------------------------------------------- metadata

    function getMetadata(uint256 agentId, string memory metadataKey) external view returns (bytes memory) {
        if (keccak256(bytes(metadataKey)) == AGENT_WALLET_KEY_HASH) return abi.encodePacked(getAgentWallet(agentId));
        return _metadata[agentId][metadataKey];
    }

    function setMetadata(uint256 agentId, string memory metadataKey, bytes memory metadataValue) external {
        _requireOwnerOrOperator(agentId);
        _setMetadata(agentId, metadataKey, metadataValue);
    }

    // ---------------------------------------------------------------- agent wallet

    /// @notice Points the agent at a new operating wallet. `signature` must come from `newWallet`, proving
    ///         the wallet agreed to act for this agent.
    function setAgentWallet(uint256 agentId, address newWallet, uint256 deadline, bytes calldata signature) external {
        _requireOwnerOrOperator(agentId);
        if (block.timestamp > deadline) revert SignatureExpired();
        uint256 nonce = walletNonces[agentId]++;
        bytes32 digest =
            _hashTypedDataV4(keccak256(abi.encode(SET_AGENT_WALLET_TYPEHASH, agentId, newWallet, deadline, nonce)));
        if (!SignatureChecker.isValidSignatureNow(newWallet, digest, signature)) revert InvalidWalletSignature();
        _setAgentWallet(agentId, newWallet);
    }

    function unsetAgentWallet(uint256 agentId) external {
        _requireOwnerOrOperator(agentId);
        _setAgentWallet(agentId, address(0));
    }

    /// @notice The address allowed to act for `agentId` (address(0) if unset). Reverts if the agent does not exist.
    function getAgentWallet(uint256 agentId) public view returns (address) {
        _requireOwned(agentId);
        return _agentWallet[agentId];
    }

    /// @notice Digest a wallet signs to accept `setAgentWallet`; exposed for scripts and front-ends.
    function agentWalletDigest(uint256 agentId, address newWallet, uint256 deadline) external view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(abi.encode(SET_AGENT_WALLET_TYPEHASH, agentId, newWallet, deadline, walletNonces[agentId]))
        );
    }

    function totalAgents() external view returns (uint256) {
        return _nextId - 1;
    }

    /// @notice True when `account` is the owner of `agentId` or approved to manage it.
    function isOwnerOrOperator(uint256 agentId, address account) public view returns (bool) {
        address owner = _requireOwned(agentId);
        return account == owner || isApprovedForAll(owner, account) || getApproved(agentId) == account;
    }

    // ---------------------------------------------------------------- internals

    function _register(string memory agentURI) internal returns (uint256 agentId) {
        agentId = _nextId++;
        _safeMint(msg.sender, agentId);
        if (bytes(agentURI).length != 0) _setTokenURI(agentId, agentURI);
        _setAgentWallet(agentId, msg.sender);
        emit Registered(agentId, agentURI, msg.sender);
    }

    function _setMetadata(uint256 agentId, string memory key, bytes memory value) internal {
        if (keccak256(bytes(key)) == AGENT_WALLET_KEY_HASH) revert ReservedMetadataKey();
        _metadata[agentId][key] = value;
        emit MetadataSet(agentId, key, key, value);
    }

    function _setAgentWallet(uint256 agentId, address wallet) internal {
        _agentWallet[agentId] = wallet;
        emit MetadataSet(agentId, "agentWallet", "agentWallet", abi.encodePacked(wallet));
    }

    function _requireOwnerOrOperator(uint256 agentId) internal view {
        if (!isOwnerOrOperator(agentId, msg.sender)) revert NotAgentOwnerOrOperator();
    }

    /// @dev Clear the operating wallet on every transfer (not on mint), as the EIP requires.
    function _update(address to, uint256 tokenId, address auth) internal override returns (address from) {
        from = super._update(to, tokenId, auth);
        if (from != address(0) && to != from) _setAgentWallet(tokenId, address(0));
    }
}

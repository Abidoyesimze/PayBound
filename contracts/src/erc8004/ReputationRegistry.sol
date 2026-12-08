// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {IdentityRegistry} from "./IdentityRegistry.sol";

/// @title ReputationRegistry
/// @notice ERC-8004 (Draft) Reputation Registry: any client may leave feedback about an agent, except the
///         agent's own owner or operators. Feedback is a signed fixed-point value plus optional tags and a URI.
///         Follows the EIP interface; the EIP's proxy-style `initialize` is replaced by a constructor.
contract ReputationRegistry {
    struct Feedback {
        int128 value;
        uint8 valueDecimals;
        bool isRevoked;
        string tag1;
        string tag2;
    }

    event NewFeedback(
        uint256 indexed agentId,
        address indexed clientAddress,
        uint64 feedbackIndex,
        int128 value,
        uint8 valueDecimals,
        string indexed indexedTag1,
        string tag1,
        string tag2,
        string endpoint,
        string feedbackURI,
        bytes32 feedbackHash
    );
    event FeedbackRevoked(uint256 indexed agentId, address indexed clientAddress, uint64 indexed feedbackIndex);
    event ResponseAppended(
        uint256 indexed agentId,
        address indexed clientAddress,
        uint64 feedbackIndex,
        address indexed responder,
        string responseURI,
        bytes32 responseHash
    );

    error SelfFeedback();
    error InvalidDecimals();
    error FeedbackNotFound();
    error EmptyClientList();

    IdentityRegistry private immutable _identity;

    // agentId => client => feedback, indexed from 1 (index 0 means "none")
    mapping(uint256 => mapping(address => Feedback[])) private _feedback;
    mapping(uint256 => address[]) private _clients;
    mapping(uint256 => mapping(address => bool)) private _isClient;
    mapping(uint256 => mapping(address => mapping(uint64 => mapping(address => uint64)))) private _responseCount;

    constructor(IdentityRegistry identityRegistry_) {
        _identity = identityRegistry_;
    }

    function getIdentityRegistry() external view returns (address identityRegistry) {
        return address(_identity);
    }

    function giveFeedback(
        uint256 agentId,
        int128 value,
        uint8 valueDecimals,
        string calldata tag1,
        string calldata tag2,
        string calldata endpoint,
        string calldata feedbackURI,
        bytes32 feedbackHash
    ) external {
        // Also reverts if the agent does not exist.
        if (_identity.isOwnerOrOperator(agentId, msg.sender)) revert SelfFeedback();
        if (valueDecimals > 18) revert InvalidDecimals();

        if (!_isClient[agentId][msg.sender]) {
            _isClient[agentId][msg.sender] = true;
            _clients[agentId].push(msg.sender);
        }
        _feedback[agentId][msg.sender].push(Feedback(value, valueDecimals, false, tag1, tag2));
        uint64 index = uint64(_feedback[agentId][msg.sender].length);

        emit NewFeedback(
            agentId, msg.sender, index, value, valueDecimals, tag1, tag1, tag2, endpoint, feedbackURI, feedbackHash
        );
    }

    function revokeFeedback(uint256 agentId, uint64 feedbackIndex) external {
        _get(agentId, msg.sender, feedbackIndex).isRevoked = true;
        emit FeedbackRevoked(agentId, msg.sender, feedbackIndex);
    }

    function appendResponse(
        uint256 agentId,
        address clientAddress,
        uint64 feedbackIndex,
        string calldata responseURI,
        bytes32 responseHash
    ) external {
        _get(agentId, clientAddress, feedbackIndex);
        _responseCount[agentId][clientAddress][feedbackIndex][msg.sender]++;
        emit ResponseAppended(agentId, clientAddress, feedbackIndex, msg.sender, responseURI, responseHash);
    }

    // ---------------------------------------------------------------- reads

    /// @notice Count and average of non-revoked feedback from `clientAddresses`, optionally filtered by tags
    ///         (empty tag = no filter). Values are normalised to 18 decimals before averaging.
    function getSummary(uint256 agentId, address[] calldata clientAddresses, string calldata tag1, string calldata tag2)
        external
        view
        returns (uint64 count, int128 summaryValue, uint8 summaryValueDecimals)
    {
        if (clientAddresses.length == 0) revert EmptyClientList();
        bytes32 t1 = keccak256(bytes(tag1));
        bytes32 t2 = keccak256(bytes(tag2));
        bool f1 = bytes(tag1).length != 0;
        bool f2 = bytes(tag2).length != 0;
        int256 sum;
        for (uint256 c; c < clientAddresses.length; ++c) {
            Feedback[] storage list = _feedback[agentId][clientAddresses[c]];
            for (uint256 i; i < list.length; ++i) {
                Feedback storage fb = list[i];
                if (fb.isRevoked) continue;
                if (f1 && keccak256(bytes(fb.tag1)) != t1) continue;
                if (f2 && keccak256(bytes(fb.tag2)) != t2) continue;
                sum += int256(fb.value) * int256(10 ** (18 - fb.valueDecimals));
                ++count;
            }
        }
        if (count != 0) summaryValue = SafeCast.toInt128(sum / int256(uint256(count)));
        summaryValueDecimals = 18;
    }

    function readFeedback(uint256 agentId, address clientAddress, uint64 feedbackIndex)
        external
        view
        returns (int128 value, uint8 valueDecimals, string memory tag1, string memory tag2, bool isRevoked)
    {
        Feedback storage fb = _get(agentId, clientAddress, feedbackIndex);
        return (fb.value, fb.valueDecimals, fb.tag1, fb.tag2, fb.isRevoked);
    }

    function getClients(uint256 agentId) external view returns (address[] memory) {
        return _clients[agentId];
    }

    function getLastIndex(uint256 agentId, address clientAddress) external view returns (uint64) {
        return uint64(_feedback[agentId][clientAddress].length);
    }

    function getResponseCount(uint256 agentId, address clientAddress, uint64 feedbackIndex, address[] calldata responders)
        external
        view
        returns (uint64 count)
    {
        for (uint256 i; i < responders.length; ++i) {
            count += _responseCount[agentId][clientAddress][feedbackIndex][responders[i]];
        }
    }

    function _get(uint256 agentId, address client, uint64 index) private view returns (Feedback storage) {
        Feedback[] storage list = _feedback[agentId][client];
        if (index == 0 || index > list.length) revert FeedbackNotFound();
        return list[index - 1];
    }
}

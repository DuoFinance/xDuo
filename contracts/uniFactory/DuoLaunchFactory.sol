// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity =0.5.16;

import '../interfaces/IUniswapV2Factory.sol';
import '../UniswapV2Pair.sol';

interface IDuoLaunchFactoryView {
    function uniswapFactory() external view returns (address);
}

/// @title DuoLaunchFactory
/// @notice Canonical Uniswap V2 factory clone with pair creation restricted to
///         the DuoLaunch contract. Pair code, salt and init code hash are
///         identical to the canonical factory, so the canonical Router02 can
///         be deployed against this factory without code changes.
contract DuoLaunchFactory is IUniswapV2Factory {
    address public feeToSetter;
    address public duoLaunch;
    /// @notice Canonical swap factory whose `feeTo` is the single source of
    ///         truth for both canonical pairs and launch pairs.
    address public canonicalFactory;

    mapping(address => mapping(address => address)) public getPair;
    address[] public allPairs;

    event PairCreated(address indexed token0, address indexed token1, address pair, uint);

    constructor(address _feeToSetter, address _canonicalFactory) public {
        require(_feeToSetter != address(0), 'UniswapV2: ZERO_ADDRESS');
        require(_canonicalFactory != address(0), 'UniswapV2: ZERO_ADDRESS');
        feeToSetter = _feeToSetter;
        canonicalFactory = _canonicalFactory;
    }

    function allPairsLength() external view returns (uint) {
        return allPairs.length;
    }

    /// @notice Wiring of the only contract allowed to create pairs. Can be
    ///         corrected until the first pair exists (typo recovery); once a
    ///         pair exists the wiring is immutable so existing sales keep
    ///         their graduation path.
    function isContract(address account) internal view returns (bool) {
        uint256 size;
        assembly { size := extcodesize(account) }
        return size > 0;
    }

    function setDuoLaunch(address _duoLaunch) external {
        require(msg.sender == feeToSetter, 'UniswapV2: FORBIDDEN');
        require(_duoLaunch != address(0), 'UniswapV2: ZERO_ADDRESS');
        require(duoLaunch == address(0) || allPairs.length == 0, 'UniswapV2: ALREADY_SET');
        require(isContract(_duoLaunch), 'UniswapV2: NOT_CONTRACT');
        require(
            IDuoLaunchFactoryView(_duoLaunch).uniswapFactory() == address(this),
            'UniswapV2: WRONG_FACTORY'
        );
        duoLaunch = _duoLaunch;
    }

    function createPair(address tokenA, address tokenB) external returns (address pair) {
        require(msg.sender == duoLaunch, 'UniswapV2: ONLY_DUOLAUNCH');
        require(tokenA != tokenB, 'UniswapV2: IDENTICAL_ADDRESSES');
        (address token0, address token1) = tokenA < tokenB ? (tokenA, tokenB) : (tokenB, tokenA);
        require(token0 != address(0), 'UniswapV2: ZERO_ADDRESS');
        require(getPair[token0][token1] == address(0), 'UniswapV2: PAIR_EXISTS');
        bytes memory bytecode = type(UniswapV2Pair).creationCode;
        bytes32 salt = keccak256(abi.encodePacked(token0, token1));
        assembly {
            pair := create2(0, add(bytecode, 32), mload(bytecode), salt)
        }
        IUniswapV2Pair(pair).initialize(token0, token1);
        getPair[token0][token1] = pair;
        getPair[token1][token0] = pair; // populate mapping in the reverse direction
        allPairs.push(pair);
        emit PairCreated(token0, token1, pair, allPairs.length);
    }

    /// @notice Protocol fee recipient. Always delegates to the canonical
    ///         swap factory so canonical pairs and DuoLaunch pairs share one
    ///         feeTo source of truth with no fallback divergence.
    function feeTo() external view returns (address) {
        return IUniswapV2Factory(canonicalFactory).feeTo();
    }

    /// @notice Kept for IUniswapV2Factory compatibility. Mutating feeTo on
    ///         this factory is intentionally disabled: governance must call
    ///         `canonicalFactory.setFeeTo(...)` instead.
    function setFeeTo(address) external {
        require(msg.sender == feeToSetter, 'UniswapV2: FORBIDDEN');
        revert('UniswapV2: CANONICAL_FEE_TO');
    }

    function setFeeToSetter(address _feeToSetter) external {
        require(msg.sender == feeToSetter, 'UniswapV2: FORBIDDEN');
        // Zero would renounce the role before setDuoLaunch and permanently
        // brick pair creation.
        require(_feeToSetter != address(0), 'UniswapV2: ZERO_ADDRESS');
        feeToSetter = _feeToSetter;
    }
}

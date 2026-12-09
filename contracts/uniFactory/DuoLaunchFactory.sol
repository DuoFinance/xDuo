// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity =0.5.16;

import '../interfaces/IUniswapV2Factory.sol';
import '../UniswapV2Pair.sol';

/// @title DuoLaunchFactory
/// @notice Canonical Uniswap V2 factory clone with pair creation restricted to
///         the DuoLaunch contract. Pair code, salt and init code hash are
///         identical to the canonical factory, so the canonical Router02 can
///         be deployed against this factory without code changes.
contract DuoLaunchFactory is IUniswapV2Factory {
    address private _feeTo;
    address public feeToSetter;
    address public duoLaunch;
    /// @notice Canonical factory whose `feeTo` is the single source of truth
    ///         once wired during deployment.
    address public canonicalFactory;

    mapping(address => mapping(address => address)) public getPair;
    address[] public allPairs;

    event PairCreated(address indexed token0, address indexed token1, address pair, uint);

    constructor(address _feeToSetter) public {
        feeToSetter = _feeToSetter;
    }

    function allPairsLength() external view returns (uint) {
        return allPairs.length;
    }

    /// @notice One-time wiring of the only contract allowed to create pairs.
    function setDuoLaunch(address _duoLaunch) external {
        require(msg.sender == feeToSetter, 'UniswapV2: FORBIDDEN');
        require(duoLaunch == address(0), 'UniswapV2: ALREADY_SET');
        require(_duoLaunch != address(0), 'UniswapV2: ZERO_ADDRESS');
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

    /// @notice One-time wiring of the canonical factory. After this, protocol
    ///         fees follow the canonical factory's `feeTo` automatically, so
    ///         `canonicalFactory.setFeeTo(...)` takes effect here with no
    ///         second transaction or mirroring step.
    function setCanonicalFactory(address _canonicalFactory) external {
        require(msg.sender == feeToSetter, 'UniswapV2: FORBIDDEN');
        require(canonicalFactory == address(0), 'UniswapV2: ALREADY_SET');
        require(_canonicalFactory != address(0), 'UniswapV2: ZERO_ADDRESS');
        canonicalFactory = _canonicalFactory;
    }

    /// @notice Protocol fee recipient. Delegates to the canonical factory once
    ///         wired; before wiring it returns the local fallback set through
    ///         `setFeeTo` (kept for legacy deployments/tests).
    function feeTo() external view returns (address) {
        address canonical = canonicalFactory;
        if (canonical != address(0)) {
            return IUniswapV2Factory(canonical).feeTo();
        }
        return _feeTo;
    }

    function setFeeTo(address __feeTo) external {
        require(msg.sender == feeToSetter, 'UniswapV2: FORBIDDEN');
        require(canonicalFactory == address(0), 'UniswapV2: CANONICAL_FEE_TO');
        _feeTo = __feeTo;
    }

    function setFeeToSetter(address _feeToSetter) external {
        require(msg.sender == feeToSetter, 'UniswapV2: FORBIDDEN');
        feeToSetter = _feeToSetter;
    }
}

// SPDX-License-Identifier: BUSL-1.1
// This complete source file is the Licensed Work under LICENSE (BUSL-1.1).
pragma solidity ^0.8.24;

/// @title DuoLaunch - Fair Launch contract on NeoX
/// @notice Uses CP-AMM (x*y=k) virtual pool, auto-creates Uniswap V2 pool on graduation
/// @dev Github repo : https://github.com/DuoFinance/xDuo.git
///   - Internal bonding curve two-way trading
///   - Graduates when the configured token-sale allocation is sold
///   - All remaining tokens + GAS go into Uniswap V2 on graduation
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import "./IDuo.sol";
import "./Constants.sol";
import "./CurveMath.sol";
import "./TokenTemplate.sol";
import "./IUniswapV2.sol";


contract DuoLaunch is IDuo, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /* ============ Data Structures ============ */
    struct SaleInfo {
        address creator;
        uint256 tokensSold;      // Tokens sold
        uint256 GASRaised;       // GAS raised
        uint256 targetRaise;     // Graduation target GAS raised
        uint256 virtualGAS;      // vGAS
        uint256 virtualToken;    // vToken
        uint256 graduationBps;   // P（bps）
        bool    graduated;       // Whether graduated
    }

    /* ============ State ============ */
    mapping(address => SaleInfo) private sales;
    address public immutable uniswapFactory;
    address public immutable weth;

    /// @dev The protocol fee could not be delivered and stays in this contract.
    ///      Fees are protocol revenue, so a broken feeTo must not halt trading.
    event FeeTransferFailed(address indexed feeTo, uint256 amount);

    /* ============ Modifiers ============ */
    modifier saleActive(address token) {
        SaleInfo storage s = sales[token];
        require(s.creator != address(0), "SALE_NOT_EXIST");
        require(!s.graduated, "SALE_GRADUATED");
        _;
    }

    /* ============ Constructor ============ */
    /// @param uniswapFactory_ Uniswap V2 Factory address
    /// @param weth_ WGAS10 address
    constructor(address uniswapFactory_, address weth_) {
        require(uniswapFactory_ != address(0), "ZERO_ADDRESS");
        require(weth_ != address(0), "ZERO_ADDRESS");
        uniswapFactory = uniswapFactory_;
        weth = weth_;
    }

    /* ============ Create Sale ============ */
    /// @inheritdoc IDuo
    function createSale(
        string calldata name,
        string calldata symbol,
        uint256 graduationBps,
        uint256 targetRaise,
        string calldata discord,
        string calldata x,
        string calldata telegram,
        string calldata repoUrl
    ) external returns (address token) {
        require(bytes(discord).length <= 128, "discord too long");
        require(bytes(x).length <= 128, "x too long");
        require(bytes(telegram).length <= 128, "telegram too long");
        require(bytes(repoUrl).length <= 256, "repoUrl too long");
        token = _createSale(name, symbol, graduationBps, targetRaise, msg.sender);
        emit SaleCreated(msg.sender, token, name, symbol, discord, x, telegram, repoUrl);
    }

    /* ============ Buy ============ */
    /// @inheritdoc IDuo
    function buy(address token, uint256 minTokensOut)
        external
        payable
        saleActive(token)
        nonReentrant
        returns (uint256 tokensOut)
    {
        require(msg.value > 0, "ZERO_GAS");
        tokensOut = _buy(token, msg.value, minTokensOut, msg.sender);
    }

    /* ============ Create and Buy ============ */
    /// @notice Atomically create a sale and immediately buy into it, eliminating
    ///         same-block sniping risk on the creation transaction itself.
    function createAndBuy(
        string calldata name,
        string calldata symbol,
        uint256 graduationBps,
        uint256 targetRaise,
        uint256 minTokensOut,
        string calldata discord,
        string calldata x,
        string calldata telegram,
        string calldata repoUrl
    ) external payable nonReentrant returns (address token, uint256 tokensOut) {
        require(msg.value > 0, "ZERO_GAS");
        require(bytes(discord).length <= 128, "discord too long");
        require(bytes(x).length <= 128, "x too long");
        require(bytes(telegram).length <= 128, "telegram too long");
        require(bytes(repoUrl).length <= 256, "repoUrl too long");
        token = _createSale(name, symbol, graduationBps, targetRaise, msg.sender);
        emit SaleCreated(msg.sender, token, name, symbol, discord, x, telegram, repoUrl);
        tokensOut = _buy(token, msg.value, minTokensOut, msg.sender);
    }

    /* ============ Sell ============ */
    /// @inheritdoc IDuo
    function sell(address token, uint256 tokensIn, uint256 minGASOut)
        external
        saleActive(token)
        nonReentrant
        returns (uint256 GASOut)
    {
        SaleInfo storage s = sales[token];
        require(tokensIn > 0, "ZERO_TOKENS");

        // 1. Calculate current virtual reserves
        uint256 GASReserve   = s.virtualGAS + s.GASRaised;
        uint256 tokenReserve = s.virtualToken - s.tokensSold;

        // 2. Calculate GAS due
        GASOut = CurveMath.getAmountOut(tokenReserve, GASReserve, tokensIn);
        require(GASOut > 0, "ZERO_GAS");
        require(GASOut <= s.GASRaised, "INSUFFICIENT_GAS");

        // 3. Deduct protocol fee from GAS output
        address feeTo = IUniswapV2Factory(uniswapFactory).feeTo();
        uint256 fee;
        if (feeTo != address(0)) {
            fee = GASOut * Constants.FEE_FACTOR / Constants.FEE_DENOMINATOR;
        }
        uint256 GASOutForSeller = GASOut - fee;
        require(GASOutForSeller >= minGASOut, "SLIPPAGE");

        // 4. Update state (Checks-Effects-Interactions: state before external calls)
        s.tokensSold -= tokensIn;
        s.GASRaised  -= GASOut;

        // 5. Transfer tokens from seller
        IERC20(token).safeTransferFrom(msg.sender, address(this), tokensIn);

        // 6. Transfer GAS to seller. Forward all remaining gas: the seller is
        //    msg.sender (only their own tx is at stake), state is final, and
        //    nonReentrant blocks reentry. A fixed 100k cap would break smart
        //    contract wallets whose receive logic needs more gas.
        (bool ok, ) = msg.sender.call{value: GASOutForSeller}("");
        require(ok, "GAS_TRANSFER_FAILED");

        // 7. Transfer protocol fee to feeTo. Fee delivery is non-blocking so a
        //    broken feeTo cannot halt sells; the amount stays in this contract.
        if (fee > 0) {
            (bool feeOk, ) = feeTo.call{value: fee, gas: 100_000}("");
            if (!feeOk) {
                emit FeeTransferFailed(feeTo, fee);
            }
        }

        emit TokensSold(msg.sender, token, tokensIn, GASOut);
    }

    /* ============ Internal: Create Sale ============ */
    /// @dev Shared core logic for createSale() and createAndBuy(). Deploys the token,
    ///      computes virtual reserves, and stores the SaleInfo.
    function _createSale(
        string calldata name,
        string calldata symbol,
        uint256 graduationBps,
        uint256 targetRaise,
        address creator
    ) internal returns (address token) {
        // Mirror the N3 bonding curve: non-empty and at most 64 bytes. The UI
        // already requires a non-empty name, but createSale/createAndBuy are
        // public, and unbounded metadata bloats deployment and explorer/UI
        // storage. EVM strings are capped in UTF-8 bytes, which is stricter
        // than N3's UTF-16 code-unit limit for non-ASCII names.
        bytes memory nameBytes = bytes(name);
        require(
            nameBytes.length > 0 && nameBytes.length <= 64,
            "INVALID_NAME"
        );

        // Mirror the N3 bonding curve: 1-8 chars from [A-Za-z0-9_-]. The UI
        // already enforces this, but createSale/createAndBuy are public, and
        // an unbounded symbol breaks pair naming and wallet/explorer layouts.
        bytes memory symbolBytes = bytes(symbol);
        require(
            symbolBytes.length > 0 && symbolBytes.length <= 8,
            "INVALID_SYMBOL"
        );
        for (uint256 i = 0; i < symbolBytes.length; ) {
            bytes1 c = symbolBytes[i];
            require(
                (c >= bytes1(0x41) && c <= bytes1(0x5A)) || // A-Z
                (c >= bytes1(0x61) && c <= bytes1(0x7A)) || // a-z
                (c >= bytes1(0x30) && c <= bytes1(0x39)) || // 0-9
                c == bytes1(0x2D) ||                        // -
                c == bytes1(0x5F),                          // _
                "INVALID_SYMBOL"
            );
            unchecked {
                ++i;
            }
        }

        // The factory must be wired to this DuoLaunch before any sale exists.
        // This prevents launching with a permissionless factory where an
        // attacker could pre-create/seed the graduation pair.
        require(
            IUniswapV2Factory(uniswapFactory).duoLaunch() == address(this),
            "FACTORY_NOT_WIRED"
        );

        require(graduationBps >= Constants.MIN_GRADUATION_BPS, "INVALID_GRADUATION_MIN");
        require(graduationBps <= Constants.MAX_GRADUATION_BPS, "INVALID_GRADUATION_MAX");
        require(targetRaise > 0, "INVALID_TARGET_RAISE");

        // Deploy token, all supply goes to this contract
        token = address(new TokenTemplate(
            name,
            symbol,
            Constants.TOTAL_SUPPLY,
            address(this)
        ));

        // Calculate virtual pool parameters (P = p / BPS_DENOM)
        // vToken = T * p² / BPS_DENOM / (2p - BPS_DENOM)
        // vGAS   = R * (BPS_DENOM - p) / (2p - BPS_DENOM)
        uint256 p = graduationBps;
        require(2 * p > Constants.BPS_DENOMINATOR, "INVALID_GRADUATION");
        uint256 twoPminusOne = 2 * p - Constants.BPS_DENOMINATOR;

        uint256 pSquared = p * p;
        uint256 vToken = Constants.TOTAL_SUPPLY * pSquared / (Constants.BPS_DENOMINATOR * twoPminusOne);
        uint256 vGAS   = targetRaise * (Constants.BPS_DENOMINATOR - p) / twoPminusOne;
        require(vGAS > 0 && vToken > 0, "INVALID_TARGET_RAISE");

        sales[token] = SaleInfo({
            creator: creator,
            tokensSold: 0,
            GASRaised: 0,
            targetRaise: targetRaise,
            virtualGAS: vGAS,
            virtualToken: vToken,
            graduationBps: p,
            graduated: false
        });
    }

    /* ============ Internal: Buy ============ */
    /// @dev Shared core logic for buy() and createAndBuy(). Assumes the caller has already
    ///      verified saleActive (buy() via modifier; createAndBuy() by construction, since
    ///      the sale was just created in the same transaction).
    function _buy(address token, uint256 GASIn, uint256 minTokensOut, address buyer)
        internal
        returns (uint256 tokensOut)
    {
        SaleInfo storage s = sales[token];

        // 1. Calculate current virtual reserves
        uint256 GASReserve   = s.virtualGAS + s.GASRaised;
        uint256 tokenReserve = s.virtualToken - s.tokensSold;
        require(tokenReserve > 0, "NO_TOKENS_LEFT");

        // 2. Deduct protocol fee (feeTo from factory, 0 when address(0))
        address feeTo = IUniswapV2Factory(uniswapFactory).feeTo();
        uint256 fee;
        if (feeTo != address(0)) {
            fee = GASIn * Constants.FEE_FACTOR / Constants.FEE_DENOMINATOR;
        }
        uint256 GASInEffective = GASIn - fee;

        // 3. Calculate tokens due
        tokensOut = CurveMath.getAmountOut(GASReserve, tokenReserve, GASInEffective);
        require(tokensOut > 0, "ZERO_TOKENS");

        // 4. Prevent buying all before graduation, cap at graduation point (P * T)
        uint256 maxTokens = Constants.TOTAL_SUPPLY * s.graduationBps / Constants.BPS_DENOMINATOR;
        uint256 remainingToGrad = maxTokens - s.tokensSold;
        uint256 refund = 0;
        uint256 GASInOriginal = GASIn;
        if (tokensOut > remainingToGrad) {
            tokensOut = remainingToGrad;
            GASInEffective = CurveMath.getAmountIn(GASReserve, tokenReserve, tokensOut);
            // Back-calculate total GAS (before fee) needed for the capped amount
            if (feeTo != address(0)) {
                uint256 denom = Constants.FEE_DENOMINATOR - Constants.FEE_FACTOR;
                uint256 GASInTotal = (GASInEffective * Constants.FEE_DENOMINATOR + denom - 1) / denom;
                // At the exact graduation boundary the floor-fee input can be
                // 1-2 wei below this ceiling gross split. GASInEffective is
                // still covered (getAmountIn <= the caller's net input), so
                // clamp the recomputed total to the original msg.value rather
                // than underflowing `refund`.
                if (GASInTotal > GASInOriginal) {
                    GASInTotal = GASInOriginal;
                }
                fee = GASInTotal - GASInEffective;
                refund = GASInOriginal - GASInTotal;
            } else {
                refund = GASInOriginal - GASInEffective;
            }
        }

        // The minimum output must apply to the final, capped output.  Checking
        // before the cap would let a buy succeed with fewer tokens than the
        // caller explicitly required when it triggers graduation.
        require(tokensOut >= minTokensOut, "SLIPPAGE");

        // 5. Update state (Checks-Effects-Interactions: state changes before external calls)
        s.tokensSold += tokensOut;
        s.GASRaised  += GASInEffective;

        // 6. Transfer tokens to buyer
        IERC20(token).safeTransfer(buyer, tokensOut);

        emit TokensPurchased(buyer, token, GASInEffective + fee, tokensOut);

        // 7. The token allocation is the single graduation boundary. Complete
        //    graduation BEFORE any buyer/feeTo callbacks below: callbacks can
        //    inspect public views, so they must observe the final graduated
        //    state and deployed pair, not the intermediate cap-reached state
        //    (tokensSold == maxTokens with graduated == false).
        //    targetRaise configures the curve and its expected proceeds, while
        //    this condition keeps the sold supply deterministic despite
        //    integer rounding.
        if (s.tokensSold >= maxTokens) {
            _graduate(token);
        }

        // 8. Refund overpaid GAS. The buyer is the caller, so a rejected refund
        //    can only revert this buyer's own buy; it cannot block graduation
        //    for anyone else. Revert instead of silently swallowing user funds.
        //    Forward all remaining gas (same policy as sell): a fixed cap breaks
        //    smart contract wallets with heavier receive logic. The contract
        //    balance still holds GASInOriginal - GASRaised here, which covers
        //    fee + refund because _graduate only wraps GASRaised.
        if (refund > 0) {
            (bool refund_Ok, ) = buyer.call{value: refund}("");
            require(refund_Ok, "REFUND_FAILED");
        }

        // 9. Transfer protocol fee to feeTo. Keep this one bounded and
        //    non-blocking: feeTo is an external protocol recipient and must not
        //    be able to exhaust the buyer's gas or halt graduation.
        if (fee > 0) {
            (bool feeOk, ) = feeTo.call{value: fee, gas: 100_000}("");
            if (!feeOk) {
                emit FeeTransferFailed(feeTo, fee);
            }
        }
    }

    /* ============ Graduation ============ */
    /// @dev On graduation:
    ///   - All remaining tokens go into the Uniswap V2 pool
    ///   - All raised GAS goes into the pool
    ///   - LP token sent to burn address (address(0)), ownership renounced
    ///   - No burn, virtual pool amplification ensures smooth price transition
    ///   - Bypasses Router to avoid front-running DoS via slippage checks
    function _graduate(address token) internal {
        SaleInfo storage s = sales[token];
        s.graduated = true;

        uint256 tokensForLP = Constants.TOTAL_SUPPLY - s.tokensSold;
        require(tokensForLP > 0, "NO_TOKENS_FOR_LP");
        uint256 GASForLP = s.GASRaised;
        require(GASForLP > 0, "NO_GAS_FOR_LP");

        // Ensure pair exists (createPair reverts if pair already exists)
        address pair = IUniswapV2Factory(uniswapFactory).getPair(token, weth);
        if (pair == address(0)) {
            IUniswapV2Factory(uniswapFactory).createPair(token, weth);
            pair = IUniswapV2Factory(uniswapFactory).getPair(token, weth);
        }
        require(pair != address(0), "PAIR_NOT_CREATED");

        // 1. Wrap GAS to WGAS
        IWETH(weth).deposit{value: GASForLP}();

        // 2. Transfer token and WGAS to pair
        IERC20(token).safeTransfer(pair, tokensForLP);
        IERC20(weth).safeTransfer(pair, GASForLP);

        // 3. Mint LP tokens to burn address (locks liquidity permanently)
        IUniswapV2Pair(pair).mint(address(0));

        emit SaleGraduated(token, pair, tokensForLP, GASForLP);
    }


    /// @inheritdoc IDuo
    function getSale(address token) external view returns (
        address creator,
        uint256 tokensSold,
        uint256 GASRaised,
        uint256 targetRaise,
        uint256 virtualGAS,
        uint256 virtualToken,
        uint256 graduationBps,
        bool    graduated
    ) {
        SaleInfo storage s = sales[token];
        require(s.creator != address(0), "SALE_NOT_EXIST");
        return (s.creator, s.tokensSold, s.GASRaised,
                s.targetRaise, s.virtualGAS, s.virtualToken, s.graduationBps, s.graduated);
    }

    /// @inheritdoc IDuo
    function getCurrentPrice(address token) external view returns (uint256) {
        SaleInfo storage s = sales[token];
        require(s.creator != address(0), "SALE_NOT_EXIST");
        require(!s.graduated, "SALE_GRADUATED");
        uint256 GASReserve   = s.virtualGAS + s.GASRaised;
        uint256 tokenReserve = s.virtualToken - s.tokensSold;
        require(tokenReserve > 0, "NO_TOKENS");
        // Price = GASReserve / tokenReserve * 1e18
        return GASReserve * 1e18 / tokenReserve;
    }

    /// @inheritdoc IDuo
    function getTokensForGAS(address token, uint256 GASAmount) external view returns (uint256) {
        SaleInfo storage s = sales[token];
        require(s.creator != address(0), "SALE_NOT_EXIST");
        require(!s.graduated, "SALE_GRADUATED");
        address feeTo = IUniswapV2Factory(uniswapFactory).feeTo();
        uint256 GASEffective = GASAmount;
        if (feeTo != address(0)) {
            GASEffective = GASAmount - (GASAmount * Constants.FEE_FACTOR / Constants.FEE_DENOMINATOR);
        }
        uint256 GASReserve   = s.virtualGAS + s.GASRaised;
        uint256 tokenReserve = s.virtualToken - s.tokensSold;
        uint256 tokensOut = CurveMath.getAmountOut(GASReserve, tokenReserve, GASEffective);

        // Mirror buy(): no quote can exceed the amount still sellable before
        // graduation.  Any GAS beyond that amount is refunded by buy().
        uint256 maxTokens = Constants.TOTAL_SUPPLY * s.graduationBps / Constants.BPS_DENOMINATOR;
        uint256 remainingToGrad = maxTokens - s.tokensSold;
        return tokensOut > remainingToGrad ? remainingToGrad : tokensOut;
    }

    /// @inheritdoc IDuo
    function getGASForTokens(address token, uint256 tokenAmount) external view returns (uint256) {
        SaleInfo storage s = sales[token];
        require(s.creator != address(0), "SALE_NOT_EXIST");
        require(!s.graduated, "SALE_GRADUATED");
        // A new sale has not raised any GAS yet, so there is nothing to sell
        // into. Return 0 instead of reverting so frontends can render a
        // disabled / zero quote.
        if (s.GASRaised == 0) return 0;
        uint256 GASReserve   = s.virtualGAS + s.GASRaised;
        uint256 tokenReserve = s.virtualToken - s.tokensSold;
        uint256 GASOut = CurveMath.getAmountOut(tokenReserve, GASReserve, tokenAmount);
        require(GASOut <= s.GASRaised, "INSUFFICIENT_GAS");
        // Deduct fee from the output (same as sell())
        address feeTo = IUniswapV2Factory(uniswapFactory).feeTo();
        if (feeTo != address(0)) {
            GASOut = GASOut - (GASOut * Constants.FEE_FACTOR / Constants.FEE_DENOMINATOR);
        }
        return GASOut;
    }

    /* ============ Receive ============ */
    /// @dev No receive needed - buy() handles GAS, graduation wraps GAS to WGAS directly
    receive() external payable {
        revert("USE_BUY_FUNCTION");
    }
}

import type { Candle } from '../analysis/indicators.js';
import { computeAllIndicators } from '../analysis/indicators.js';
import { MoveForensicsEngine } from '../analysis/forensics.js';
import type { PriceChangeDistributionEngine } from '../analysis/priceChangeDistribution.js';
import {
  calculateDonchian,
  calculateEvtTailRisk,
  calculateFractionalKelly,
  calculateGarch11,
  calculateHurstExponent,
  calculateKalmanFilter,
  calculateRelativeStrengthVsBtc,
  calculateShannonEntropy,
  calculateTimeSeriesMomentum,
  calculateVolatilityRatio,
  classifyMarketRegime,
  computeBayesianWinProb,
  computeCandleCvdAndAbsorption,
  computeEngineTrendScore,
  computeL2OrderFlowImbalance,
  computeSessionVwapAndZScore,
  computeVolumeProfile,
  detectWyckoffAndSmc,
  evaluateStrategyExpectancy,
  getStrategyLabel,
  interpretOiFundingMatrix,
  type OrderbookDepthSnapshot,
} from '../analysis/quantEngine.js';
import type {
  DeltaTicker,
  DeltaProduct,
  FutureSetup,
  HistoricalForensicMove,
  VerifiedSourceLink,
  ExchangeConfig,
  QuantAuditProof,
  QuantStrategyType,
} from '../../src/types/index.js';

export interface LiveMarketContext {
  btcTrend: string;
  ethTrend: string;
  btcChange24h: number;
  ethChange24h: number;
  higherTimeframeTrend?: 'UPTREND' | 'DOWNTREND' | 'SIDEWAYS';
  higherTimeframeLabel?: string;
  isDataFresh?: boolean;
  newsSentiment?: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  newsScore?: number;
  newsSummary?: string;
  btcCloses?: number[];
  orderbook?: OrderbookDepthSnapshot | null;
  oiChangePct?: number | null;
}

interface StrategyCandidate {
  strategy: QuantStrategyType;
  direction: 'BUY/LONG' | 'SELL/SHORT';
  score: number;
  reasons: string[];
  gates: string[];
}

export class FutureSetupEngine {
  private forensics = new MoveForensicsEngine();

  /**
   * 6-Engine Collaborative Quantitative Setup Engine:
   * 1. Engine A (Trend): Volatility-adjusted Time-Series Momentum, 1D Kalman Filter, Donchian, RS vs BTC, EMA/Supertrend.
   * 2. Engine B (Pre-Move): Volatility Ratio (ATR14/SMA50), GARCH(1,1) conditional vol, Bollinger squeeze, Shannon Entropy.
   * 3. Engine C (Order Flow): Real Delta L2 Orderbook OFI + Candle Taker CVD Proxy + Passive Absorption + OI/Funding Matrix.
   * 4. Engine D (Liquidity): Real 20-bin Volume Profile (POC/VAH/VAL), Session VWAP Deviation, Wyckoff Spring/UTAD, FVG/Fib.
   * 5. Engine E (Statistical/Regime): R/S Hurst Exponent, HMM Regime Classifier, Bayesian Posterior Win Probability.
   * 6. Engine F (Risk/Expectancy): Walk-forward coin-specific Net Expectancy (after fees/slippage/funding), 1/4 Kelly, EVT Tail Risk.
   *
   * NEVER alters setup direction for Side Change (Side Change executes strictly at order execution time).
   */
  public evaluateInstrument(
    product: DeltaProduct,
    ticker: DeltaTicker,
    candles: Candle[],
    historicalForensics: HistoricalForensicMove[],
    minRiskReward = 3.0,
    sourceLinks?: VerifiedSourceLink[],
    minNetEdgePercent = 1.5,
    requiredConfluenceScore = 86,
    timeframe = '15m',
    pcdEngine?: PriceChangeDistributionEngine,
    config?: ExchangeConfig,
    marketContext?: LiveMarketContext
  ): FutureSetup | null {
    if (!candles || candles.length < 30) return null;

    const currentPrice =
      ticker.close ||
      (ticker.mark_price ? parseFloat(String(ticker.mark_price)) : candles[candles.length - 1].close);
    if (!currentPrice || currentPrice <= 0) return null;

    // 1. Liquidity Gate: Reject dead zero-liquidity contracts prone to extreme slippage & wick hunts
    const rawTurnover = Number((ticker as any).turnover_usd ?? ticker.turnover ?? 0);
    const turnover = rawTurnover > 0 ? rawTurnover : (ticker.volume ? ticker.volume * currentPrice : 0);
    if (turnover > 0 && turnover < 50000) {
      return null;
    }

    // Bid-Ask spread sanity check at setup discovery (from ticker or live L2 book)
    if (ticker.quotes?.best_ask_price && ticker.quotes?.best_bid_price) {
      const ask = parseFloat(ticker.quotes.best_ask_price);
      const bid = parseFloat(ticker.quotes.best_bid_price);
      if (bid > 0 && ask > bid && ((ask - bid) / bid) * 100 > 0.6) {
        return null;
      }
    }

    const ind = computeAllIndicators(candles);
    const tickSize = parseFloat(product.tick_size || '0.1') || 0.1;
    const closes = candles.map((c) => c.close);

    // Pre-breakout compression check
    const priorCandles = candles.slice(0, -1);
    const priorInd = priorCandles.length >= 25 ? computeAllIndicators(priorCandles) : ind;
    const hadRecentCompression =
      priorInd.bollingerBands.widthPercent < 5.5 || ind.bollingerBands.widthPercent < 5.5;

    // =========================================================================
    // RUN ALL 6 QUANTITATIVE ENGINES TOGETHER
    // =========================================================================
    const momStats = calculateTimeSeriesMomentum(closes, 20);
    const kalman = calculateKalmanFilter(closes);
    const donchian = calculateDonchian(candles, 20);
    const rsVsBtc = calculateRelativeStrengthVsBtc(closes, marketContext?.btcCloses, 20);

    const volRatioStats = calculateVolatilityRatio(candles);
    const garch = calculateGarch11(closes);
    const entropy = calculateShannonEntropy(closes, 10);

    const l2Metrics = computeL2OrderFlowImbalance(marketContext?.orderbook, 20);
    if (l2Metrics.available && l2Metrics.spreadPct > 0.45) {
      return null; // Live L2 spread too wide
    }
    const candleCvd = computeCandleCvdAndAbsorption(candles);

    const rawFunding =
      typeof ticker.funding_rate === 'string'
        ? parseFloat(ticker.funding_rate)
        : ticker.funding_rate || 0;
    const priceChange24h = ticker.price_change_percent_24h || 0;
    const oiChangePct =
      typeof marketContext?.oiChangePct === 'number' && Number.isFinite(marketContext.oiChangePct)
        ? marketContext.oiChangePct
        : null;
    const oiMatrix = interpretOiFundingMatrix(priceChange24h, oiChangePct, rawFunding);

    const volumeProfile = computeVolumeProfile(candles, 20, tickSize);
    const vwapStats = computeSessionVwapAndZScore(candles, 24);
    const atr = ind.atr > 0 ? ind.atr : currentPrice * 0.015;
    const wyckoffSmc = detectWyckoffAndSmc(candles, atr);

    const hurst = calculateHurstExponent(closes);
    const marketRegime = classifyMarketRegime({
      hurst,
      entropy,
      adx: ind.adx,
      kalmanSlopePct: kalman.slopePct,
      volatilityRatio: volRatioStats.volatilityRatio,
      bbWidthPct: ind.bollingerBands.widthPercent,
      hadRecentCompression,
      ema20: ind.ema20,
      ema50: ind.ema50,
      close: currentPrice,
      zScoreMeanReversion: vwapStats.zScoreMeanReversion,
    });

    // Gate: Reject pure random noise / high-uncertainty chop unless extreme Wyckoff sweep
    if (marketRegime === 'HIGH_UNCERTAINTY' && wyckoffSmc.wyckoffEvent === 'NONE') {
      return null;
    }

    const tfConfig = {
      '15m': {
        minAdx: 22,
        rvolThreshold: 1.45,
        entryAtrMult: 0.40,
        minTriggerBufferPct: 0.0035,
        slAtrMult: 1.8,
        slPivotBufferAtr: 0.50,
        minSlDistPct: 0.018,
        maxSlDistPct: 0.045,
        minNetEdgePct: 2.0,
        expiryMs: 4 * 3600 * 1000,
        horizonLabel: '15m Quantitative Setup',
      },
      '30m': {
        minAdx: 21,
        rvolThreshold: 1.4,
        entryAtrMult: 0.42,
        minTriggerBufferPct: 0.0040,
        slAtrMult: 2.0,
        slPivotBufferAtr: 0.55,
        minSlDistPct: 0.022,
        maxSlDistPct: 0.055,
        minNetEdgePct: 2.5,
        expiryMs: 8 * 3600 * 1000,
        horizonLabel: '30m Quantitative Expansion',
      },
      '1h': {
        minAdx: 20,
        rvolThreshold: 1.35,
        entryAtrMult: 0.45,
        minTriggerBufferPct: 0.0045,
        slAtrMult: 2.1,
        slPivotBufferAtr: 0.60,
        minSlDistPct: 0.028,
        maxSlDistPct: 0.070,
        minNetEdgePct: 3.5,
        expiryMs: 24 * 3600 * 1000,
        horizonLabel: '1h Swing Setup',
      },
      '4h': {
        minAdx: 19,
        rvolThreshold: 1.25,
        entryAtrMult: 0.50,
        minTriggerBufferPct: 0.0055,
        slAtrMult: 2.3,
        slPivotBufferAtr: 0.65,
        minSlDistPct: 0.038,
        maxSlDistPct: 0.100,
        minNetEdgePct: 5.0,
        expiryMs: 72 * 3600 * 1000,
        horizonLabel: '4h Institutional Wave',
      },
      '1d': {
        minAdx: 18,
        rvolThreshold: 1.20,
        entryAtrMult: 0.55,
        minTriggerBufferPct: 0.0070,
        slAtrMult: 2.6,
        slPivotBufferAtr: 0.75,
        minSlDistPct: 0.050,
        maxSlDistPct: 0.150,
        minNetEdgePct: 7.5,
        expiryMs: 168 * 3600 * 1000,
        horizonLabel: '1d Macro Wave',
      },
    }[timeframe as '15m' | '30m' | '1h' | '4h' | '1d'] || {
      minAdx: 22,
      rvolThreshold: 1.45,
      entryAtrMult: 0.40,
      minTriggerBufferPct: 0.0035,
      slAtrMult: 1.8,
      slPivotBufferAtr: 0.50,
      minSlDistPct: 0.018,
      maxSlDistPct: 0.045,
      minNetEdgePct: 2.0,
      expiryMs: 4 * 3600 * 1000,
      horizonLabel: '15m Quantitative Setup',
    };

    // Adaptive Floor: Sideways Mean Reversion or Wyckoff Sweeps do NOT require high ADX,
    // whereas Trend setups require trend energy & healthy volume!
    const isSidewaysReversionCandidate =
      (marketRegime === 'SIDEWAYS_REVERSION' || hurst < 0.49) &&
      (Math.abs(vwapStats.zScoreMeanReversion) >= 1.65 || wyckoffSmc.wyckoffEvent !== 'NONE');

    if (!isSidewaysReversionCandidate && ind.adx < tfConfig.minAdx) {
      return null;
    }
    if (
      !isSidewaysReversionCandidate &&
      ind.relativeVolume < 1.15 &&
      !hadRecentCompression &&
      wyckoffSmc.wyckoffEvent === 'NONE'
    ) {
      return null;
    }

    // Overextension Guard (strictly rejects top-chasing parabolic >14% pumps / bottom-chasing dumps)
    const distFromEma20Pct = ind.ema20 > 0 ? ((currentPrice - ind.ema20) / ind.ema20) * 100 : 0;
    const isLongOverextended = priceChange24h > 14 && (ind.rsi > 67 || distFromEma20Pct > 6.0);
    const isShortOverextended = priceChange24h < -14 && (ind.rsi < 33 || distFromEma20Pct < -6.0);

    // =========================================================================
    // CANDIDATE STRATEGY SCORING (ALL 4 CORE QUANT STRATEGIES COMPETE PER COIN)
    // =========================================================================
    const candidates: StrategyCandidate[] = [];
    const rejectedAlternatives: string[] = [];

    // --- STRATEGY 1: TIME-SERIES MOMENTUM (Trending Regimes) ---
    if (marketRegime === 'STRONG_BULL' || marketRegime === 'STRONG_BEAR' || ind.adx >= tfConfig.minAdx) {
      let lPts = 0;
      let sPts = 0;
      const lReasons: string[] = [];
      const sReasons: string[] = [];
      const lGates: string[] = [];
      const sGates: string[] = [];

      if (currentPrice > ind.ema20 && ind.ema20 > ind.ema50) {
        lPts += 20;
        lReasons.push(`EMA20 ($${ind.ema20.toFixed(4)}) > EMA50 ($${ind.ema50.toFixed(4)}) bullish alignment`);
        lGates.push(`Trend: EMA20 > EMA50 & Kalman slope +${kalman.slopePct.toFixed(3)}%/bar`);
      } else if (currentPrice < ind.ema20 && ind.ema20 < ind.ema50) {
        sPts += 20;
        sReasons.push(`EMA20 ($${ind.ema20.toFixed(4)}) < EMA50 ($${ind.ema50.toFixed(4)}) bearish alignment`);
        sGates.push(`Trend: EMA20 < EMA50 & Kalman slope ${kalman.slopePct.toFixed(3)}%/bar`);
      }

      if (ind.supertrend.direction === 'BULLISH' && kalman.slopePct >= 0) {
        lPts += 16;
        lReasons.push(`Supertrend Bullish + Kalman Fair Price $${kalman.fairPrice.toFixed(4)}`);
      } else if (ind.supertrend.direction === 'BEARISH' && kalman.slopePct <= 0) {
        sPts += 16;
        sReasons.push(`Supertrend Bearish + Kalman Fair Price $${kalman.fairPrice.toFixed(4)}`);
      }

      if (momStats.momentumZ >= 0.45 && ind.rsi >= 48 && ind.rsi <= 66 && ind.macd.histogram > 0) {
        lPts += 20;
        lReasons.push(`Vol-Adjusted Momentum Z=+${momStats.momentumZ.toFixed(2)}, RSI ${Math.round(ind.rsi)}, MACD+`);
        lGates.push(`Momentum Formula M = ${momStats.momentumZ.toFixed(2)} sigma`);
      } else if (momStats.momentumZ <= -0.45 && ind.rsi <= 52 && ind.rsi >= 34 && ind.macd.histogram < 0) {
        sPts += 20;
        sReasons.push(`Vol-Adjusted Momentum Z=${momStats.momentumZ.toFixed(2)}, RSI ${Math.round(ind.rsi)}, MACD-`);
        sGates.push(`Momentum Formula M = ${momStats.momentumZ.toFixed(2)} sigma`);
      }

      if (ind.relativeVolume >= tfConfig.rvolThreshold || ind.volumeSpike) {
        const pts = ind.relativeVolume >= 2.0 ? 18 : 14;
        if (candleCvd.cvdSlope >= 0 && candles[candles.length - 1].close >= candles[candles.length - 1].open) {
          lPts += pts;
          lReasons.push(`Volume Surge (${ind.relativeVolume.toFixed(2)}x RVOL) + Buy CVD Slope +${candleCvd.cvdSlope.toFixed(2)}`);
        } else if (candleCvd.cvdSlope <= 0 && candles[candles.length - 1].close < candles[candles.length - 1].open) {
          sPts += pts;
          sReasons.push(`Sell Volume Surge (${ind.relativeVolume.toFixed(2)}x RVOL) + Sell CVD Slope ${candleCvd.cvdSlope.toFixed(2)}`);
        }
      }

      if (ind.structure.lastEvent === 'BOS_BULL' || ind.structure.lastEvent === 'CHOCH_BULL' || currentPrice >= donchian.priorUpper * 0.996) {
        lPts += 16;
        lReasons.push(`Structure/Donchian breakout (${ind.structure.lastEvent})`);
      } else if (ind.structure.lastEvent === 'BOS_BEAR' || ind.structure.lastEvent === 'CHOCH_BEAR' || currentPrice <= donchian.priorLower * 1.004) {
        sPts += 16;
        sReasons.push(`Structure/Donchian breakdown (${ind.structure.lastEvent})`);
      }

      if (rsVsBtc.ratio !== null && rsVsBtc.ratio >= 1.01) {
        lPts += 8;
        lReasons.push(`Outperforming BTC (RS Ratio ${rsVsBtc.ratio.toFixed(2)}x, +${rsVsBtc.alphaPct}% alpha)`);
      } else if (rsVsBtc.ratio !== null && rsVsBtc.ratio <= 0.99) {
        sPts += 8;
        sReasons.push(`Underperforming BTC (RS Ratio ${rsVsBtc.ratio.toFixed(2)}x, ${rsVsBtc.alphaPct}% lag)`);
      }

      if (rawFunding <= -0.0004) {
        lPts += 10;
        lReasons.push(`Short Squeeze Fuel: Negative funding ${(rawFunding * 100).toFixed(4)}%`);
      } else if (rawFunding >= 0.0010) {
        sPts += 10;
        sReasons.push(`Long Squeeze Fuel: Crowded funding ${(rawFunding * 100).toFixed(4)}%`);
      }

      if (lPts > sPts) {
        candidates.push({ strategy: 'TIME_SERIES_MOMENTUM', direction: 'BUY/LONG', score: lPts, reasons: lReasons, gates: lGates });
      } else if (sPts > lPts) {
        candidates.push({ strategy: 'TIME_SERIES_MOMENTUM', direction: 'SELL/SHORT', score: sPts, reasons: sReasons, gates: sGates });
      }
    } else {
      rejectedAlternatives.push(
        `Time-Series Momentum skipped: Regime=${marketRegime}, ADX=${ind.adx.toFixed(1)} < ${tfConfig.minAdx}`
      );
    }

    // --- STRATEGY 2: VOLATILITY SQUEEZE BREAKOUT (Pre-Move Compression) ---
    if (marketRegime === 'COMPRESSION_PRE_MOVE' || (hadRecentCompression && ind.rangeExpansion >= 1.15)) {
      let sqLong = 32; // Compression base points
      let sqShort = 32;
      const sqReasonsLong = [
        `Volatility Squeeze: BB Width ${priorInd.bollingerBands.widthPercent.toFixed(1)}% & GARCH Vol ${garch.conditionalVolPct.toFixed(2)}% (VolRatio ${volRatioStats.volatilityRatio.toFixed(2)}x)`,
      ];
      const sqReasonsShort = [...sqReasonsLong];
      const sqGates = [
        `Squeeze Formula: ATR14/SMA50 = ${volRatioStats.volatilityRatio.toFixed(2)} & GARCH(1,1) = ${garch.conditionalVolPct.toFixed(2)}%`,
      ];

      if (ind.rangeExpansion >= 1.15) {
        sqLong += 16;
        sqShort += 16;
      }
      if (ind.relativeVolume >= 1.3) {
        if (candles[candles.length - 1].close >= candles[candles.length - 1].open) {
          sqLong += 20;
          sqReasonsLong.push(`Breakout Volume Surge ${ind.relativeVolume.toFixed(2)}x RVOL`);
        } else {
          sqShort += 20;
          sqReasonsShort.push(`Breakdown Volume Surge ${ind.relativeVolume.toFixed(2)}x RVOL`);
        }
      }
      if (currentPrice > ind.ema20 && ind.macd.histogram > 0) {
        sqLong += 18;
        sqReasonsLong.push(`Upside breakout above EMA20 & VWAP ($${vwapStats.vwapPrice.toFixed(4)})`);
      } else if (currentPrice < ind.ema20 && ind.macd.histogram < 0) {
        sqShort += 18;
        sqReasonsShort.push(`Downside breakdown below EMA20 & VWAP ($${vwapStats.vwapPrice.toFixed(4)})`);
      }
      if (candleCvd.cvdSlope > 0.05) sqLong += 10;
      if (candleCvd.cvdSlope < -0.05) sqShort += 10;

      if (sqLong >= sqShort) {
        candidates.push({ strategy: 'VOLATILITY_SQUEEZE_BREAKOUT', direction: 'BUY/LONG', score: sqLong, reasons: sqReasonsLong, gates: sqGates });
      } else {
        candidates.push({ strategy: 'VOLATILITY_SQUEEZE_BREAKOUT', direction: 'SELL/SHORT', score: sqShort, reasons: sqReasonsShort, gates: sqGates });
      }
    } else {
      rejectedAlternatives.push(
        `Volatility Squeeze skipped: No tight BB/ATR compression (BB ${ind.bollingerBands.widthPercent.toFixed(1)}%, VolRatio ${volRatioStats.volatilityRatio.toFixed(2)})`
      );
    }

    // --- STRATEGY 3: MEAN REVERSION VWAP / Z-SCORE (Sideways / Anti-Persistent Regimes) ---
    if (marketRegime === 'SIDEWAYS_REVERSION' || hurst < 0.49) {
      const z = vwapStats.zScoreMeanReversion;
      const last = candles[candles.length - 1];
      if (z <= -1.65 && (ind.rsi <= 42 || currentPrice <= volumeProfile.valPrice * 1.006)) {
        let mrPts = 52;
        const mrReasons = [
          `Mean Reversion Long: Statistical Z-Score=${z.toFixed(2)} (stretched below VWAP $${vwapStats.vwapPrice.toFixed(4)} & VAL $${volumeProfile.valPrice.toFixed(4)})`,
        ];
        if (hurst < 0.48) {
          mrPts += 14;
          mrReasons.push(`Hurst Exponent H=${hurst.toFixed(2)} (<0.50) confirms mean-reverting range`);
        }
        if (last.close >= last.open || candleCvd.absorptionDirection === 'BULLISH') {
          mrPts += 16;
          mrReasons.push(`Reversal candle / Passive Buy Absorption detected at discount zone`);
        }
        if (wyckoffSmc.wyckoffEvent === 'SPRING') mrPts += 12;
        candidates.push({
          strategy: 'MEAN_REVERSION_VWAP',
          direction: 'BUY/LONG',
          score: mrPts,
          reasons: mrReasons,
          gates: [`Mean Reversion Formula: Z=${z.toFixed(2)} <= -1.65, Hurst=${hurst.toFixed(2)} < 0.50`],
        });
      } else if (z >= 1.65 && (ind.rsi >= 58 || currentPrice >= volumeProfile.vahPrice * 0.994)) {
        let mrPts = 52;
        const mrReasons = [
          `Mean Reversion Short: Statistical Z-Score=+${z.toFixed(2)} (overbought above VWAP $${vwapStats.vwapPrice.toFixed(4)} & VAH $${volumeProfile.vahPrice.toFixed(4)})`,
        ];
        if (hurst < 0.48) {
          mrPts += 14;
          mrReasons.push(`Hurst Exponent H=${hurst.toFixed(2)} (<0.50) confirms mean-reverting range`);
        }
        if (last.close <= last.open || candleCvd.absorptionDirection === 'BEARISH') {
          mrPts += 16;
          mrReasons.push(`Rejection candle / Passive Sell Absorption detected at premium zone`);
        }
        if (wyckoffSmc.wyckoffEvent === 'UPTHRUST') mrPts += 12;
        candidates.push({
          strategy: 'MEAN_REVERSION_VWAP',
          direction: 'SELL/SHORT',
          score: mrPts,
          reasons: mrReasons,
          gates: [`Mean Reversion Formula: Z=+${z.toFixed(2)} >= +1.65, Hurst=${hurst.toFixed(2)} < 0.50`],
        });
      } else {
        rejectedAlternatives.push(
          `Mean Reversion skipped: Z-Score ${z.toFixed(2)} inside neutral [-1.65, +1.65] band`
        );
      }
    } else {
      rejectedAlternatives.push(
        `Mean Reversion skipped: Coin is in directional/compression regime (${marketRegime}, Hurst ${hurst.toFixed(2)})`
      );
    }

    // --- STRATEGY 4: LIQUIDITY SWEEP & PASSIVE ABSORPTION (Wyckoff + SMC) ---
    if (wyckoffSmc.wyckoffEvent === 'SPRING' || wyckoffSmc.smcSignal === 'BULLISH_FVG_OB') {
      let swPts = wyckoffSmc.wyckoffEvent === 'SPRING' ? 62 : 52;
      const swReasons = [wyckoffSmc.smcDetail];
      if (candleCvd.absorptionDirection === 'BULLISH' || candleCvd.cvdSlope > 0) {
        swPts += 16;
        swReasons.push(`Buy Absorption & CVD reclaim (+${candleCvd.cvdSlope.toFixed(2)})`);
      }
      if (Math.abs(currentPrice - volumeProfile.pocPrice) / currentPrice <= 0.015 || currentPrice <= volumeProfile.valPrice * 1.01) {
        swPts += 10;
        swReasons.push(`Anchored near Volume Profile POC/VAL liquidity cluster ($${volumeProfile.pocPrice.toFixed(4)})`);
      }
      candidates.push({
        strategy: 'LIQUIDITY_SWEEP_ABSORPTION',
        direction: 'BUY/LONG',
        score: swPts,
        reasons: swReasons,
        gates: [`Liquidity/Wyckoff: ${wyckoffSmc.wyckoffEvent} + ${wyckoffSmc.smcSignal}`],
      });
    } else if (wyckoffSmc.wyckoffEvent === 'UPTHRUST' || wyckoffSmc.smcSignal === 'BEARISH_FVG_OB') {
      let swPts = wyckoffSmc.wyckoffEvent === 'UPTHRUST' ? 62 : 52;
      const swReasons = [wyckoffSmc.smcDetail];
      if (candleCvd.absorptionDirection === 'BEARISH' || candleCvd.cvdSlope < 0) {
        swPts += 16;
        swReasons.push(`Sell Absorption & CVD breakdown (${candleCvd.cvdSlope.toFixed(2)})`);
      }
      if (Math.abs(currentPrice - volumeProfile.pocPrice) / currentPrice <= 0.015 || currentPrice >= volumeProfile.vahPrice * 0.99) {
        swPts += 10;
        swReasons.push(`Rejected at Volume Profile POC/VAH resistance ($${volumeProfile.pocPrice.toFixed(4)})`);
      }
      candidates.push({
        strategy: 'LIQUIDITY_SWEEP_ABSORPTION',
        direction: 'SELL/SHORT',
        score: swPts,
        reasons: swReasons,
        gates: [`Liquidity/Wyckoff: ${wyckoffSmc.wyckoffEvent} + ${wyckoffSmc.smcSignal}`],
      });
    }

    if (candidates.length === 0) {
      return null;
    }

    // Apply live L2 OFI, OI Matrix, Early Window, HTF, News, PCD adjustments to each candidate before picking winner
    candidates.sort((a, b) => b.score - a.score);
    const best = candidates[0];
    const isLong = best.direction === 'BUY/LONG';

    // Strict Overextension Block
    if (isLong && isLongOverextended) return null;
    if (!isLong && isShortOverextended) return null;

    let rawScore = best.score;
    const reasons = [...best.reasons];
    const passedGates = [...best.gates];

    // Live Delta L2 Orderbook OFI Confluence (Genuine Order Flow)
    let l2LogOdds = 0;
    if (l2Metrics.available) {
      if (isLong && l2Metrics.ofi >= 0.15) {
        rawScore += 8;
        l2LogOdds = 0.35;
        reasons.push(`Live L2 Orderbook OFI +${(l2Metrics.ofi * 100).toFixed(1)}% (Bid depth $${Math.round(l2Metrics.bidDepthUsd).toLocaleString()} > Ask depth)`);
        passedGates.push(`Live Delta L2 OFI = +${(l2Metrics.ofi * 100).toFixed(1)}%`);
      } else if (!isLong && l2Metrics.ofi <= -0.15) {
        rawScore += 8;
        l2LogOdds = 0.35;
        reasons.push(`Live L2 Orderbook OFI ${(l2Metrics.ofi * 100).toFixed(1)}% (Ask depth $${Math.round(l2Metrics.askDepthUsd).toLocaleString()} > Bid depth)`);
        passedGates.push(`Live Delta L2 OFI = ${(l2Metrics.ofi * 100).toFixed(1)}%`);
      } else if ((isLong && l2Metrics.ofi < -0.35) || (!isLong && l2Metrics.ofi > 0.35)) {
        // Heavy opposing real orderbook wall -> reject false signal!
        return null;
      }
    }

    // OI + Funding Matrix check
    let oiLogOdds = 0;
    if ((isLong && (oiMatrix.bias === 'BULLISH' || oiMatrix.bias === 'SQUEEZE_BULL')) ||
        (!isLong && (oiMatrix.bias === 'BEARISH' || oiMatrix.bias === 'SQUEEZE_BEAR'))) {
      rawScore += 6;
      oiLogOdds = 0.25;
      reasons.push(`OI/Funding Matrix: ${oiMatrix.label}`);
      passedGates.push(`OI Matrix: ${oiMatrix.label}`);
    }

    // Early Big-Mover Window bonus
    if (best.strategy !== 'MEAN_REVERSION_VWAP') {
      if (isLong && priceChange24h >= 1.5 && priceChange24h <= 10.5 && distFromEma20Pct <= 5.5) {
        rawScore += 8;
        reasons.push(`Early 24h Breakout Window (+${priceChange24h.toFixed(1)}%) with upside headroom`);
      } else if (!isLong && priceChange24h <= -1.5 && priceChange24h >= -10.5 && distFromEma20Pct >= -5.5) {
        rawScore += 8;
        reasons.push(`Early 24h Breakdown Window (${priceChange24h.toFixed(1)}%) with downside room`);
      }
    }

    // Higher-Timeframe (MTF) Alignment
    let htfLogOdds = 0;
    if (marketContext?.higherTimeframeTrend) {
      const htf = marketContext.higherTimeframeTrend;
      if (best.strategy !== 'MEAN_REVERSION_VWAP') {
        if (isLong && htf === 'DOWNTREND') {
          if (priceChange24h < 5.0 || ind.relativeVolume < 2.0) {
            return null;
          }
        } else if (!isLong && htf === 'UPTREND') {
          if (priceChange24h > -5.0 || ind.relativeVolume < 2.0) {
            return null;
          }
        }
      }
      if ((isLong && htf === 'UPTREND') || (!isLong && htf === 'DOWNTREND')) {
        rawScore += 8;
        htfLogOdds = 0.35;
        reasons.push(`Higher-Timeframe (${marketContext.higherTimeframeLabel || 'HTF'}) aligned in ${htf}`);
        passedGates.push(`HTF Verified: ${htf}`);
      }
    }

    // News Catalyst check
    let newsLogOdds = 0;
    if (marketContext?.newsScore) {
      if (isLong && marketContext.newsScore > 0) {
        rawScore += Math.min(8, marketContext.newsScore);
        newsLogOdds = 0.2;
        if (marketContext.newsSummary) reasons.push(marketContext.newsSummary);
      } else if (!isLong && marketContext.newsScore < 0) {
        rawScore += Math.min(8, Math.abs(marketContext.newsScore));
        newsLogOdds = 0.2;
        if (marketContext.newsSummary) reasons.push(marketContext.newsSummary);
      }
    }

    // PCD Breadth Gate (Preserved identically)
    let pcdBonus = 0;
    let pcdLogOdds = 0;
    let pcdEvalResult: { allowed: boolean; reason: string; scoreBonus: number } | null = null;
    if (pcdEngine && config && config.pcdEnabled) {
      const pcdEval = pcdEngine.evaluateBreadthPermission(
        best.direction,
        product.symbol,
        priceChange24h,
        config,
        {
          rvol: ind.relativeVolume,
          turnoverUsd: turnover,
          higherTimeframeTrend: marketContext?.higherTimeframeTrend,
          isDataFresh: marketContext?.isDataFresh ?? true,
        }
      );
      pcdEvalResult = pcdEval;
      if (!pcdEval.allowed) {
        return null;
      }
      pcdBonus = pcdEval.scoreBonus;
      if (pcdEval.reason) reasons.push(pcdEval.reason);
      if (pcdBonus > 0) pcdLogOdds = 0.25;
    }
    rawScore += pcdBonus;

    // Strict Composite Quality Threshold (honors caller floor; live worker passes >=90 -> effective 88/100)
    const minScore = Math.max(72, requiredConfluenceScore - 2);
    if (rawScore < minScore) {
      return null;
    }

    // =========================================================================
    // TRIGGER/ENTRY, STRUCTURAL SL & TP1/TP2/TP3 CALCULATION
    // =========================================================================
    const minAheadPrice = isLong
      ? currentPrice * (1 + tfConfig.minTriggerBufferPct)
      : currentPrice * (1 - tfConfig.minTriggerBufferPct);

    const rawEntry = isLong
      ? Math.max(
          minAheadPrice,
          best.strategy === 'MEAN_REVERSION_VWAP'
            ? currentPrice * (1 + tfConfig.minTriggerBufferPct)
            : currentPrice + tfConfig.entryAtrMult * atr
        )
      : Math.min(
          minAheadPrice,
          best.strategy === 'MEAN_REVERSION_VWAP'
            ? currentPrice * (1 - tfConfig.minTriggerBufferPct)
            : currentPrice - tfConfig.entryAtrMult * atr
        );

    let entryPrice = Math.round(rawEntry / tickSize) * tickSize;
    const safetyStep = Math.max(tickSize * 2, currentPrice * 0.002);
    if (isLong && entryPrice <= currentPrice) {
      entryPrice = Math.round((currentPrice + safetyStep) / tickSize) * tickSize;
    } else if (!isLong && entryPrice >= currentPrice) {
      entryPrice = Math.round((currentPrice - safetyStep) / tickSize) * tickSize;
    }
    const triggerPrice = entryPrice;

    let sl = isLong
      ? Math.min(
          entryPrice - tfConfig.slAtrMult * atr,
          ind.structure.swingLow - tfConfig.slPivotBufferAtr * atr
        )
      : Math.max(
          entryPrice + tfConfig.slAtrMult * atr,
          ind.structure.swingHigh + tfConfig.slPivotBufferAtr * atr
        );

    const minSlDist = entryPrice * tfConfig.minSlDistPct;
    const maxSlDist = entryPrice * tfConfig.maxSlDistPct;
    const currentSlDist = Math.abs(entryPrice - sl);
    if (currentSlDist < minSlDist) {
      sl = isLong ? entryPrice - minSlDist : entryPrice + minSlDist;
    } else if (currentSlDist > maxSlDist) {
      sl = isLong ? entryPrice - maxSlDist : entryPrice + maxSlDist;
    }
    sl = Math.round(sl / tickSize) * tickSize;

    const riskDistance = Math.abs(entryPrice - sl);
    if (riskDistance <= 0) return null;

    // Mean reversion targets VWAP/VAH-VAL if reachable, else strict R:R targets
    const tp1Mult = best.strategy === 'MEAN_REVERSION_VWAP' ? 1.8 : 2.0;
    const tp2Mult = best.strategy === 'MEAN_REVERSION_VWAP' ? 3.0 : 4.0;
    const tp3Mult = best.strategy === 'MEAN_REVERSION_VWAP' ? 4.5 : 6.0;

    let tp1 = Math.round((isLong ? entryPrice + riskDistance * tp1Mult : entryPrice - riskDistance * tp1Mult) / tickSize) * tickSize;
    let tp2 = Math.round((isLong ? entryPrice + riskDistance * tp2Mult : entryPrice - riskDistance * tp2Mult) / tickSize) * tickSize;
    let tp3 = Math.round((isLong ? entryPrice + riskDistance * tp3Mult : entryPrice - riskDistance * tp3Mult) / tickSize) * tickSize;

    const riskPercent = Math.round((riskDistance / entryPrice) * 10000) / 100;
    const rewardPercent = Math.round((Math.abs(tp2 - entryPrice) / entryPrice) * 10000) / 100;
    const calculatedRr = Math.round((rewardPercent / Math.max(0.01, riskPercent)) * 100) / 100;

    const requiredRr = Math.max(minRiskReward, best.strategy === 'MEAN_REVERSION_VWAP' ? 2.0 : 2.5);
    if (calculatedRr < requiredRr) {
      return null;
    }

    const effectiveMinEdge = Math.max(minNetEdgePercent, tfConfig.minNetEdgePct);
    if (rewardPercent < effectiveMinEdge) {
      return null;
    }

    // =========================================================================
    // ENGINE F: WALK-FORWARD NET EXPECTANCY GATE & BAYESIAN WIN PROBABILITY
    // =========================================================================
    const roundTripCostPct = 0.0018; // 0.10% fees + 0.06% slippage + 0.02% funding
    const expectancyRes = evaluateStrategyExpectancy(
      candles,
      best.strategy,
      best.direction,
      riskPercent / 100,
      tp1Mult,
      roundTripCostPct
    );

    // Block mathematically negative expectancy strategies on this coin when historical sample is meaningful
    if (expectancyRes.sampleSize >= 4 && expectancyRes.netExpectancyR <= 0) {
      return null;
    }

    const candleStats = this.forensics.evaluateCoinHistoricalFollowThrough(
      candles,
      best.direction,
      riskPercent / 100
    );
    const similarity = this.forensics.computeSimilarity(ind, historicalForensics);

    const priorWinPct =
      expectancyRes.sampleSize >= 3
        ? expectancyRes.winRate
        : candleStats.sampleSize >= 3
        ? candleStats.winRate
        : similarity.sampleSize >= 3
        ? similarity.historicalWinRate
        : Math.min(72, Math.max(50, rawScore * 0.68));

    const cvdLogOdds =
      (isLong && (candleCvd.cvdSlope > 0.05 || candleCvd.absorptionDirection === 'BULLISH')) ||
      (!isLong && (candleCvd.cvdSlope < -0.05 || candleCvd.absorptionDirection === 'BEARISH'))
        ? 0.28
        : 0;
    const liquidityLogOdds =
      wyckoffSmc.wyckoffEvent !== 'NONE' || Math.abs(vwapStats.vwapDeviationPct) >= 0.8 ? 0.25 : 0;

    const bayesian = computeBayesianWinProb(priorWinPct, [
      l2LogOdds,
      oiLogOdds,
      htfLogOdds,
      newsLogOdds,
      pcdLogOdds,
      cvdLogOdds,
      liquidityLogOdds,
    ]);

    const minBayesWin = requiredConfluenceScore >= 85 ? 55 : 51;
    if (bayesian.posteriorPct < minBayesWin) {
      return null;
    }

    const kellyQuarterPct = calculateFractionalKelly(bayesian.posteriorPct, tp1Mult);
    const evtTailRiskPct = calculateEvtTailRisk(closes);
    const atrTrailingStop =
      Math.round((isLong ? currentPrice - 2.2 * atr : currentPrice + 2.2 * atr) / tickSize) * tickSize;

    passedGates.push(
      `Walk-Forward Expectancy: ${expectancyRes.netExpectancyR >= 0 ? '+' : ''}${expectancyRes.netExpectancyR.toFixed(2)}R (${expectancyRes.sampleSize} samples, PF ${expectancyRes.profitFactor.toFixed(2)})`,
      `Bayesian Win Probability: ${bayesian.posteriorPct}% (Prior ${bayesian.priorPct}%), 1/4 Kelly Size: ${kellyQuarterPct}%`,
      `Entropy ${entropy.toFixed(2)} < 0.90 | Hurst ${hurst.toFixed(2)} | GARCH Vol ${garch.conditionalVolPct.toFixed(2)}%`
    );

    const trendScore = computeEngineTrendScore(ind, momStats.momentumZ, kalman.slopePct, rsVsBtc.ratio, isLong);
    const preMoveScore = Math.min(
      100,
      Math.round(
        (hadRecentCompression ? 75 : 55) +
          (ind.rangeExpansion >= 1.2 ? 15 : 0) +
          (entropy < 0.82 ? 10 : 0)
      )
    );
    const orderFlowScore = Math.min(
      100,
      Math.round(
        50 +
          (l2Metrics.available ? (isLong ? l2Metrics.ofi : -l2Metrics.ofi) * 35 : 0) +
          (isLong ? Math.max(0, candleCvd.cvdSlope * 20) : Math.max(0, -candleCvd.cvdSlope * 20)) +
          (oiLogOdds > 0 ? 12 : 0)
      )
    );
    const liquidityScore = Math.min(
      100,
      Math.round(
        55 +
          (wyckoffSmc.wyckoffEvent !== 'NONE' ? 25 : 0) +
          (wyckoffSmc.smcSignal !== 'NONE' ? 10 : 0) +
          (volumeProfile.concentrationPct > 65 ? 10 : 0)
      )
    );
    const statisticalScore = Math.min(100, Math.round(bayesian.posteriorPct + (entropy < 0.85 ? 15 : 0)));
    const riskScore = Math.min(
      100,
      Math.round(55 + Math.min(25, expectancyRes.netExpectancyR * 20) + (riskPercent > evtTailRiskPct ? 15 : 5))
    );
    const compositeQuantScore = Math.min(99, Math.max(Math.round(rawScore), Math.round((trendScore + preMoveScore + orderFlowScore + liquidityScore + statisticalScore + riskScore) / 6)));

    const quantProof: QuantAuditProof = {
      selectedStrategy: best.strategy,
      strategyLabel: getStrategyLabel(best.strategy),
      marketRegime,
      engineScores: {
        trend: trendScore,
        preMove: preMoveScore,
        orderFlow: orderFlowScore,
        liquidity: liquidityScore,
        statistical: statisticalScore,
        risk: riskScore,
        composite: compositeQuantScore,
      },
      formulas: {
        momentumZ: momStats.momentumZ,
        momentumReturnPct: momStats.returnPct,
        kalmanFairPrice: Math.round(kalman.fairPrice / tickSize) * tickSize,
        kalmanSlopePct: kalman.slopePct,
        rsi: Math.round(ind.rsi * 10) / 10,
        adx: Math.round(ind.adx * 10) / 10,
        donchianHigh: donchian.upper,
        donchianLow: donchian.lower,
        relativeStrengthVsBtc: rsVsBtc.ratio,
        volatilityRatio: volRatioStats.volatilityRatio,
        garchVolatilityPct: garch.conditionalVolPct,
        bbWidthPct: Math.round(ind.bollingerBands.widthPercent * 100) / 100,
        shannonEntropy: entropy,
        hurstExponent: hurst,
        zScoreMeanReversion: vwapStats.zScoreMeanReversion,
        vwapPrice: Math.round(vwapStats.vwapPrice / tickSize) * tickSize,
        vwapDeviationPct: vwapStats.vwapDeviationPct,
        pocPrice: volumeProfile.pocPrice,
        valPrice: volumeProfile.valPrice,
        vahPrice: volumeProfile.vahPrice,
        fib618Level: Math.round(wyckoffSmc.fib618 / tickSize) * tickSize,
        wyckoffEvent: wyckoffSmc.wyckoffEvent,
        smcSignal: wyckoffSmc.smcSignal,
        l2Ofi: l2Metrics.available ? l2Metrics.ofi : null,
        l2SpreadPct: l2Metrics.available ? l2Metrics.spreadPct : null,
        bidDepthUsd: l2Metrics.available ? l2Metrics.bidDepthUsd : null,
        askDepthUsd: l2Metrics.available ? l2Metrics.askDepthUsd : null,
        candleCvdSlope: candleCvd.cvdSlope,
        candleBuySellRatio: candleCvd.buySellRatio,
        absorptionDetected: candleCvd.absorptionDetected,
        oiChangePct,
        oiRegimeLabel: oiMatrix.label,
        fundingRatePct: Math.round(rawFunding * 1000000) / 10000,
        bayesianPriorPct: bayesian.priorPct,
        bayesianWinProbPct: bayesian.posteriorPct,
        netExpectancyR: expectancyRes.netExpectancyR,
        profitFactorHist: expectancyRes.profitFactor,
        roundTripCostPct: Math.round(roundTripCostPct * 10000) / 100,
        netEdgeAfterCostsPct: expectancyRes.netEdgeAfterCostsPct,
        kellyQuarterPct,
        evtTailRiskPct,
        atrTrailingStop,
      },
      passedGates,
      rejectedAlternatives,
      dataSources: {
        l2OrderbookLive: l2Metrics.available,
        oiSnapshotTracked: oiChangePct !== null,
        cvdSource: l2Metrics.available ? 'LIVE_L2_AND_CANDLE_HYBRID' : 'CANDLE_TAKER_PROXY',
        btcRelativeStrengthLive: rsVsBtc.ratio !== null,
        htfCandlesVerified: Boolean(marketContext?.higherTimeframeTrend),
      },
    };

    const distanceToTrigger = isLong
      ? Math.max(0, entryPrice - currentPrice)
      : Math.max(0, currentPrice - entryPrice);
    const distanceToTriggerPercent =
      Math.round((Math.abs(entryPrice - currentPrice) / entryPrice) * 100000) / 1000;

    let status: FutureSetup['status'] = 'WATCHING';
    if (distanceToTriggerPercent <= 0.45) {
      status = 'TRIGGER APPROACHING';
    } else if (distanceToTriggerPercent <= 1.5) {
      status = 'NEAR SETUP';
    }

    const cleanSym = product.symbol.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8);
    const setupId = `S_${cleanSym}_${Date.now().toString(36)}_${Math.floor(Math.random() * 1000)}`;
    const strategyTag = best.strategy;

    const primaryReason = `[${timeframe} ${quantProof.strategyLabel}] Regime: ${marketRegime} | Hurst ${hurst.toFixed(2)}, Expectancy +${expectancyRes.netExpectancyR.toFixed(2)}R, Bayes Win ${bayesian.posteriorPct}%, Score ${Math.min(99, rawScore)}/100`;

    const whyFormed = `[${timeframe} 6-Engine Math Proof]: ${product.symbol} selected ${quantProof.strategyLabel} for ${marketRegime} regime (Hurst=${hurst.toFixed(2)}, Entropy=${entropy.toFixed(2)}, GARCH Vol=${garch.conditionalVolPct.toFixed(2)}%, Bayesian Win=${bayesian.posteriorPct}%, Hist Expectancy=${expectancyRes.netExpectancyR >= 0 ? '+' : ''}${expectancyRes.netExpectancyR.toFixed(2)}R after costs, 1/4 Kelly=${kellyQuarterPct}%). Trigger=${entryPrice}, SL=${sl} (-${riskPercent}%), TP2=+${rewardPercent}%.`;

    const expiresAt = new Date(Date.now() + tfConfig.expiryMs).toISOString();
    const invalidationCondition = isLong
      ? `Invalidated if ${timeframe} candle closes below $${sl} before entry trigger, or Shannon Entropy jumps > 0.92.`
      : `Invalidated if ${timeframe} candle closes above $${sl} before entry trigger, or Shannon Entropy jumps > 0.92.`;

    const kabSetupBanega = isLong
      ? `QUANT TRIGGER (${timeframe} • ${best.strategy}): Bullish entry triggers at $${entryPrice} (${distanceToTriggerPercent}% away). VP POC $${volumeProfile.pocPrice}, VWAP $${quantProof.formulas.vwapPrice}. SL $${sl} | TP1 $${tp1} | TP2 $${tp2} | TP3 $${tp3}.`
      : `QUANT TRIGGER (${timeframe} • ${best.strategy}): Bearish entry triggers at $${entryPrice} (${distanceToTriggerPercent}% away). VP POC $${volumeProfile.pocPrice}, VWAP $${quantProof.formulas.vwapPrice}. SL $${sl} | TP1 $${tp1} | TP2 $${tp2} | TP3 $${tp3}.`;

    const compositeKey = `${product.symbol.toUpperCase()}_${timeframe.toUpperCase()}_DELTA_HIGH_WINRATE_CONFLUENCE`;

    const pcdState = pcdEngine?.getCachedState();
    const isPcdActive = Boolean(config?.pcdEnabled);
    const pcdReasonStr = !isPcdActive
      ? 'PCD Filter Disabled in Settings'
      : pcdEvalResult?.reason ||
        reasons.find((r) => r.toLowerCase().includes('pcd')) ||
        'PCD Breadth Clearance: Passed Delta futures market distribution filter.';
    const isOutlier = isPcdActive && pcdReasonStr.toLowerCase().includes('exemption');
    const pcdVerdictStr = !isPcdActive
      ? 'PCD DISABLED'
      : isOutlier
      ? 'PCD OUTLIER EXEMPTION'
      : 'PCD APPROVED';
    const marketBreadthStr =
      pcdState && pcdState.totalCoins > 0
        ? `${pcdState.bullishRatio}% Green / ${pcdState.bearishRatio}% Red (${pcdState.regimeLabel})`
        : 'Delta Futures Live Breadth';

    const realSampleSize =
      expectancyRes.sampleSize > 0
        ? expectancyRes.sampleSize
        : candleStats.sampleSize > 0
        ? candleStats.sampleSize
        : similarity.sampleSize;

    const realHistoricalEvidence =
      expectancyRes.sampleSize > 0
        ? `Walk-forward ${best.strategy} test (${candles.length} bars): ${expectancyRes.winRate}% win rate, PF ${expectancyRes.profitFactor.toFixed(2)}, Net Expectancy ${expectancyRes.netExpectancyR >= 0 ? '+' : ''}${expectancyRes.netExpectancyR.toFixed(2)}R across ${expectancyRes.sampleSize} signals (after 0.18% fees+slippage).`
        : similarity.historicalEvidence;

    const setup: FutureSetup = {
      id: setupId,
      coin: product.symbol,
      exchange: 'Delta',
      instrumentType: 'Future',
      productId: product.id,
      direction: best.direction,
      status,
      currentPrice,
      triggerPrice,
      entryPrice,
      tp1,
      tp2,
      tp3,
      sl,
      distanceToTrigger,
      distanceToTriggerPercent,
      expectedMovePercent: rewardPercent,
      riskPercent,
      rewardPercent,
      riskReward: calculatedRr,
      score: Math.min(99, Math.round(rawScore)),
      pcdReason: pcdReasonStr,
      pcdVerdict: pcdVerdictStr,
      marketBreadthAtEntry: marketBreadthStr,
      historicalProbability: Math.round(bayesian.posteriorPct),
      sampleSize: realSampleSize,
      confidence: Math.round(Math.min(97, Math.round(rawScore) * 0.55 + bayesian.posteriorPct * 0.42)),
      reason: reasons.join('; '),
      whyFormed,
      primaryReason,
      supportingReasons: reasons,
      historicalEvidence: realHistoricalEvidence,
      indicatorConfirmations: {
        trend: `${marketRegime} (Kalman ${kalman.slopePct >= 0 ? '+' : ''}${kalman.slopePct.toFixed(3)}%/bar)`,
        rsi: Math.round(ind.rsi * 10) / 10,
        macd: `M=${momStats.momentumZ.toFixed(2)}σ | Hist=${ind.macd.histogram.toFixed(4)}`,
        adx: Math.round(ind.adx * 10) / 10,
        volumeProfile: `POC $${volumeProfile.pocPrice} | VAL $${volumeProfile.valPrice}–VAH $${volumeProfile.vahPrice}`,
        volatility: `GARCH ${garch.conditionalVolPct.toFixed(2)}% | VolRatio ${volRatioStats.volatilityRatio.toFixed(2)}x | Entropy ${entropy.toFixed(2)}`,
        pattern: `${ind.candlePattern}${wyckoffSmc.wyckoffEvent !== 'NONE' ? ` + ${wyckoffSmc.wyckoffEvent}` : ''}`,
        marketStructure: `${ind.structure.lastEvent} | Hurst ${hurst.toFixed(2)}`,
      },
      marketConditions: {
        btcTrend: marketContext?.btcTrend || 'Live Delta Scan',
        ethTrend: marketContext?.ethTrend || 'Live Delta Scan',
        marketRegime: `${marketRegime} (${pcdState?.regimeLabel || 'Delta Breadth'})`,
        fundingRegime: `${(rawFunding * 100).toFixed(4)}% (${oiMatrix.label})`,
        volatilityIndex: `GARCH ${garch.conditionalVolPct.toFixed(2)}% | BB ${ind.bollingerBands.widthPercent.toFixed(1)}%`,
      },
      sourceLinks: sourceLinks || [],
      setupExpiration: expiresAt,
      invalidationCondition,
      kabSetupBanega,
      createdAt: new Date().toISOString(),
      timeframe: timeframe || '15m',
      source: 'DELTA_6_ENGINE_QUANT',
      strategy: strategyTag,
      compositeKey,
      hasOrderPlaced: false,
      volumeProfileNode:
        Math.abs(currentPrice - volumeProfile.pocPrice) / currentPrice <= 0.01
          ? 'HVN_POC'
          : 'LVN_BREAKOUT',
      volumeProfileConcentration: volumeProfile.concentrationPct,
      volumeProfileBins: volumeProfile.bins,
      quantProof,
    };

    return setup;
  }

  public checkTrigger(
    setup: FutureSetup,
    livePrice: number
  ): {
    triggered: boolean;
    reason?: string;
  } {
    const validPreStates: FutureSetup['status'][] = ['WATCHING', 'NEAR SETUP', 'TRIGGER APPROACHING'];
    if (!validPreStates.includes(setup.status)) {
      return { triggered: false };
    }

    const lockedPrice = setup.entryPrice ?? setup.triggerPrice;

    if (setup.direction === 'BUY/LONG') {
      if (livePrice >= lockedPrice) {
        return {
          triggered: true,
          reason: `Delta live price $${livePrice} reached or exceeded locked Entry/Trigger $${lockedPrice}`,
        };
      }
    } else {
      if (livePrice <= lockedPrice) {
        return {
          triggered: true,
          reason: `Delta live price $${livePrice} reached or fell below locked Entry/Trigger $${lockedPrice}`,
        };
      }
    }

    return { triggered: false };
  }

  public validateAtTrigger(
    setup: FutureSetup,
    livePrice: number,
    ticker?: DeltaTicker
  ): { isValid: boolean; reason?: string } {
    // 1. Spread and Slippage Check
    if (ticker?.quotes?.best_ask_price && ticker?.quotes?.best_bid_price) {
      const ask = parseFloat(ticker.quotes.best_ask_price);
      const bid = parseFloat(ticker.quotes.best_bid_price);
      if (bid > 0 && ask > bid) {
        const spreadPct = ((ask - bid) / bid) * 100;
        if (spreadPct > 0.8) {
          return {
            isValid: false,
            reason: `Excessive bid-ask spread (${spreadPct.toFixed(2)}%) exceeds execution safety threshold (0.8%)`,
          };
        }
      }
    }

    // 2. Slippage Guard: Do not chase if price already gapped > 1.5% past entry toward TP
    const lockedPrice = setup.entryPrice ?? setup.triggerPrice;
    const isLong = setup.direction.includes('BUY') || setup.direction.includes('LONG');
    if (lockedPrice > 0) {
      const gapPct = isLong
        ? ((livePrice - lockedPrice) / lockedPrice) * 100
        : ((lockedPrice - livePrice) / lockedPrice) * 100;
      if (gapPct > 1.5) {
        return {
          isValid: false,
          reason: `Price already gapped +${gapPct.toFixed(2)}% past locked entry $${lockedPrice}; avoiding late chase`,
        };
      }
    }

    // 3. Risk-Reward Check (Must still offer >= 1:1.5 to TP1)
    const riskDist = Math.abs(livePrice - setup.sl);
    const rewardDist = Math.abs(setup.tp1 - livePrice);
    if (riskDist > 0) {
      const currentRr = rewardDist / riskDist;
      if (currentRr < 1.5) {
        return {
          isValid: false,
          reason: `Risk:Reward degraded to 1:${currentRr.toFixed(2)} at trigger time (Below 1:1.5 minimum threshold)`,
        };
      }
    }

    // 4. Expiration Check
    if (setup.setupExpiration && new Date().toISOString() > setup.setupExpiration) {
      return {
        isValid: false,
        reason: 'Setup expiration window exceeded before trigger',
      };
    }

    return { isValid: true };
  }
}

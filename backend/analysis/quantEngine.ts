import type { Candle, IndicatorSuite } from './indicators.js';
import { calculateATR } from './indicators.js';
import type { QuantMarketRegime, QuantStrategyType } from '../../src/types/index.js';

export interface OrderbookDepthSnapshot {
  buy: Array<{ price: number; size: number }>;
  sell: Array<{ price: number; size: number }>;
  latencyMs?: number;
}

export interface L2OrderFlowMetrics {
  available: boolean;
  ofi: number; // [-1, +1]
  spreadPct: number;
  bidDepthUsd: number;
  askDepthUsd: number;
  bestBid: number;
  bestAsk: number;
}

export interface VolumeProfileResult {
  pocPrice: number;
  valPrice: number;
  vahPrice: number;
  hvnNodes: number[];
  lvnNodes: number[];
  concentrationPct: number;
  bins: Array<{ price: number; volumePct: number; isPOC?: boolean }>;
}

export interface CandleCvdMetrics {
  cvdSeries: number[];
  cvdSlope: number; // Normalized net delta over last 5 bars
  buySellRatio: number;
  absorptionDetected: boolean;
  absorptionDirection: 'BULLISH' | 'BEARISH' | 'NONE';
}

export interface WyckoffSmcResult {
  wyckoffEvent: 'SPRING' | 'UPTHRUST' | 'ACCUMULATION_TEST' | 'DISTRIBUTION_TEST' | 'NONE';
  wyckoffDetail: string;
  smcSignal: 'BULLISH_FVG_OB' | 'BEARISH_FVG_OB' | 'LIQUIDITY_SWEEP_BULL' | 'LIQUIDITY_SWEEP_BEAR' | 'NONE';
  smcDetail: string;
  fib382: number;
  fib500: number;
  fib618: number;
  fib1618Long: number;
  fib1618Short: number;
  fvgBullZone: { low: number; high: number } | null;
  fvgBearZone: { low: number; high: number } | null;
}

export interface StrategyExpectancyResult {
  netExpectancyR: number;
  netEdgeAfterCostsPct: number;
  winRate: number;
  profitFactor: number;
  sampleSize: number;
}

// ============================================================================
// ENGINE A: TREND & MOMENTUM MATHEMATICS
// ============================================================================

/**
 * Volatility-Adjusted Time-Series Momentum: M = R_n / (sigma_n * sqrt(n))
 */
export function calculateTimeSeriesMomentum(
  closes: number[],
  lookback = 20
): { returnPct: number; momentumZ: number; realizedVolBarPct: number } {
  if (closes.length < 6) {
    return { returnPct: 0, momentumZ: 0, realizedVolBarPct: 1 };
  }
  const n = Math.min(lookback, closes.length - 1);
  const startPrice = closes[closes.length - 1 - n];
  const endPrice = closes[closes.length - 1];
  const returnRatio = startPrice > 0 ? (endPrice - startPrice) / startPrice : 0;

  const logReturns: number[] = [];
  for (let i = closes.length - n; i < closes.length; i++) {
    const prev = closes[i - 1];
    const curr = closes[i];
    if (prev > 0 && curr > 0) {
      logReturns.push(Math.log(curr / prev));
    }
  }
  const mean =
    logReturns.length > 0 ? logReturns.reduce((a, b) => a + b, 0) / logReturns.length : 0;
  const variance =
    logReturns.length > 1
      ? logReturns.reduce((sum, r) => sum + Math.pow(r - mean, 2), 0) / (logReturns.length - 1)
      : 0.0001;
  const sigmaBar = Math.max(0.0005, Math.sqrt(variance));
  const sigmaHorizon = sigmaBar * Math.sqrt(Math.max(1, logReturns.length));

  return {
    returnPct: Math.round(returnRatio * 10000) / 100,
    momentumZ: Math.round((returnRatio / sigmaHorizon) * 100) / 100,
    realizedVolBarPct: Math.round(sigmaBar * 10000) / 100,
  };
}

/**
 * Adaptive 1D Kalman Filter for Fair Price & Noise-Free Slope
 */
export function calculateKalmanFilter(
  closes: number[],
  processNoiseQ = 0.00015,
  measurementNoiseR = 0.0025
): { fairPrice: number; gain: number; slopePct: number } {
  if (!closes.length) return { fairPrice: 0, gain: 0.5, slopePct: 0 };
  let x = closes[0];
  let p = 1.0;
  let k = 0.5;
  let prevX = x;

  // Normalize variance relative to initial price scale so Q/R remain scale-invariant across BTC ($90k) and altcoins ($0.02)
  const scaleRef = Math.max(1e-9, closes[0]);
  const qScaled = processNoiseQ * scaleRef * scaleRef;
  const rScaled = measurementNoiseR * scaleRef * scaleRef;

  const recentStates: number[] = [];
  for (let i = 0; i < closes.length; i++) {
    const z = closes[i];
    const pPred = p + qScaled;
    k = pPred / (pPred + rScaled);
    x = x + k * (z - x);
    p = (1 - k) * pPred;
    recentStates.push(x);
  }

  const slopeLookback = Math.min(5, recentStates.length - 1);
  prevX = recentStates[recentStates.length - 1 - slopeLookback] || x;
  const slopePct =
    prevX > 0 && slopeLookback > 0
      ? ((x - prevX) / prevX / slopeLookback) * 100
      : 0;

  return {
    fairPrice: x,
    gain: Math.round(k * 1000) / 1000,
    slopePct: Math.round(slopePct * 1000) / 1000,
  };
}

/**
 * Donchian Channel Breakout Bands
 */
export function calculateDonchian(
  candles: Candle[],
  period = 20
): { upper: number; lower: number; mid: number; priorUpper: number; priorLower: number } {
  if (!candles.length) {
    return { upper: 0, lower: 0, mid: 0, priorUpper: 0, priorLower: 0 };
  }
  const slice = candles.slice(-period);
  const priorSlice = candles.slice(Math.max(0, candles.length - period - 1), -1);
  const upper = Math.max(...slice.map((c) => c.high));
  const lower = Math.min(...slice.map((c) => c.low));
  const priorUpper = priorSlice.length > 0 ? Math.max(...priorSlice.map((c) => c.high)) : upper;
  const priorLower = priorSlice.length > 0 ? Math.min(...priorSlice.map((c) => c.low)) : lower;
  return {
    upper,
    lower,
    mid: (upper + lower) / 2,
    priorUpper,
    priorLower,
  };
}

/**
 * Relative Strength vs Benchmark (BTC): RS = (1 + R_coin) / (1 + R_btc)
 */
export function calculateRelativeStrengthVsBtc(
  coinCloses: number[],
  btcCloses?: number[],
  lookback = 20
): { ratio: number | null; alphaPct: number | null } {
  if (!btcCloses || btcCloses.length < lookback + 1 || coinCloses.length < lookback + 1) {
    return { ratio: null, alphaPct: null };
  }
  const cStart = coinCloses[coinCloses.length - 1 - lookback];
  const cEnd = coinCloses[coinCloses.length - 1];
  const bStart = btcCloses[btcCloses.length - 1 - lookback];
  const bEnd = btcCloses[btcCloses.length - 1];
  if (cStart <= 0 || bStart <= 0) return { ratio: null, alphaPct: null };

  const rCoin = (cEnd - cStart) / cStart;
  const rBtc = (bEnd - bStart) / bStart;
  const ratio = (1 + rCoin) / Math.max(0.1, 1 + rBtc);
  return {
    ratio: Math.round(ratio * 1000) / 1000,
    alphaPct: Math.round((rCoin - rBtc) * 10000) / 100,
  };
}

// ============================================================================
// ENGINE B: PRE-MOVE VOLATILITY & ENTROPY
// ============================================================================

/**
 * Volatility Ratio: ATR_14 / SMA(ATR_14, 50)
 */
export function calculateVolatilityRatio(candles: Candle[]): {
  atrCurrent: number;
  atrMean: number;
  volatilityRatio: number;
} {
  if (candles.length < 18) {
    return { atrCurrent: 0, atrMean: 0, volatilityRatio: 1.0 };
  }
  const atrSeries = calculateATR(candles, 14);
  const atrCurrent = atrSeries[atrSeries.length - 1] || 0;
  const lookback = atrSeries.slice(Math.max(14, atrSeries.length - 50));
  const atrMean =
    lookback.length > 0 ? lookback.reduce((a, b) => a + b, 0) / lookback.length : atrCurrent;
  const volatilityRatio = atrMean > 0 ? atrCurrent / atrMean : 1.0;
  return {
    atrCurrent,
    atrMean,
    volatilityRatio: Math.round(volatilityRatio * 100) / 100,
  };
}

/**
 * GARCH(1,1) Conditional Volatility Forecast
 * sigma_t^2 = omega + alpha * r_{t-1}^2 + beta * sigma_{t-1}^2
 */
export function calculateGarch11(
  closes: number[],
  alpha = 0.12,
  beta = 0.82
): { conditionalVolPct: number; longRunVolPct: number; volRegimeRatio: number } {
  if (closes.length < 15) {
    return { conditionalVolPct: 1.5, longRunVolPct: 1.5, volRegimeRatio: 1.0 };
  }
  const returns: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    if (closes[i - 1] > 0 && closes[i] > 0) {
      returns.push(Math.log(closes[i] / closes[i - 1]));
    }
  }
  if (returns.length < 5) {
    return { conditionalVolPct: 1.5, longRunVolPct: 1.5, volRegimeRatio: 1.0 };
  }

  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const uncondVar = Math.max(
    1e-7,
    returns.reduce((s, r) => s + Math.pow(r - mean, 2), 0) / returns.length
  );
  const omega = (1 - alpha - beta) * uncondVar;
  let sigmaSq = uncondVar;

  for (let i = 1; i < returns.length; i++) {
    const epsPrev = returns[i - 1] - mean;
    sigmaSq = omega + alpha * epsPrev * epsPrev + beta * sigmaSq;
  }

  const condVol = Math.sqrt(Math.max(1e-8, sigmaSq));
  const longRunVol = Math.sqrt(uncondVar);
  return {
    conditionalVolPct: Math.round(condVol * 10000) / 100,
    longRunVolPct: Math.round(longRunVol * 10000) / 100,
    volRegimeRatio: Math.round((condVol / Math.max(1e-6, longRunVol)) * 100) / 100,
  };
}

/**
 * Shannon Entropy H(X) normalized to [0, 1] on return distribution.
 * Near 1.0 => uniform/chaotic noise; lower values => ordered structure or strong persistence.
 */
export function calculateShannonEntropy(closes: number[], bins = 10): number {
  if (closes.length < 16) return 0.5;
  const returns: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    if (closes[i - 1] > 0) {
      returns.push((closes[i] - closes[i - 1]) / closes[i - 1]);
    }
  }
  if (returns.length < 10) return 0.5;

  const minR = Math.min(...returns);
  const maxR = Math.max(...returns);
  if (maxR - minR < 1e-8) return 0.1;

  const counts = new Array(bins).fill(0);
  const width = (maxR - minR) / bins;
  for (const r of returns) {
    const idx = Math.min(bins - 1, Math.max(0, Math.floor((r - minR) / width)));
    counts[idx]++;
  }

  let entropy = 0;
  const n = returns.length;
  for (const c of counts) {
    if (c > 0) {
      const p = c / n;
      entropy -= p * Math.log2(p);
    }
  }
  const normalized = entropy / Math.log2(bins);
  return Math.round(Math.min(1, Math.max(0, normalized)) * 1000) / 1000;
}

// ============================================================================
// ENGINE C: ORDER FLOW & MICROSTRUCTURE (REAL L2 + CANDLE PROXY)
// ============================================================================

/**
 * Real L2 Orderbook Order Flow Imbalance (OFI) from Delta Exchange /v2/l2orderbook
 */
export function computeL2OrderFlowImbalance(
  orderbook?: OrderbookDepthSnapshot | null,
  levels = 20
): L2OrderFlowMetrics {
  if (!orderbook || !orderbook.buy?.length || !orderbook.sell?.length) {
    return {
      available: false,
      ofi: 0,
      spreadPct: 0,
      bidDepthUsd: 0,
      askDepthUsd: 0,
      bestBid: 0,
      bestAsk: 0,
    };
  }

  const topBids = orderbook.buy.slice(0, levels);
  const topAsks = orderbook.sell.slice(0, levels);

  const bidDepthUsd = topBids.reduce((s, b) => s + (b.price || 0) * (b.size || 0), 0);
  const askDepthUsd = topAsks.reduce((s, a) => s + (a.price || 0) * (a.size || 0), 0);
  const totalDepth = bidDepthUsd + askDepthUsd;
  const ofi = totalDepth > 0 ? (bidDepthUsd - askDepthUsd) / totalDepth : 0;

  const bestBid = topBids[0]?.price || 0;
  const bestAsk = topAsks[0]?.price || 0;
  const spreadPct =
    bestBid > 0 && bestAsk > bestBid ? ((bestAsk - bestBid) / bestBid) * 100 : 0;

  return {
    available: true,
    ofi: Math.round(ofi * 1000) / 1000,
    spreadPct: Math.round(spreadPct * 1000) / 1000,
    bidDepthUsd: Math.round(bidDepthUsd * 100) / 100,
    askDepthUsd: Math.round(askDepthUsd * 100) / 100,
    bestBid,
    bestAsk,
  };
}

/**
 * Candle-Derived Taker CVD & Passive Absorption Proxy (explicitly labeled proxy)
 */
export function computeCandleCvdAndAbsorption(candles: Candle[]): CandleCvdMetrics {
  if (candles.length < 8) {
    return {
      cvdSeries: [],
      cvdSlope: 0,
      buySellRatio: 1,
      absorptionDetected: false,
      absorptionDirection: 'NONE',
    };
  }

  let cumulative = 0;
  const cvdSeries: number[] = [];
  const deltas: number[] = [];
  let recentBuyVol = 0;
  let recentSellVol = 0;

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const range = Math.max(1e-9, c.high - c.low);
    // Clv in [-1, +1]: +1 when close at high (aggressive buy pressure), -1 when close at low
    const clv = (2 * (c.close - c.low) - range) / range;
    const barDelta = (c.volume || 0) * clv;
    cumulative += barDelta;
    cvdSeries.push(cumulative);
    deltas.push(barDelta);

    if (i >= candles.length - 8) {
      const buyShare = ((clv + 1) / 2) * (c.volume || 0);
      const sellShare = ((1 - clv) / 2) * (c.volume || 0);
      recentBuyVol += buyShare;
      recentSellVol += sellShare;
    }
  }

  const recentCandles = candles.slice(-6);
  const avgVol =
    candles.slice(-20).reduce((s, c) => s + (c.volume || 0), 0) / Math.min(20, candles.length);
  const netDelta5 = deltas.slice(-5).reduce((a, b) => a + b, 0);
  const cvdSlope = avgVol > 0 ? netDelta5 / (avgVol * 5) : 0;
  const buySellRatio = recentSellVol > 0 ? recentBuyVol / recentSellVol : recentBuyVol > 0 ? 2.0 : 1.0;

  // Passive Absorption check: high volume (>1.35x avg) on wick/reclaim bar with tight net body against extreme
  let absorptionDetected = false;
  let absorptionDirection: 'BULLISH' | 'BEARISH' | 'NONE' = 'NONE';
  const last = candles[candles.length - 1];
  const prev = candles[candles.length - 2];
  const lastRange = Math.max(1e-9, last.high - last.low);
  const lowerWick = Math.min(last.open, last.close) - last.low;
  const upperWick = last.high - Math.max(last.open, last.close);

  if (avgVol > 0 && (last.volume >= avgVol * 1.35 || prev.volume >= avgVol * 1.35)) {
    if (lowerWick / lastRange >= 0.42 && last.close >= (last.low + last.high) / 2) {
      absorptionDetected = true;
      absorptionDirection = 'BULLISH';
    } else if (upperWick / lastRange >= 0.42 && last.close <= (last.low + last.high) / 2) {
      absorptionDetected = true;
      absorptionDirection = 'BEARISH';
    }
  }

  return {
    cvdSeries,
    cvdSlope: Math.round(cvdSlope * 1000) / 1000,
    buySellRatio: Math.round(buySellRatio * 100) / 100,
    absorptionDetected: absorptionDetected || recentCandles.length < 0,
    absorptionDirection,
  };
}

/**
 * 4-Quadrant OI + Price + Funding Squeeze Interpreter
 */
export function interpretOiFundingMatrix(
  priceChangePct: number,
  oiChangePct: number | null,
  fundingRate: number
): { label: string; bias: 'BULLISH' | 'BEARISH' | 'SQUEEZE_BULL' | 'SQUEEZE_BEAR' | 'NEUTRAL' } {
  if (fundingRate <= -0.0004 && priceChangePct >= 0.5) {
    return { label: 'Negative Funding Short-Squeeze Fuel', bias: 'SQUEEZE_BULL' };
  }
  if (fundingRate >= 0.0010 && priceChangePct <= -0.5) {
    return { label: 'Crowded Positive Funding Long-Flush Risk', bias: 'SQUEEZE_BEAR' };
  }
  if (oiChangePct === null) {
    return { label: 'OI Snapshot Tracking Initializing', bias: 'NEUTRAL' };
  }
  if (priceChangePct > 0.4 && oiChangePct > 0.5) {
    return { label: `New Longs Entering (+${oiChangePct.toFixed(1)}% OI)`, bias: 'BULLISH' };
  }
  if (priceChangePct > 0.4 && oiChangePct < -0.5) {
    return { label: `Short Covering Rally (${oiChangePct.toFixed(1)}% OI)`, bias: 'NEUTRAL' };
  }
  if (priceChangePct < -0.4 && oiChangePct > 0.5) {
    return { label: `New Shorts Entering (+${oiChangePct.toFixed(1)}% OI)`, bias: 'BEARISH' };
  }
  if (priceChangePct < -0.4 && oiChangePct < -0.5) {
    return { label: `Long Liquidations Unwinding (${oiChangePct.toFixed(1)}% OI)`, bias: 'NEUTRAL' };
  }
  return { label: `Balanced OI (${oiChangePct >= 0 ? '+' : ''}${oiChangePct.toFixed(1)}%)`, bias: 'NEUTRAL' };
}

// ============================================================================
// ENGINE D: LIQUIDITY, VOLUME PROFILE, VWAP, WYCKOFF & SMC
// ============================================================================

/**
 * Genuine Candle-Derived Price-Bucket Volume Profile (POC, VAH, VAL, HVN/LVN)
 */
export function computeVolumeProfile(
  candles: Candle[],
  numBins = 20,
  tickSize = 0.0001
): VolumeProfileResult {
  const window = candles.slice(-60);
  if (!window.length) {
    return { pocPrice: 0, valPrice: 0, vahPrice: 0, hvnNodes: [], lvnNodes: [], concentrationPct: 50, bins: [] };
  }
  const minLow = Math.min(...window.map((c) => c.low));
  const maxHigh = Math.max(...window.map((c) => c.high));
  const span = Math.max(1e-9, maxHigh - minLow);
  const binSize = span / numBins;
  const binVolumes = new Array(numBins).fill(0);

  for (const c of window) {
    const vol = Math.max(0.0001, c.volume || 1);
    const startIdx = Math.max(0, Math.floor((c.low - minLow) / binSize));
    const endIdx = Math.min(numBins - 1, Math.floor((c.high - minLow) / binSize));
    const covered = Math.max(1, endIdx - startIdx + 1);
    const sliceVol = vol / covered;
    for (let b = startIdx; b <= endIdx; b++) {
      binVolumes[b] += sliceVol;
    }
  }

  let pocIdx = 0;
  let maxVol = binVolumes[0];
  let totalVol = 0;
  for (let i = 0; i < numBins; i++) {
    totalVol += binVolumes[i];
    if (binVolumes[i] > maxVol) {
      maxVol = binVolumes[i];
      pocIdx = i;
    }
  }

  // Value Area 70% expansion outward from POC
  let vaVol = binVolumes[pocIdx];
  let left = pocIdx;
  let right = pocIdx;
  const targetVa = totalVol * 0.7;

  while (vaVol < targetVa && (left > 0 || right < numBins - 1)) {
    const leftVol = left > 0 ? binVolumes[left - 1] : -1;
    const rightVol = right < numBins - 1 ? binVolumes[right + 1] : -1;
    if (rightVol >= leftVol && right < numBins - 1) {
      right++;
      vaVol += binVolumes[right];
    } else if (left > 0) {
      left--;
      vaVol += binVolumes[left];
    } else {
      break;
    }
  }

  const avgBinVol = totalVol / numBins;
  const roundTick = (p: number) =>
    tickSize > 0 ? Math.round(p / tickSize) * tickSize : p;
  const binMid = (idx: number) => roundTick(minLow + (idx + 0.5) * binSize);

  const hvnNodes: number[] = [];
  const lvnNodes: number[] = [];
  for (let i = 0; i < numBins; i++) {
    if (binVolumes[i] >= avgBinVol * 1.45) hvnNodes.push(binMid(i));
    else if (binVolumes[i] <= avgBinVol * 0.55) lvnNodes.push(binMid(i));
  }

  // Compact 5-bin neighborhood around POC / current price for UI display
  const startView = Math.max(0, Math.min(numBins - 5, pocIdx - 2));
  const bins: Array<{ price: number; volumePct: number; isPOC?: boolean }> = [];
  for (let i = startView; i < Math.min(numBins, startView + 5); i++) {
    bins.push({
      price: binMid(i),
      volumePct: maxVol > 0 ? Math.round((binVolumes[i] / maxVol) * 100) : 0,
      isPOC: i === pocIdx,
    });
  }

  const concentrationPct =
    totalVol > 0 ? Math.min(99, Math.max(25, Math.round((maxVol / avgBinVol) * 32))) : 50;

  return {
    pocPrice: binMid(pocIdx),
    valPrice: roundTick(minLow + left * binSize),
    vahPrice: roundTick(minLow + (right + 1) * binSize),
    hvnNodes,
    lvnNodes,
    concentrationPct,
    bins,
  };
}

/**
 * Rolling Session VWAP + Standard Deviation Z-Score for Mean Reversion
 */
export function computeSessionVwapAndZScore(
  candles: Candle[],
  lookback = 24
): { vwapPrice: number; vwapDeviationPct: number; zScoreMeanReversion: number; sma: number; stdDev: number } {
  const window = candles.slice(-lookback);
  if (!window.length) {
    return { vwapPrice: 0, vwapDeviationPct: 0, zScoreMeanReversion: 0, sma: 0, stdDev: 0 };
  }

  let tpvSum = 0;
  let volSum = 0;
  for (const c of window) {
    const tp = (c.high + c.low + c.close) / 3;
    const vol = Math.max(1e-9, c.volume || 1);
    tpvSum += tp * vol;
    volSum += vol;
  }
  const vwapPrice = volSum > 0 ? tpvSum / volSum : window[window.length - 1].close;
  const close = window[window.length - 1].close;
  const vwapDeviationPct = vwapPrice > 0 ? ((close - vwapPrice) / vwapPrice) * 100 : 0;

  const closes = window.map((c) => c.close);
  const sma = closes.reduce((a, b) => a + b, 0) / closes.length;
  const variance =
    closes.length > 1
      ? closes.reduce((s, v) => s + Math.pow(v - sma, 2), 0) / (closes.length - 1)
      : 0;
  const stdDev = Math.max(1e-9, Math.sqrt(variance));
  const zScoreMeanReversion = (close - sma) / stdDev;

  return {
    vwapPrice,
    vwapDeviationPct: Math.round(vwapDeviationPct * 100) / 100,
    zScoreMeanReversion: Math.round(zScoreMeanReversion * 100) / 100,
    sma,
    stdDev,
  };
}

/**
 * Mechanical Wyckoff (Spring/Upthrust) & Objective SMC (FVG, Liquidity Sweep, Fibonacci)
 */
export function detectWyckoffAndSmc(candles: Candle[], atr: number): WyckoffSmcResult {
  if (candles.length < 22) {
    const fallback = candles[candles.length - 1]?.close || 0;
    return {
      wyckoffEvent: 'NONE',
      wyckoffDetail: 'Insufficient candles',
      smcSignal: 'NONE',
      smcDetail: 'None',
      fib382: fallback,
      fib500: fallback,
      fib618: fallback,
      fib1618Long: fallback,
      fib1618Short: fallback,
      fvgBullZone: null,
      fvgBearZone: null,
    };
  }

  const refWindow = candles.slice(-22, -2);
  const priorHigh20 = Math.max(...refWindow.map((c) => c.high));
  const priorLow20 = Math.min(...refWindow.map((c) => c.low));
  const avgVol = refWindow.reduce((s, c) => s + (c.volume || 0), 0) / refWindow.length;

  const last = candles[candles.length - 1];
  const prev = candles[candles.length - 2];

  // Wyckoff Spring / Upthrust Detection on last 2 bars
  let wyckoffEvent: WyckoffSmcResult['wyckoffEvent'] = 'NONE';
  let wyckoffDetail = 'No active sweep reclaim';

  if (
    (last.low < priorLow20 && last.close > priorLow20) ||
    (prev.low < priorLow20 && last.close > priorLow20 && prev.volume >= avgVol * 1.15)
  ) {
    wyckoffEvent = 'SPRING';
    wyckoffDetail = `Wyckoff Spring: liquidity swept below $${priorLow20.toFixed(4)} and reclaimed above support`;
  } else if (
    (last.high > priorHigh20 && last.close < priorHigh20) ||
    (prev.high > priorHigh20 && last.close < priorHigh20 && prev.volume >= avgVol * 1.15)
  ) {
    wyckoffEvent = 'UPTHRUST';
    wyckoffDetail = `Wyckoff Upthrust (UTAD): stop sweep above $${priorHigh20.toFixed(4)} rejected back into range`;
  }

  // Fair Value Gap (FVG) scan on recent 10 bars
  let fvgBullZone: { low: number; high: number } | null = null;
  let fvgBearZone: { low: number; high: number } | null = null;
  const startFvg = Math.max(2, candles.length - 10);
  for (let i = candles.length - 1; i >= startFvg; i--) {
    const c1 = candles[i - 2];
    const c2 = candles[i - 1];
    const c3 = candles[i];
    if (!fvgBullZone && c3.low > c1.high && c2.close > c2.open && c2.high - c2.low >= atr * 0.6) {
      fvgBullZone = { low: c1.high, high: c3.low };
    }
    if (!fvgBearZone && c3.high < c1.low && c2.close < c2.open && c2.high - c2.low >= atr * 0.6) {
      fvgBearZone = { low: c3.high, high: c1.low };
    }
  }

  let smcSignal: WyckoffSmcResult['smcSignal'] = 'NONE';
  let smcDetail = 'Standard structure';
  if (wyckoffEvent === 'SPRING') {
    smcSignal = 'LIQUIDITY_SWEEP_BULL';
    smcDetail = wyckoffDetail;
  } else if (wyckoffEvent === 'UPTHRUST') {
    smcSignal = 'LIQUIDITY_SWEEP_BEAR';
    smcDetail = wyckoffDetail;
  } else if (fvgBullZone && last.close >= fvgBullZone.low && last.low <= fvgBullZone.high * 1.005) {
    smcSignal = 'BULLISH_FVG_OB';
    smcDetail = `Bullish FVG ($${fvgBullZone.low.toFixed(4)}-$${fvgBullZone.high.toFixed(4)}) retest`;
  } else if (fvgBearZone && last.close <= fvgBearZone.high && last.high >= fvgBearZone.low * 0.995) {
    smcSignal = 'BEARISH_FVG_OB';
    smcDetail = `Bearish FVG ($${fvgBearZone.low.toFixed(4)}-$${fvgBearZone.high.toFixed(4)}) retest`;
  }

  const range = Math.max(1e-9, priorHigh20 - priorLow20);
  return {
    wyckoffEvent,
    wyckoffDetail,
    smcSignal,
    smcDetail,
    fib382: priorHigh20 - range * 0.382,
    fib500: priorLow20 + range * 0.5,
    fib618: priorHigh20 - range * 0.618,
    fib1618Long: priorLow20 + range * 1.618,
    fib1618Short: priorHigh20 - range * 1.618,
    fvgBullZone,
    fvgBearZone,
  };
}

// ============================================================================
// ENGINE E: STATISTICAL REGIME, HURST EXPONENT & BAYESIAN PROBABILITY
// ============================================================================

/**
 * Rescaled Range (R/S) Hurst Exponent H:
 * H > 0.55 => Persistent Trending | H < 0.45 => Mean-Reverting | ~0.50 => Random Walk
 */
export function calculateHurstExponent(closes: number[]): number {
  if (closes.length < 28) return 0.5;
  const returns: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    if (closes[i - 1] > 0 && closes[i] > 0) {
      returns.push(Math.log(closes[i] / closes[i - 1]));
    }
  }
  if (returns.length < 24) return 0.5;

  const candidateLags = [6, 10, 14, 20, 28].filter((l) => l <= Math.floor(returns.length / 2));
  if (candidateLags.length < 2) return 0.5;

  const logLags: number[] = [];
  const logRs: number[] = [];

  for (const lag of candidateLags) {
    const chunks = Math.floor(returns.length / lag);
    let rsSum = 0;
    let validChunks = 0;
    for (let c = 0; c < chunks; c++) {
      const sub = returns.slice(c * lag, (c + 1) * lag);
      const mean = sub.reduce((a, b) => a + b, 0) / lag;
      let cum = 0;
      let maxCum = -Infinity;
      let minCum = Infinity;
      let sqSum = 0;
      for (const r of sub) {
        const dev = r - mean;
        cum += dev;
        if (cum > maxCum) maxCum = cum;
        if (cum < minCum) minCum = cum;
        sqSum += dev * dev;
      }
      const std = Math.sqrt(sqSum / lag);
      const range = maxCum - minCum;
      if (std > 1e-9 && range > 0) {
        rsSum += range / std;
        validChunks++;
      }
    }
    if (validChunks > 0) {
      logLags.push(Math.log(lag));
      logRs.push(Math.log(rsSum / validChunks));
    }
  }

  if (logLags.length < 2) return 0.5;
  const n = logLags.length;
  const meanX = logLags.reduce((a, b) => a + b, 0) / n;
  const meanY = logRs.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    num += (logLags[i] - meanX) * (logRs[i] - meanY);
    den += Math.pow(logLags[i] - meanX, 2);
  }
  const h = den > 0 ? num / den : 0.5;
  return Math.round(Math.min(0.95, Math.max(0.15, h)) * 1000) / 1000;
}

/**
 * HMM-Style Quantitative Market Regime Classifier
 */
export function classifyMarketRegime(params: {
  hurst: number;
  entropy: number;
  adx: number;
  kalmanSlopePct: number;
  volatilityRatio: number;
  bbWidthPct: number;
  hadRecentCompression: boolean;
  ema20: number;
  ema50: number;
  close: number;
  zScoreMeanReversion: number;
}): QuantMarketRegime {
  // 1. High Uncertainty / Random Noisy Chop guard
  if (params.entropy >= 0.90 && params.adx < 19 && Math.abs(params.zScoreMeanReversion) < 1.8) {
    return 'HIGH_UNCERTAINTY';
  }

  // 2. Volatility Squeeze / Pre-Move Compression
  if (
    (params.hadRecentCompression && params.volatilityRatio <= 1.15 && params.bbWidthPct < 5.5) ||
    params.volatilityRatio < 0.72
  ) {
    // If ADX is still moderate or price is just breaking from compression, treat as Pre-Move Squeeze unless extreme trend
    if (params.adx < 30) {
      return 'COMPRESSION_PRE_MOVE';
    }
  }

  // 3. Persistent Trend Regime
  if ((params.adx >= 21 || params.hurst >= 0.53) && params.entropy < 0.90) {
    if (params.close > params.ema20 && params.ema20 >= params.ema50 * 0.998 && params.kalmanSlopePct > 0) {
      return 'STRONG_BULL';
    }
    if (params.close < params.ema20 && params.ema20 <= params.ema50 * 1.002 && params.kalmanSlopePct < 0) {
      return 'STRONG_BEAR';
    }
  }

  // 4. Sideways Mean Reversion Regime (Low ADX or anti-persistent Hurst < 0.49)
  if (params.adx < 23 || params.hurst < 0.49) {
    return 'SIDEWAYS_REVERSION';
  }

  // Fallback directional bias if mild trend
  if (params.kalmanSlopePct > 0.03 && params.close > params.ema20) return 'STRONG_BULL';
  if (params.kalmanSlopePct < -0.03 && params.close < params.ema20) return 'STRONG_BEAR';
  return 'SIDEWAYS_REVERSION';
}

/**
 * Bayesian Posterior Probability Update in Log-Odds Space
 */
export function computeBayesianWinProb(
  priorWinProbPct: number,
  logOddsSignals: number[]
): { priorPct: number; posteriorPct: number } {
  const p = Math.min(0.85, Math.max(0.25, priorWinProbPct / 100));
  let logOdds = Math.log(p / (1 - p));
  for (const w of logOddsSignals) {
    logOdds += w;
  }
  const posterior = 1 / (1 + Math.exp(-logOdds));
  const clamped = Math.min(0.88, Math.max(0.25, posterior));
  return {
    priorPct: Math.round(p * 1000) / 10,
    posteriorPct: Math.round(clamped * 1000) / 10,
  };
}

// ============================================================================
// ENGINE F: WALK-FORWARD EXPECTANCY, FRACTIONAL KELLY & EVT TAIL RISK
// ============================================================================

/**
 * Coin-Specific Walk-Forward Strategy Expectancy Check (Strictly deducting fees + slippage + funding)
 */
export function evaluateStrategyExpectancy(
  candles: Candle[],
  strategy: QuantStrategyType,
  direction: 'BUY/LONG' | 'SELL/SHORT',
  slPct: number,
  rrTarget: number,
  roundTripCostPct = 0.0018 // 0.10% fees + 0.06% slippage + 0.02% funding = 0.18%
): StrategyExpectancyResult {
  if (!candles || candles.length < 32 || slPct <= 0) {
    return {
      netExpectancyR: 0,
      netEdgeAfterCostsPct: 0,
      winRate: 50,
      profitFactor: 1.0,
      sampleSize: 0,
    };
  }

  const isLong = direction === 'BUY/LONG';
  const slDistPct = Math.max(0.012, Math.min(0.08, slPct));
  const tpDistPct = slDistPct * Math.max(1.5, Math.min(3.5, rrTarget));

  let wins = 0;
  let losses = 0;
  let totalR = 0;
  let totalWinR = 0;
  let totalLossR = 0;
  const costInR = roundTripCostPct / slDistPct;

  for (let i = 18; i < candles.length - 10; i++) {
    const window = candles.slice(Math.max(0, i - 24), i + 1);
    const bar = candles[i];
    const prev = candles[i - 1];
    const closes = window.map((k) => k.close);
    const mean = closes.reduce((a, b) => a + b, 0) / closes.length;
    const std = Math.max(
      1e-9,
      Math.sqrt(closes.reduce((s, v) => s + Math.pow(v - mean, 2), 0) / closes.length)
    );
    const z = (bar.close - mean) / std;
    const avgVol =
      window.slice(-10).reduce((s, k) => s + (k.volume || 0), 0) / Math.min(10, window.length);
    const rvol = avgVol > 0 ? bar.volume / avgVol : 1;

    let match = false;
    if (strategy === 'TIME_SERIES_MOMENTUM') {
      match = isLong
        ? bar.close > bar.open && bar.close > prev.high && rvol >= 1.15
        : bar.close < bar.open && bar.close < prev.low && rvol >= 1.15;
    } else if (strategy === 'VOLATILITY_SQUEEZE_BREAKOUT') {
      const priorHigh = Math.max(...window.slice(-10, -1).map((k) => k.high));
      const priorLow = Math.min(...window.slice(-10, -1).map((k) => k.low));
      match = isLong
        ? bar.close > priorHigh && rvol >= 1.2
        : bar.close < priorLow && rvol >= 1.2;
    } else if (strategy === 'MEAN_REVERSION_VWAP') {
      match = isLong
        ? z <= -1.3 && bar.close > bar.open
        : z >= 1.3 && bar.close < bar.open;
    } else {
      // LIQUIDITY_SWEEP_ABSORPTION
      const priorLow = Math.min(...window.slice(-12, -1).map((k) => k.low));
      const priorHigh = Math.max(...window.slice(-12, -1).map((k) => k.high));
      match = isLong
        ? bar.low < priorLow && bar.close > priorLow
        : bar.high > priorHigh && bar.close < priorHigh;
    }

    if (!match) continue;

    const entry = bar.close;
    const sl = isLong ? entry * (1 - slDistPct) : entry * (1 + slDistPct);
    const tp = isLong ? entry * (1 + tpDistPct) : entry * (1 - tpDistPct);

    let resolvedR: number | null = null;
    for (let j = i + 1; j < Math.min(candles.length, i + 24); j++) {
      const fc = candles[j];
      if (isLong) {
        if (fc.low <= sl) {
          resolvedR = -1.0 - costInR;
          break;
        }
        if (fc.high >= tp) {
          resolvedR = tpDistPct / slDistPct - costInR;
          break;
        }
      } else {
        if (fc.high >= sl) {
          resolvedR = -1.0 - costInR;
          break;
        }
        if (fc.low <= tp) {
          resolvedR = tpDistPct / slDistPct - costInR;
          break;
        }
      }
    }

    if (resolvedR === null) {
      const endBar = candles[Math.min(candles.length - 1, i + 23)];
      const rawPct = isLong
        ? (endBar.close - entry) / entry
        : (entry - endBar.close) / entry;
      resolvedR = rawPct / slDistPct - costInR;
    }

    totalR += resolvedR;
    if (resolvedR > 0) {
      wins++;
      totalWinR += resolvedR;
    } else {
      losses++;
      totalLossR += Math.abs(resolvedR);
    }
  }

  const sampleSize = wins + losses;
  if (sampleSize === 0) {
    return {
      netExpectancyR: 0,
      netEdgeAfterCostsPct: 0,
      winRate: 52,
      profitFactor: 1.0,
      sampleSize: 0,
    };
  }

  const netExpectancyR = totalR / sampleSize;
  const winRate = (wins / sampleSize) * 100;
  const profitFactor = totalLossR > 0 ? totalWinR / totalLossR : totalWinR > 0 ? 5.0 : 1.0;

  return {
    netExpectancyR: Math.round(netExpectancyR * 100) / 100,
    netEdgeAfterCostsPct: Math.round(netExpectancyR * slDistPct * 10000) / 100,
    winRate: Math.round(winRate * 10) / 10,
    profitFactor: Math.round(profitFactor * 100) / 100,
    sampleSize,
  };
}

/**
 * Fractional Kelly Criterion (1/4 Kelly safety sizing)
 */
export function calculateFractionalKelly(winProbPct: number, rewardRisk: number): number {
  const p = Math.min(0.9, Math.max(0.1, winProbPct / 100));
  const b = Math.max(0.5, rewardRisk);
  const fullKelly = p - (1 - p) / b;
  if (fullKelly <= 0) return 0;
  const quarterKellyPct = fullKelly * 0.25 * 100;
  return Math.round(Math.min(12, Math.max(0.5, quarterKellyPct)) * 100) / 100;
}

/**
 * Extreme Value Theory (Empirical 99th Percentile Tail Shock Risk %)
 */
export function calculateEvtTailRisk(closes: number[]): number {
  if (closes.length < 15) return 2.5;
  const absReturns: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    if (closes[i - 1] > 0) {
      absReturns.push((Math.abs(closes[i] - closes[i - 1]) / closes[i - 1]) * 100);
    }
  }
  if (!absReturns.length) return 2.5;
  absReturns.sort((a, b) => a - b);
  const idx99 = Math.min(absReturns.length - 1, Math.floor(absReturns.length * 0.98));
  return Math.round(absReturns[idx99] * 100) / 100;
}

export function getStrategyLabel(strategy: QuantStrategyType): string {
  switch (strategy) {
    case 'TIME_SERIES_MOMENTUM':
      return 'Time-Series Momentum & Trend Continuation';
    case 'VOLATILITY_SQUEEZE_BREAKOUT':
      return 'GARCH Squeeze & Breakout Expansion';
    case 'MEAN_REVERSION_VWAP':
      return 'Mean Reversion (Z-Score + VWAP/VAL-VAH)';
    case 'LIQUIDITY_SWEEP_ABSORPTION':
      return 'Liquidity Sweep & Passive Absorption (Wyckoff/SMC)';
  }
}

export function computeEngineTrendScore(
  ind: IndicatorSuite,
  momentumZ: number,
  kalmanSlopePct: number,
  rsRatio: number | null,
  isLong: boolean
): number {
  let pts = 35;
  if (isLong) {
    if (ind.ema20 > ind.ema50) pts += 18;
    if (ind.supertrend.direction === 'BULLISH') pts += 12;
    if (momentumZ > 0.5) pts += 15;
    if (kalmanSlopePct > 0) pts += 10;
    if (rsRatio !== null && rsRatio >= 1.0) pts += 10;
  } else {
    if (ind.ema20 < ind.ema50) pts += 18;
    if (ind.supertrend.direction === 'BEARISH') pts += 12;
    if (momentumZ < -0.5) pts += 15;
    if (kalmanSlopePct < 0) pts += 10;
    if (rsRatio !== null && rsRatio <= 1.0) pts += 10;
  }
  return Math.min(100, Math.max(0, Math.round(pts)));
}

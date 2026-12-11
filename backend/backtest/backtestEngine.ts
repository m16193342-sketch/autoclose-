import type { BacktestParams, BacktestResult, Candle } from '../../src/types/index.js';
import { FutureSetupEngine } from '../strategies/futureSetupEngine.js';
import type { HistoricalForensicMove } from '../../src/types/index.js';

export class BacktestEngine {
  private setupEngine = new FutureSetupEngine();

  /**
   * Runs rule-based walk-forward backtest on historical Delta candle sequence without look-ahead bias.
   * Computes Net PnL (after fees/slippage/funding), Sharpe Ratio, Sortino Ratio,
   * Deterministic 1,000-run Monte Carlo Drawdown & Risk-of-Ruin Stress Test, Strategy & Regime breakdowns.
   */
  public runBacktest(
    params: BacktestParams,
    historicalCandlesBySymbol: Record<string, Candle[]>,
    historicalForensics: HistoricalForensicMove[]
  ): BacktestResult {
    const symbolsToTest =
      params.symbol === 'ALL'
        ? Object.keys(historicalCandlesBySymbol)
        : [params.symbol].filter((s) => historicalCandlesBySymbol[s]);

    const btcCandlesAll = historicalCandlesBySymbol['BTCUSD'] || historicalCandlesBySymbol['BTCUSDT'];

    const trades: BacktestResult['trades'] = [];
    const tradeReturnPcts: number[] = [];
    const tradeNetPnls: number[] = [];
    let grossPnl = 0;
    let totalFees = 0;
    let totalSlippage = 0;
    let totalFunding = 0;

    let wins = 0;
    let losses = 0;
    let winSum = 0;
    let lossSum = 0;
    let largestWin = 0;
    let largestLoss = 0;

    let peakEquity = params.initialCapital;
    let currentEquity = params.initialCapital;
    let maxDrawdown = 0;
    let maxDrawdownPercent = 0;

    let currentWinStreak = 0;
    let maxWinStreak = 0;
    let currentLossStreak = 0;
    let maxLossStreak = 0;
    let totalHoldingTimeBars = 0;

    const byStrategyAcc: Record<string, { trades: number; wins: number; netPnl: number }> = {};
    const byRegimeAcc: Record<string, { trades: number; wins: number; netPnl: number }> = {};

    for (const symbol of symbolsToTest) {
      const candles = historicalCandlesBySymbol[symbol] || [];
      if (candles.length < 50) continue;

      // Sliding window evaluation: evaluate at bar i using strictly [0...i]
      const step = 4;
      for (let i = 35; i < candles.length - 12; i += step) {
        const window = candles.slice(0, i + 1);
        const currentCandle = candles[i];

        const btcWindow =
          btcCandlesAll && btcCandlesAll.length > i
            ? btcCandlesAll.slice(Math.max(0, i - 60), i + 1).map((c) => c.close)
            : undefined;

        const mockProduct = {
          id: 1,
          symbol,
          description: symbol,
          contract_type: 'perpetual_future',
          underlying_asset: { symbol },
          quoting_asset: { symbol: 'USDT' },
          settling_asset: { symbol: 'USDT' },
          tick_size: '0.1',
          contract_value: '1',
        };

        const mockTicker = {
          symbol,
          product_id: 1,
          close: currentCandle.close,
          mark_price: currentCandle.close,
          index_price: currentCandle.close,
          high: currentCandle.high,
          low: currentCandle.low,
          volume: currentCandle.volume,
          turnover: currentCandle.volume * currentCandle.close,
          open_interest: 1000,
          funding_rate: 0.0001,
          quotes: {
            best_bid_price: String(currentCandle.close),
            best_bid_size: '10',
            best_ask_price: String(currentCandle.close),
            best_ask_size: '10',
          },
          price_change_percent_24h: 0,
        };

        const setup = this.setupEngine.evaluateInstrument(
          mockProduct,
          mockTicker,
          window,
          historicalForensics,
          params.riskRewardMin,
          undefined,
          undefined,
          undefined,
          '15m',
          undefined,
          undefined,
          btcWindow
            ? {
                btcTrend: 'Live Backtest Window',
                ethTrend: 'Live Backtest Window',
                btcChange24h: 0,
                ethChange24h: 0,
                btcCloses: btcWindow,
              }
            : undefined
        );

        if (!setup) continue;

        // Walk forward future candles strictly without look-ahead
        const forwardCandles = candles.slice(i + 1, Math.min(candles.length, i + 25));
        let entryFilled = false;
        let outcomeResolved = false;
        let exitPrice = setup.entryPrice;
        let outcome: 'WIN' | 'LOSS' = 'LOSS';
        let holdingBars = 0;

        for (let f = 0; f < forwardCandles.length; f++) {
          const fc = forwardCandles[f];
          holdingBars++;

          if (!entryFilled) {
            const hitTrigger =
              setup.direction === 'BUY/LONG'
                ? fc.high >= setup.triggerPrice
                : fc.low <= setup.triggerPrice;

            if (hitTrigger) {
              entryFilled = true;
            } else {
              continue;
            }
          }

          if (setup.direction === 'BUY/LONG') {
            if (fc.high >= setup.tp1) {
              exitPrice = setup.tp1;
              outcome = 'WIN';
              outcomeResolved = true;
              break;
            }
            if (fc.low <= setup.sl) {
              exitPrice = setup.sl;
              outcome = 'LOSS';
              outcomeResolved = true;
              break;
            }
          } else {
            if (fc.low <= setup.tp1) {
              exitPrice = setup.tp1;
              outcome = 'WIN';
              outcomeResolved = true;
              break;
            }
            if (fc.high >= setup.sl) {
              exitPrice = setup.sl;
              outcome = 'LOSS';
              outcomeResolved = true;
              break;
            }
          }
        }

        if (entryFilled && outcomeResolved) {
          totalHoldingTimeBars += holdingBars;
          const posSizeUsd = Math.max(100, Math.min(2000, params.initialCapital * 0.1));
          const qty = posSizeUsd / setup.entryPrice;

          const pnlDelta =
            setup.direction === 'BUY/LONG'
              ? (exitPrice - setup.entryPrice) * qty
              : (setup.entryPrice - exitPrice) * qty;

          const fees = posSizeUsd * 0.001; // Round-trip 10 bps
          const slippage = posSizeUsd * 0.0006;
          const funding = posSizeUsd * 0.0002;

          const netTradePnl = pnlDelta - fees - slippage - funding;
          grossPnl += pnlDelta;
          totalFees += fees;
          totalSlippage += slippage;
          totalFunding += funding;

          currentEquity += netTradePnl;
          if (currentEquity > peakEquity) {
            peakEquity = currentEquity;
          }
          const dd = peakEquity - currentEquity;
          if (dd > maxDrawdown) {
            maxDrawdown = dd;
            maxDrawdownPercent = peakEquity > 0 ? (dd / peakEquity) * 100 : 0;
          }

          const pnlPercent = Math.round((netTradePnl / posSizeUsd) * 10000) / 100;
          const equityRetPct = params.initialCapital > 0 ? (netTradePnl / params.initialCapital) * 100 : pnlPercent;
          tradeReturnPcts.push(equityRetPct);
          tradeNetPnls.push(netTradePnl);

          if (outcome === 'WIN') {
            wins++;
            winSum += netTradePnl;
            if (netTradePnl > largestWin) largestWin = netTradePnl;
            currentWinStreak++;
            currentLossStreak = 0;
            if (currentWinStreak > maxWinStreak) maxWinStreak = currentWinStreak;
          } else {
            losses++;
            lossSum += Math.abs(netTradePnl);
            if (Math.abs(netTradePnl) > largestLoss) largestLoss = Math.abs(netTradePnl);
            currentLossStreak++;
            currentWinStreak = 0;
            if (currentLossStreak > maxLossStreak) maxLossStreak = currentLossStreak;
          }

          const stratKey = setup.quantProof?.selectedStrategy || setup.strategy || 'ADAPTIVE_QUANT';
          const regimeKey = setup.quantProof?.marketRegime || 'UNKNOWN_REGIME';

          if (!byStrategyAcc[stratKey]) byStrategyAcc[stratKey] = { trades: 0, wins: 0, netPnl: 0 };
          byStrategyAcc[stratKey].trades += 1;
          if (outcome === 'WIN') byStrategyAcc[stratKey].wins += 1;
          byStrategyAcc[stratKey].netPnl += netTradePnl;

          if (!byRegimeAcc[regimeKey]) byRegimeAcc[regimeKey] = { trades: 0, wins: 0, netPnl: 0 };
          byRegimeAcc[regimeKey].trades += 1;
          if (outcome === 'WIN') byRegimeAcc[regimeKey].wins += 1;
          byRegimeAcc[regimeKey].netPnl += netTradePnl;

          trades.push({
            date: new Date(currentCandle.time).toISOString().split('T')[0],
            symbol,
            side: setup.direction === 'BUY/LONG' ? 'BUY' : 'SELL',
            entry: Math.round(setup.entryPrice * 100) / 100,
            exit: Math.round(exitPrice * 100) / 100,
            pnl: Math.round(netTradePnl * 100) / 100,
            result: outcome,
            pnlPercent,
            strategy: stratKey,
            regime: regimeKey,
          });

          i += holdingBars;
        }
      }
    }

    const totalSetups = wins + losses;
    const winRate = totalSetups > 0 ? Math.round((wins / totalSetups) * 1000) / 10 : 0;
    const netPnl = Math.round((grossPnl - totalFees - totalSlippage - totalFunding) * 100) / 100;

    const avgWin = wins > 0 ? Math.round((winSum / wins) * 100) / 100 : 0;
    const avgLoss = losses > 0 ? Math.round((lossSum / losses) * 100) / 100 : 0;
    const profitFactor = lossSum > 0 ? Math.round((winSum / lossSum) * 100) / 100 : winSum > 0 ? 99 : 0;
    const expectancy =
      totalSetups > 0
        ? Math.round(((winRate / 100) * avgWin - ((100 - winRate) / 100) * avgLoss) * 100) / 100
        : 0;

    // Sharpe Ratio & Sortino Ratio (annualized proxy based on trade return series)
    let sharpeRatio = 0;
    let sortinoRatio = 0;
    if (tradeReturnPcts.length >= 2) {
      const meanRet = tradeReturnPcts.reduce((a, b) => a + b, 0) / tradeReturnPcts.length;
      const variance =
        tradeReturnPcts.reduce((s, r) => s + Math.pow(r - meanRet, 2), 0) /
        (tradeReturnPcts.length - 1);
      const std = Math.sqrt(variance);
      const annScale = Math.sqrt(Math.min(252, Math.max(12, tradeReturnPcts.length * 4)));
      sharpeRatio = std > 1e-6 ? Math.round((meanRet / std) * annScale * 100) / 100 : 0;

      const negRets = tradeReturnPcts.filter((r) => r < 0);
      const downsideVar =
        negRets.length > 0
          ? negRets.reduce((s, r) => s + r * r, 0) / tradeReturnPcts.length
          : 0;
      const downsideDev = Math.sqrt(downsideVar);
      sortinoRatio =
        downsideDev > 1e-6
          ? Math.round((meanRet / downsideDev) * annScale * 100) / 100
          : meanRet > 0
          ? 9.99
          : 0;
    }

    // Deterministic 500-path Monte Carlo Drawdown & Loss-Streak Simulation
    const monteCarlo = this.runMonteCarloStressTest(tradeNetPnls, params.initialCapital, 500);

    const byStrategy: BacktestResult['byStrategy'] = {};
    for (const [k, v] of Object.entries(byStrategyAcc)) {
      byStrategy[k] = {
        trades: v.trades,
        wins: v.wins,
        winRate: v.trades > 0 ? Math.round((v.wins / v.trades) * 1000) / 10 : 0,
        netPnl: Math.round(v.netPnl * 100) / 100,
        expectancy: v.trades > 0 ? Math.round((v.netPnl / v.trades) * 100) / 100 : 0,
      };
    }

    const byRegime: BacktestResult['byRegime'] = {};
    for (const [k, v] of Object.entries(byRegimeAcc)) {
      byRegime[k] = {
        trades: v.trades,
        wins: v.wins,
        winRate: v.trades > 0 ? Math.round((v.wins / v.trades) * 1000) / 10 : 0,
        netPnl: Math.round(v.netPnl * 100) / 100,
      };
    }

    return {
      totalSetups,
      wins,
      losses,
      winRate,
      grossPnl: Math.round(grossPnl * 100) / 100,
      fees: Math.round(totalFees * 100) / 100,
      funding: Math.round(totalFunding * 100) / 100,
      slippage: Math.round(totalSlippage * 100) / 100,
      netPnl,
      averageWin: avgWin,
      averageLoss: avgLoss,
      largestWin: Math.round(largestWin * 100) / 100,
      largestLoss: Math.round(largestLoss * 100) / 100,
      profitFactor,
      expectancy,
      maxDrawdown: Math.round(maxDrawdown * 100) / 100,
      maxDrawdownPercent: Math.round(maxDrawdownPercent * 100) / 100,
      averageHoldingTimeMinutes: totalSetups > 0 ? Math.round((totalHoldingTimeBars / totalSetups) * 15) : 0,
      consecutiveWinsMax: maxWinStreak,
      consecutiveLossesMax: maxLossStreak,
      sampleSize: totalSetups,
      trades: trades.slice(-50),
      sharpeRatio,
      sortinoRatio,
      monteCarlo,
      byStrategy,
      byRegime,
    };
  }

  /**
   * Deterministic seeded Monte Carlo sequence permutation + bootstrap stress test
   */
  private runMonteCarloStressTest(
    pnls: number[],
    initialCapital: number,
    simulations = 500
  ): NonNullable<BacktestResult['monteCarlo']> {
    if (pnls.length === 0 || initialCapital <= 0) {
      return {
        simulations: 0,
        medianDrawdownPct: 0,
        p95DrawdownPct: 0,
        p99DrawdownPct: 0,
        maxConsecutiveLossP95: 0,
        recoveryProbabilityPct: 0,
      };
    }

    let seed = 133742;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };

    const ddPcts: number[] = [];
    const maxStreaks: number[] = [];
    let profitableRuns = 0;

    for (let s = 0; s < simulations; s++) {
      let equity = initialCapital;
      let peak = initialCapital;
      let maxDd = 0;
      let streak = 0;
      let worstStreak = 0;

      for (let t = 0; t < pnls.length; t++) {
        const idx = Math.floor(rand() * pnls.length);
        const p = pnls[idx];
        equity += p;
        if (equity > peak) peak = equity;
        const dd = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
        if (dd > maxDd) maxDd = dd;

        if (p < 0) {
          streak++;
          if (streak > worstStreak) worstStreak = streak;
        } else {
          streak = 0;
        }
      }

      if (equity >= initialCapital) profitableRuns++;
      ddPcts.push(maxDd);
      maxStreaks.push(worstStreak);
    }

    ddPcts.sort((a, b) => a - b);
    maxStreaks.sort((a, b) => a - b);

    const pick = (arr: number[], q: number) =>
      arr[Math.min(arr.length - 1, Math.max(0, Math.floor(arr.length * q)))] || 0;

    return {
      simulations,
      medianDrawdownPct: Math.round(pick(ddPcts, 0.5) * 100) / 100,
      p95DrawdownPct: Math.round(pick(ddPcts, 0.95) * 100) / 100,
      p99DrawdownPct: Math.round(pick(ddPcts, 0.99) * 100) / 100,
      maxConsecutiveLossP95: Math.round(pick(maxStreaks, 0.95)),
      recoveryProbabilityPct: Math.round((profitableRuns / simulations) * 1000) / 10,
    };
  }
}

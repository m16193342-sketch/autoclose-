import type { DeltaTicker, PriceChangeDistributionState, DistributionBucket, ExchangeConfig } from '../../src/types/index.js';

export class PriceChangeDistributionEngine {
  private lastState: PriceChangeDistributionState | null = null;
  private lastComputeTime = 0;

  /**
   * Computes the full 7-bracket Price Change Distribution from live Delta Exchange futures tickers.
   */
  public computeDistribution(tickers: DeltaTicker[], config?: ExchangeConfig): PriceChangeDistributionState {
    // Strictly filter to active Delta Futures contracts (exclude options C-/P-, MV- contracts, and spot)
    const validTickers = tickers.filter((t) => {
      if (!t || !t.symbol) return false;
      const sym = t.symbol.toUpperCase();
      if (sym.startsWith('C-') || sym.startsWith('P-') || sym.startsWith('MV-')) return false;
      if (t.contract_type) {
        const ct = t.contract_type.toLowerCase();
        if (!ct.includes('future') || ct.includes('option') || ct.includes('move') || ct.includes('spot')) return false;
      }
      const tickerStatus = String((t as any).trading_status || t.status || '').toLowerCase();
      if (tickerStatus && ['settled', 'expired', 'discontinued', 'paused', 'suspended', 'delisted'].includes(tickerStatus)) {
        return false;
      }
      return t.price_change_percent_24h !== undefined || t.close !== undefined || t.mark_price !== undefined;
    });

    const totalCoins = validTickers.length;
    if (totalCoins === 0) {
      return this.getEmptyState();
    }

    let positiveCount = 0;
    let negativeCount = 0;
    let neutralCount = 0;

    // Define 7 institutional buckets
    const bucketDefs = [
      { range: '< -10%', min: -Infinity, max: -10, color: '#ef4444' },     // Deep Dump
      { range: '-10% to -5%', min: -10, max: -5, color: '#f87171' },       // Strong Bearish
      { range: '-5% to -2%', min: -5, max: -2, color: '#fb923c' },         // Mild Bearish
      { range: '-2% to +2%', min: -2, max: 2, color: '#94a3b8' },          // Neutral / Compression Chop
      { range: '+2% to +5%', min: 2, max: 5, color: '#38bdf8' },           // Mild Bullish
      { range: '+5% to +10%', min: 5, max: 10, color: '#4ade80' },         // Strong Bullish
      { range: '> +10%', min: 10, max: Infinity, color: '#10b981' },       // Explosive Pump / Leaders
    ];

    const bucketCoins: Record<number, Array<{ symbol: string; change24h: number; volume: number }>> = {
      0: [],
      1: [],
      2: [],
      3: [],
      4: [],
      5: [],
      6: [],
    };

    for (const t of validTickers) {
      const change = Number(t.price_change_percent_24h ?? 0);
      const vol = Number(t.volume ?? t.turnover ?? 0);

      if (change > 0.05) positiveCount++;
      else if (change < -0.05) negativeCount++;
      else neutralCount++;

      // Assign to bucket
      let assigned = false;
      for (let i = 0; i < bucketDefs.length; i++) {
        const b = bucketDefs[i];
        if (change >= b.min && change < b.max) {
          bucketCoins[i].push({ symbol: t.symbol, change24h: change, volume: vol });
          assigned = true;
          break;
        }
      }
      if (!assigned) {
        if (change >= 10) bucketCoins[6].push({ symbol: t.symbol, change24h: change, volume: vol });
        else if (change <= -10) bucketCoins[0].push({ symbol: t.symbol, change24h: change, volume: vol });
      }
    }

    const buckets: DistributionBucket[] = bucketDefs.map((def, idx) => {
      const coins = bucketCoins[idx].sort((a, b) => b.volume - a.volume);
      const count = coins.length;
      const percent = totalCoins > 0 ? Math.round((count / totalCoins) * 1000) / 10 : 0;
      return {
        range: def.range,
        min: def.min,
        max: def.max,
        count,
        percent,
        color: def.color,
        coins,
      };
    });

    const bullishRatio = totalCoins > 0 ? Math.round((positiveCount / totalCoins) * 1000) / 10 : 50;
    const bearishRatio = totalCoins > 0 ? Math.round((negativeCount / totalCoins) * 1000) / 10 : 50;

    // Determine Market Breadth Regime
    let marketRegime: PriceChangeDistributionState['marketRegime'] = 'NEUTRAL_CHOP';
    let regimeLabel = 'Neutral Compression / Market Chop';
    let regimeAdvice = 'Market breadth is balanced. High selective gating active to prevent chop stop-outs.';

    const chopBucketPercent = buckets[3].percent; // [-2%, +2%]

    if (chopBucketPercent >= 60) {
      marketRegime = 'NEUTRAL_CHOP';
      regimeLabel = `Extreme Chop Compression (${chopBucketPercent}% in [-2%, +2%])`;
      regimeAdvice = 'High risk of fake wicks. Setup engine requires directional outlier, RVOL >= 1.5x & HTF confirmation.';
    } else if (bullishRatio >= 65) {
      marketRegime = 'STRONG_BULLISH';
      regimeLabel = `Strong Bullish Breadth (${bullishRatio}% Green)`;
      regimeAdvice = 'Broad institutional risk-on rally. Long setups favored with high follow-through.';
    } else if (bullishRatio >= 55) {
      marketRegime = 'MODERATE_BULLISH';
      regimeLabel = `Moderate Bullish Drift (${bullishRatio}% Green)`;
      regimeAdvice = 'Mild upward breadth. Longs have positive statistical edge.';
    } else if (bearishRatio >= 65) {
      marketRegime = 'STRONG_BEARISH';
      regimeLabel = `Strong Bearish Breadth (${bearishRatio}% Red)`;
      regimeAdvice = 'Market-wide liquidity drain. Longs restricted to confirmed Relative Strength outliers only.';
    } else if (bearishRatio >= 55) {
      marketRegime = 'MODERATE_BEARISH';
      regimeLabel = `Moderate Bearish Drift (${bearishRatio}% Red)`;
      regimeAdvice = 'Short momentum favored. High scrutiny on long breakouts.';
    }

    // Dynamic outlier threshold from user config (fallback 5.0%)
    const minOutlierThreshold = Math.max(0.5, Number(config?.pcdMinOutlierGainPercent ?? 5.0));

    // Relative Strength Outliers (ranked by turnover * magnitude)
    const sortedByChgDesc = [...validTickers].sort(
      (a, b) => Number(b.price_change_percent_24h ?? 0) - Number(a.price_change_percent_24h ?? 0)
    );
    const relativeStrengthCoins: Array<{ symbol: string; change24h: number; reason: string }> = [];
    for (const t of sortedByChgDesc) {
      const change = Number(t.price_change_percent_24h ?? 0);
      if (change >= minOutlierThreshold) {
        if (bearishRatio >= 55) {
          relativeStrengthCoins.push({
            symbol: t.symbol,
            change24h: change,
            reason: `Defying Bearish Breadth (+${change.toFixed(1)}% vs market ${bearishRatio}% Red) — Candidate Divergence`,
          });
        } else {
          relativeStrengthCoins.push({
            symbol: t.symbol,
            change24h: change,
            reason: `Top Momentum Leader (+${change.toFixed(1)}%) in Right-Tail Distribution`,
          });
        }
      }
    }

    // Relative Weakness Outliers
    const sortedByChgAsc = [...validTickers].sort(
      (a, b) => Number(a.price_change_percent_24h ?? 0) - Number(b.price_change_percent_24h ?? 0)
    );
    const relativeWeaknessCoins: Array<{ symbol: string; change24h: number; reason: string }> = [];
    for (const t of sortedByChgAsc) {
      const change = Number(t.price_change_percent_24h ?? 0);
      if (change <= -minOutlierThreshold) {
        relativeWeaknessCoins.push({
          symbol: t.symbol,
          change24h: change,
          reason: `Extreme Downside Laggard (${change.toFixed(1)}%) — Vulnerable to cascade sell-off`,
        });
      }
    }

    const now = Date.now();
    const state: PriceChangeDistributionState = {
      totalCoins,
      positiveCoins: positiveCount,
      negativeCoins: negativeCount,
      neutralCoins: neutralCount,
      bullishRatio,
      bearishRatio,
      marketRegime,
      regimeLabel,
      regimeAdvice,
      buckets,
      relativeStrengthCoins: relativeStrengthCoins.slice(0, 15),
      relativeWeaknessCoins: relativeWeaknessCoins.slice(0, 15),
      updatedAt: new Date(now).toISOString(),
      isCalibrated: true,
      isStale: false,
      dataAgeMs: 0,
    };

    this.lastState = state;
    this.lastComputeTime = now;
    return state;
  }

  public isDataFresh(maxAgeMs = 120000): boolean {
    if (!this.lastState || this.lastState.totalCoins === 0 || this.lastComputeTime === 0) {
      return false;
    }
    return Date.now() - this.lastComputeTime <= maxAgeMs;
  }

  public getCachedState(): PriceChangeDistributionState {
    if (this.lastState) {
      const age = this.lastComputeTime > 0 ? Math.max(0, Date.now() - this.lastComputeTime) : 0;
      const stale = this.lastComputeTime === 0 || age > 120000 || this.lastState.totalCoins === 0;
      return {
        ...this.lastState,
        isCalibrated: this.lastState.totalCoins > 0,
        isStale: stale,
        dataAgeMs: age,
      };
    }
    return this.getEmptyState();
  }

  /**
   * Evaluates whether a proposed setup is permissible under current Price Change Distribution breadth rules.
   * Evaluates LONG and SHORT independently and requires RVOL + liquidity + HTF confirmation for exemptions/chop overrides.
   */
  public evaluateBreadthPermission(
    direction: 'BUY/LONG' | 'SELL/SHORT',
    symbol: string,
    change24h: number,
    config: ExchangeConfig,
    context?: {
      rvol?: number;
      turnoverUsd?: number;
      higherTimeframeTrend?: 'UPTREND' | 'DOWNTREND' | 'SIDEWAYS';
      isDataFresh?: boolean;
    }
  ): { allowed: boolean; reason: string; scoreBonus: number } {
    if (!config.pcdEnabled) {
      return { allowed: true, reason: 'PCD Disabled by User Settings', scoreBonus: 0 };
    }

    const state = this.getCachedState();
    if (!state.isCalibrated || state.totalCoins === 0 || state.isStale || context?.isDataFresh === false) {
      return {
        allowed: false,
        reason: 'PCD Block: Market breadth data unavailable or stale. Waiting for fresh Delta futures tickers.',
        scoreBonus: 0,
      };
    }

    const isLong = direction.includes('BUY') || direction.includes('LONG');
    const minOutlierThreshold = Math.max(0.5, Number(config.pcdMinOutlierGainPercent ?? 5.0));
    const isDirectionalOutlier = isLong
      ? change24h >= minOutlierThreshold
      : change24h <= -minOutlierThreshold;
    const bonus = Math.max(0, Number(config.pcdConfluenceScoreBonus ?? 10));

    const rvolConfirmed = context?.rvol === undefined || context.rvol >= 1.5;
    const liquidityConfirmed = context?.turnoverUsd === undefined || context.turnoverUsd >= 50000;
    const htfConflict =
      context?.higherTimeframeTrend !== undefined &&
      ((isLong && context.higherTimeframeTrend === 'DOWNTREND') ||
        (!isLong && context.higherTimeframeTrend === 'UPTREND'));
    const isConfirmedLeader = isDirectionalOutlier && rvolConfirmed && liquidityConfirmed && !htfConflict;

    // 1. Check Chop Protection (directional + volume + HTF confirmation — never allow opposing moves blindly)
    if (config.pcdChopProtectionEnabled && state.marketRegime === 'NEUTRAL_CHOP') {
      if (!isConfirmedLeader) {
        const failDetail = !isDirectionalOutlier
          ? `24h move ${change24h >= 0 ? '+' : ''}${change24h.toFixed(1)}% does not meet ${isLong ? '+' : '-'}${minOutlierThreshold}% directional outlier threshold`
          : !rvolConfirmed
          ? `RVOL ${context?.rvol?.toFixed(2)}x < 1.50x volume confirmation required`
          : !liquidityConfirmed
          ? `24h turnover below $50k liquidity floor`
          : `opposing higher-timeframe trend (${context?.higherTimeframeTrend})`;

        return {
          allowed: false,
          reason: `PCD Chop Protection: Market is compressed in neutral chop (${state.buckets[3]?.percent || 0}% in [-2%, +2%]). Blocked ${direction} on ${symbol} (${failDetail}).`,
          scoreBonus: 0,
        };
      }
    }

    // 2. Check Breadth Directional Gating (LONG vs SHORT evaluated independently)
    if (config.pcdBreadthFilterEnabled) {
      const minBullishRatio = Number(config.pcdMinBullishRatioForLongs ?? 40);
      const minBearishRatio = Number(config.pcdMaxBearishRatioForShorts ?? 40);

      if (isLong) {
        if (state.bullishRatio < minBullishRatio) {
          if (config.pcdAllowOutliersInOppositeMarket && isConfirmedLeader) {
            return {
              allowed: true,
              reason: `PCD Relative Strength Exemption: Market breadth is weak (${state.bullishRatio}% Green < ${minBullishRatio}%), but ${symbol} passed +${change24h.toFixed(1)}% directional outlier + RVOL (${context?.rvol !== undefined ? context.rvol.toFixed(2) + 'x' : 'OK'}) + HTF confirmation.`,
              scoreBonus: Math.round(bonus * 1.5),
            };
          }
          const exemptionBlockNote =
            config.pcdAllowOutliersInOppositeMarket && isDirectionalOutlier && !isConfirmedLeader
              ? ` (Exemption denied: ${!rvolConfirmed ? 'RVOL < 1.5x' : htfConflict ? `HTF ${context?.higherTimeframeTrend}` : 'insufficient liquidity'})`
              : '';
          return {
            allowed: false,
            reason: `PCD Breadth Gate Block: Market is bearish (${state.bullishRatio}% Green < ${minBullishRatio}% required, ${state.bearishRatio}% Red). Long blocked to prevent bull trap${exemptionBlockNote}.`,
            scoreBonus: 0,
          };
        }

        if (state.bullishRatio >= Math.max(55, minBullishRatio)) {
          return {
            allowed: true,
            reason: `PCD Bullish Alignment: Long aligns with ${state.bullishRatio}% green market breadth (+${bonus} pts).`,
            scoreBonus: bonus,
          };
        }
      } else {
        if (state.bearishRatio < minBearishRatio) {
          if (config.pcdAllowOutliersInOppositeMarket && isConfirmedLeader) {
            return {
              allowed: true,
              reason: `PCD Relative Weakness Exemption: Market breadth is bullish (${state.bearishRatio}% Red < ${minBearishRatio}%), but ${symbol} passed ${change24h.toFixed(1)}% downside divergence + RVOL (${context?.rvol !== undefined ? context.rvol.toFixed(2) + 'x' : 'OK'}) + HTF confirmation.`,
              scoreBonus: Math.round(bonus * 1.5),
            };
          }
          const exemptionBlockNote =
            config.pcdAllowOutliersInOppositeMarket && isDirectionalOutlier && !isConfirmedLeader
              ? ` (Exemption denied: ${!rvolConfirmed ? 'RVOL < 1.5x' : htfConflict ? `HTF ${context?.higherTimeframeTrend}` : 'insufficient liquidity'})`
              : '';
          return {
            allowed: false,
            reason: `PCD Breadth Gate Block: Market is bullish (${state.bearishRatio}% Red < ${minBearishRatio}% required, ${state.bullishRatio}% Green). Short blocked to prevent bear squeeze${exemptionBlockNote}.`,
            scoreBonus: 0,
          };
        }

        if (state.bearishRatio >= Math.max(55, minBearishRatio)) {
          return {
            allowed: true,
            reason: `PCD Bearish Alignment: Short aligns with ${state.bearishRatio}% red market breadth (+${bonus} pts).`,
            scoreBonus: bonus,
          };
        }
      }
    }

    if (config.pcdChopProtectionEnabled && state.marketRegime === 'NEUTRAL_CHOP' && isConfirmedLeader) {
      return {
        allowed: true,
        reason: `PCD Chop Leader Cleared: ${symbol} (${change24h >= 0 ? '+' : ''}${change24h.toFixed(1)}%) confirmed with RVOL & HTF alignment.`,
        scoreBonus: Math.round(bonus * 0.5),
      };
    }

    return { allowed: true, reason: `PCD Neutral clearance (${state.bullishRatio}% Green / ${state.bearishRatio}% Red)`, scoreBonus: 0 };
  }

  private getEmptyState(): PriceChangeDistributionState {
    return {
      totalCoins: 0,
      positiveCoins: 0,
      negativeCoins: 0,
      neutralCoins: 0,
      bullishRatio: 50,
      bearishRatio: 50,
      marketRegime: 'NEUTRAL_CHOP',
      regimeLabel: 'Calibrating Delta Market Breadth...',
      regimeAdvice: 'Computing 24H price change distribution across listed contracts.',
      buckets: [],
      relativeStrengthCoins: [],
      relativeWeaknessCoins: [],
      updatedAt: new Date().toISOString(),
      isCalibrated: false,
      isStale: true,
      dataAgeMs: 0,
    };
  }
}

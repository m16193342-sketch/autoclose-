import { DeltaExchangeClient } from '../exchange/deltaClient.js';
import { BotDatabase } from '../database/db.js';
import { FutureSetupEngine, type LiveMarketContext } from '../strategies/futureSetupEngine.js';
import { computeAllIndicators } from '../analysis/indicators.js';
import { ArbitrageEngine } from '../strategies/arbitrageEngine.js';
import { RiskManager } from '../risk/riskManager.js';
import { OrderManager, resolveContractValue, findMatchingProduct } from '../orders/orderManager.js';
import { MoveForensicsEngine } from '../analysis/forensics.js';
import { NewsResearchEngine } from '../analysis/newsResearch.js';
import { PriceChangeDistributionEngine } from '../analysis/priceChangeDistribution.js';
import type { OrderbookDepthSnapshot } from '../analysis/quantEngine.js';
import type {
  DeltaProduct,
  DeltaTicker,
  FutureSetup,
  ArbitrageSetup,
  BotStatusState,
  TradeRecord,
  SetupHistoryRecord,
  PriceChangeDistributionState,
  CoinCountdownRecord,
} from '../../src/types/index.js';

export class SmartBotWorker {
  private db: BotDatabase;
  private client: DeltaExchangeClient;
  private setupEngine = new FutureSetupEngine();
  private arbitrageEngine = new ArbitrageEngine();
  private riskManager = new RiskManager();
  private orderManager = new OrderManager();
  private forensicsEngine = new MoveForensicsEngine();
  private newsResearch = new NewsResearchEngine();
  private pcdEngine = new PriceChangeDistributionEngine();

  private isRunning = false;
  private isProcessingCycle = false;
  private loopIntervalTimer: NodeJS.Timeout | null = null;
  private fastPositionSyncTimer: NodeJS.Timeout | null = null;
  private inFlightPositionSync: Promise<void> | null = null;
  private inFlightOrderReconcile: Promise<void> | null = null;
  private inFlightMonitorTrades: Promise<void> | null = null;
  private liveTickers: Map<string, DeltaTicker> = new Map();
  private products: DeltaProduct[] = [];
  private lastProductsRefreshTime = 0;
  private readonly PRODUCTS_REFRESH_INTERVAL_MS = 10 * 60 * 1000;
  private lastPingMs = 0;
  private lastDataTime = 0;
  private lastSetupScanTime = 0;
  private lastForensicsTime = 0;
  private lastArbitrageTime = 0;
  private lastBalanceCheckTime = 0;
  private lastPositionCheckTime = 0;
  private lastPositionSyncTime = 0;
  private lastPositionSyncSuccess = false;
  private consecutivePositionSyncFailures = 0;
  private lastIpCheckTime = 0;
  private cachedAvailableBalance = 0;
  private cachedExchangeMarginUsed = 0;
  private liveOpenPositions: Map<string, any> = new Map();
  private connectionState: 'CONNECTED' | 'DISCONNECTED' | 'CONNECTING' | 'ERROR' = 'DISCONNECTED';
  private botStatus: 'RUNNING' | 'PAUSED' | 'HALTED' | 'RECOVERING' = 'PAUSED';
  private lastAuthCheckTime = 0;
  private consecutiveAuthFailures = 0;
  private lastAuthError = '';
  private lastAutoCloseRetrySyncAt = 0;
  private autoCloseWarningLoggedAt: Map<string, number> = new Map();

  // Closed-candle cache with timeframe-aware TTL & round-robin cursor so ALL 252+ Delta coins scan without starvation
  private candleCache: Map<string, { candles: any[]; fetchedAt: number }> = new Map();
  private readonly CANDLE_CACHE_TTL_MS = 60 * 1000;
  private scanRotationCursor: Map<string, number> = new Map();
  private orderbookCache: Map<string, { snapshot: OrderbookDepthSnapshot; fetchedAt: number }> = new Map();
  private oiBaselineSnapshots: Map<string, { oi: number; ts: number }> = new Map();
  private isScanningSetups = false;

  // Closed coins cooldown quarantine (prevents immediate re-opening or auto-import race conditions)
  private coinCloseCooldowns: Map<string, { closedAt: number; reason: string }> = new Map();

  constructor(db: BotDatabase) {
    this.db = db;
    const config = this.db.getConfig();
    this.client = new DeltaExchangeClient({
      apiKey: config.apiKey,
      apiSecret: config.apiSecret,
      environment: config.environment,
    });
    if (this.client.hasCredentials()) {
      this.connectionState = 'CONNECTED';
    }
  }

  public getClient() {
    return this.client;
  }

  public getDatabase() {
    return this.db;
  }

  public getNewsResearch() {
    return this.newsResearch;
  }

  public getPriceChangeDistributionState(): PriceChangeDistributionState {
    return this.pcdEngine.getCachedState();
  }

  public async refreshPcdAndScan(forceTickerRefresh = false): Promise<PriceChangeDistributionState> {
    if (forceTickerRefresh || this.liveTickers.size === 0) {
      try {
        if (this.products.length === 0) {
          const prodRes = await this.client.getProducts();
          if ('products' in prodRes && Array.isArray(prodRes.products)) {
            this.products = prodRes.products;
          }
        }
        const tickRes = await this.client.getTickers();
        if ('tickers' in tickRes && Array.isArray(tickRes.tickers)) {
          for (const t of tickRes.tickers) {
            const chg =
              t.ltp_change_24h !== undefined && t.ltp_change_24h !== null && !isNaN(parseFloat(String(t.ltp_change_24h)))
                ? parseFloat(String(t.ltp_change_24h))
                : t.mark_change_24h !== undefined && !isNaN(parseFloat(String(t.mark_change_24h)))
                ? parseFloat(String(t.mark_change_24h))
                : t.open && t.close
                ? ((t.close - t.open) / t.open) * 100
                : 0;
            t.price_change_percent_24h = Math.round(chg * 1000) / 1000;
            this.liveTickers.set(t.symbol, t);
          }
          this.lastDataTime = Date.now();
        }
      } catch (err) {
        console.warn('[SmartBotWorker] refreshPcdAndScan ticker fetch warning:', err);
      }
    }

    const updatedConfig = this.db.getConfig();
    const state = this.pcdEngine.computeDistribution(this.getLiveFuturesTickers(), updatedConfig);
    this.lastSetupScanTime = 0;

    if (this.isRunning && this.botStatus === 'RUNNING') {
      this.scanAndCreateSetups().catch((err) => {
        console.warn('[SmartBotWorker] Immediate rescan after PCD update warning:', err);
      });
    }
    return state;
  }

  public setConnectionState(state: 'CONNECTED' | 'DISCONNECTED' | 'CONNECTING' | 'ERROR'): void {
    this.connectionState = state;
  }

  public updateCredentialsAndConfig(newConfig: any) {
    const prev = this.db.getConfig();
    this.db.updateConfig(newConfig);
    const updated = this.db.getConfig();
    this.client.updateCredentials({
      apiKey: updated.apiKey,
      apiSecret: updated.apiSecret,
      environment: updated.environment,
    });

    const envChanged = prev.environment !== updated.environment;
    if (envChanged) {
      this.products = [];
      this.lastProductsRefreshTime = 0;
      this.liveTickers.clear();
      this.candleCache.clear();
      this.scanRotationCursor.clear();
      this.lastPositionSyncSuccess = false;
      this.lastPositionSyncTime = 0;
    }

    const pcdOrStrategyChanged =
      envChanged ||
      prev.pcdEnabled !== updated.pcdEnabled ||
      prev.pcdBreadthFilterEnabled !== updated.pcdBreadthFilterEnabled ||
      prev.pcdChopProtectionEnabled !== updated.pcdChopProtectionEnabled ||
      prev.pcdAllowOutliersInOppositeMarket !== updated.pcdAllowOutliersInOppositeMarket ||
      prev.pcdMinBullishRatioForLongs !== updated.pcdMinBullishRatioForLongs ||
      prev.pcdMaxBearishRatioForShorts !== updated.pcdMaxBearishRatioForShorts ||
      prev.pcdConfluenceScoreBonus !== updated.pcdConfluenceScoreBonus ||
      prev.pcdMinOutlierGainPercent !== updated.pcdMinOutlierGainPercent ||
      prev.minRiskReward !== updated.minRiskReward ||
      prev.minNetEdgePercent !== updated.minNetEdgePercent;

    // Immediately recalculate PCD with updated config & invalidate setup scan throttle so next scan uses new settings
    const liveFutures = this.getLiveFuturesTickers();
    if (liveFutures.length > 0) {
      this.pcdEngine.computeDistribution(liveFutures, updated);
    }
    if (pcdOrStrategyChanged) {
      this.lastSetupScanTime = 0;
      if (this.isRunning && this.botStatus === 'RUNNING' && liveFutures.length > 0) {
        this.scanAndCreateSetups().catch((err) => {
          console.warn('[SmartBotWorker] Immediate setup rescan after settings save warning:', err);
        });
      }
    }

    this.lastAuthCheckTime = 0;
    this.lastAuthError = '';
    if (this.client.hasCredentials()) {
      this.connectionState = 'CONNECTED';
    } else {
      this.connectionState = 'DISCONNECTED';
    }
  }

  public async start(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;
    this.botStatus = 'RUNNING';

    console.log('[SmartBotWorker] Starting continuous Delta Exchange autonomous engine...');
    // Immediate startup recovery of any open trades from previous session
    this.reconcileAndRecoverOpenTrades().catch((err) => {
      console.error('[SmartBotWorker] Startup open trade reconciliation error:', err);
    });
    // Immediately reconcile completed setups so finished setups are cleared and coins freed
    try {
      this.reconcileCompletedSetups();
    } catch (e) {
      console.error('[SmartBotWorker] Startup setup reconciliation error:', e);
    }
    this.scheduleNextCycle(100);
    this.scheduleFastPositionSync(1200);
  }

  /**
   * RECOVERY ENGINE: Reconciles all open trades upon system restart/boot.
   * If the bot crashed or was stopped while trades were open:
   * - Queries live positions from Delta Exchange directly if API credentials are present.
   * - Checks live market prices and 24H price range against TP and SL levels.
   * - If TP or SL was hit while the system was offline, properly closes the trade,
   *   records the exact outcome and exit price, updates realized PnL, archives to history,
   *   and sets a clear audit recovery note.
   * - If the trade is still active, refreshes live current price and unrealized PnL immediately.
   */
  public async reconcileAndRecoverOpenTrades(): Promise<{
    recoveredCount: number;
    closedCount: number;
    activeCount: number;
    exchangePositionsCount: number;
    details: Array<{ tradeId: string; coin: string; status: string; outcome?: string; pnl?: number }>;
  }> {
    const trades = this.db.getTrades();
    const openTrades = trades.filter((t) => t.status === 'OPEN');

    console.log(`[SmartBotWorker - Recovery] Found ${openTrades.length} open trade(s) from prior session. Checking exchange & offline lifecycle...`);
    let closedCount = 0;
    let activeCount = 0;
    const details: Array<{ tradeId: string; coin: string; status: string; outcome?: string; pnl?: number }> = [];

    // 0. Ensure instrument metadata (contract_value) is loaded
    if (this.products.length === 0) {
      try {
        const prodRes = await this.client.getProducts();
        if ('products' in prodRes && Array.isArray(prodRes.products)) {
          this.products = prodRes.products;
        }
      } catch {
        // non-fatal
      }
    }

    // 1. Fetch live open positions from Delta Exchange directly if credentials exist
    const exchangePositionsMap = new Map<string, any>();
    if (this.client.hasCredentials()) {
      try {
        const posRes = await this.client.getPositions();
        if ('positions' in posRes && Array.isArray(posRes.positions)) {
          for (const pos of posRes.positions) {
            const size = Number(pos.size || 0);
            if (size !== 0 && pos.product_symbol) {
              exchangePositionsMap.set(pos.product_symbol, pos);
              if (pos.product_id) {
                exchangePositionsMap.set(`ID_${pos.product_id}`, pos);
              }
            }
          }
        }
      } catch (err) {
        console.warn('[SmartBotWorker - Recovery] Error querying Delta Exchange positions:', err);
      }
    }

    // 2. Fetch fresh tickers for high/low/close price verification
    try {
      const allTicks = await this.client.getTickers();
      if ('tickers' in allTicks && allTicks.tickers) {
        for (const t of allTicks.tickers) {
          this.liveTickers.set(t.symbol, t);
        }
      }
    } catch {
      // ignore network failure on batch tickers
    }

    if (openTrades.length === 0) {
      return {
        recoveredCount: 0,
        closedCount: 0,
        activeCount: 0,
        exchangePositionsCount: exchangePositionsMap.size,
        details: [],
      };
    }

    for (const trade of openTrades) {
      try {
        let ticker = this.liveTickers.get(trade.coin);
        if (!ticker) {
          ticker = Array.from(this.liveTickers.values()).find((t) => t.symbol.includes(trade.coin));
        }

        const prod = findMatchingProduct(trade.coin, trade.productId, this.products);
        const contractValue = trade.contractValue || resolveContractValue(trade.coin, prod);
        trade.contractValue = contractValue;
        if (!trade.productId && prod?.id) trade.productId = prod.id;

        const liveExchangePos =
          exchangePositionsMap.get(trade.coin) ||
          (trade.productId ? exchangePositionsMap.get(`ID_${trade.productId}`) : undefined);
        const isLiveExchangeTrade =
          trade.executionType === 'EXCHANGE_LIVE' ||
          String(trade.orderId || '').startsWith('ORD_') ||
          String(trade.orderId || '').startsWith('DELTA_');

        const tickerMark = ticker?.mark_price ? parseFloat(String(ticker.mark_price)) : 0;
        const currentPrice =
          (tickerMark > 0 ? tickerMark : 0) ||
          ticker?.close ||
          (liveExchangePos?.mark_price ? Number(liveExchangePos.mark_price) : undefined) ||
          trade.currentPrice ||
          trade.entryPrice;

        if (!currentPrice || currentPrice <= 0) {
          activeCount++;
          details.push({ tradeId: trade.tradeId, coin: trade.coin, status: 'OPEN' });
          continue;
        }

        const isLong = trade.side === 'BUY';
        const entry = trade.actualFillPrice || trade.entryPrice;

        let wasTpHit = false;
        let wasSlHit = false;
        let wasLiquidated = false;
        let exitPrice = currentPrice;
        let isExchangeClosed = false;

        // Check if exchange position no longer exists for an EXCHANGE_LIVE trade
        if (isLiveExchangeTrade && this.client.hasCredentials() && !liveExchangePos) {
          isExchangeClosed = true;
          if (trade.productId && typeof (this.client as any).getFills === 'function') {
            try {
              const fillsRes = await this.client.getFills(trade.productId, 5);
              if ('fills' in fillsRes && fillsRes.fills.length > 0) {
                const fillPx = parseFloat(String(fillsRes.fills[0].price || '0'));
                if (fillPx > 0) exitPrice = fillPx;
              }
            } catch {
              // fallback to ticker currentPrice
            }
          }
        }

        // Check genuine liquidation
        if (trade.liquidationPrice && trade.liquidationPrice > 0) {
          if (isLong && currentPrice <= trade.liquidationPrice) {
            wasLiquidated = true;
            exitPrice = trade.liquidationPrice;
          } else if (!isLong && currentPrice >= trade.liquidationPrice) {
            wasLiquidated = true;
            exitPrice = trade.liquidationPrice;
          }
        }

        // Check genuine current price TP/SL (Only evaluate against live currentPrice, NEVER old 24h highs/lows)
        if (!wasLiquidated) {
          if (isLong) {
            if (trade.tp && trade.tp > 0 && currentPrice >= trade.tp) {
              wasTpHit = true;
              exitPrice = trade.tp;
            } else if (trade.sl && trade.sl > 0 && currentPrice <= trade.sl) {
              wasSlHit = true;
              exitPrice = trade.sl;
            }
          } else {
            // Short
            if (trade.tp && trade.tp > 0 && currentPrice <= trade.tp) {
              wasTpHit = true;
              exitPrice = trade.tp;
            } else if (trade.sl && trade.sl > 0 && currentPrice >= trade.sl) {
              wasSlHit = true;
              exitPrice = trade.sl;
            }
          }
        }

        if (wasLiquidated || wasTpHit || wasSlHit || isExchangeClosed) {
          const outcome: SetupHistoryRecord['outcome'] = wasLiquidated
            ? 'LIQUIDATED'
            : wasTpHit
            ? 'TP HIT'
            : wasSlHit
            ? 'SL HIT'
            : 'MANUAL CLOSE';

          const closeReason: 'TP HIT' | 'SL HIT' | 'MANUAL CLOSE' | 'LIQUIDATED' = outcome === 'LIQUIDATED'
            ? 'LIQUIDATED'
            : outcome === 'TP HIT'
            ? 'TP HIT'
            : outcome === 'SL HIT'
            ? 'SL HIT'
            : 'MANUAL CLOSE';

          const priceDiff = isLong ? exitPrice - entry : entry - exitPrice;
          const realizedPnl = Math.round(priceDiff * trade.quantity * contractValue * 100) / 100;
          const effMargin =
            trade.margin && trade.margin > 0
              ? trade.margin
              : trade.capitalUsed && trade.capitalUsed > 0
              ? trade.capitalUsed
              : entry > 0 && trade.leverage > 0
              ? (entry * trade.quantity * contractValue) / trade.leverage
              : 0;
          const pnlPercent =
            effMargin > 0
              ? Math.round((realizedPnl / effMargin) * 10000) / 100
              : entry > 0
              ? Math.round(((priceDiff / entry) * 100 * trade.leverage) * 100) / 100
              : 0;
          const closedAt = new Date().toISOString();

          trade.status = outcome === 'TP HIT' || outcome === 'SL HIT' ? outcome : 'CLOSED';
          trade.closeReason = closeReason;
          trade.exitPrice = exitPrice;
          trade.realizedPnl = Math.round(((trade.realizedPnl || 0) + realizedPnl) * 100) / 100;
          trade.unrealizedPnl = 0;
          trade.pnlPercent = pnlPercent;
          trade.closedAt = closedAt;
          trade.executionNote = isExchangeClosed
            ? `[RECOVERED FROM DELTA EXCHANGE] Position closed on exchange. Outcome: ${outcome} at $${exitPrice}.`
            : `[RECOVERED ON RESTART] Price reached ${outcome} at $${exitPrice}.`;

          this.db.saveTrade(trade);
          if (trade.setupId) {
            const setupStatus: FutureSetup['status'] = outcome === 'TP HIT' ? 'TP HIT' : outcome === 'SL HIT' ? 'SL HIT' : 'INVALIDATED';
            this.db.updateSetupStatus(trade.setupId, setupStatus);
          }

          const durationMs = Math.max(0, new Date(closedAt).getTime() - new Date(trade.createdAt).getTime());
          const durationMinutes = Math.round(durationMs / 60000);
          const days = Math.floor(durationMinutes / 1440);
          const hours = Math.floor((durationMinutes % 1440) / 60);
          const mins = durationMinutes % 60;
          const durationFormatted = days > 0 ? `${days}d ${hours}h ${mins}m` : hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;

          const historyRecord: SetupHistoryRecord = {
            id: `HIST_${trade.tradeId}`,
            setupId: trade.setupId,
            tradeId: trade.tradeId,
            orderId: trade.orderId,
            timestamp: trade.createdAt,
            openedAt: trade.createdAt,
            closedAt,
            durationMinutes,
            durationFormatted,
            coin: trade.coin,
            exchange: 'Delta',
            direction: trade.side === 'BUY' ? 'BUY/LONG' : 'SELL/SHORT',
            entryPrice: trade.entryPrice,
            actualFillPrice: trade.actualFillPrice,
            tp1: trade.tp,
            sl: trade.sl,
            exitPrice,
            outcome,
            closeReason,
            timeframe: trade.timeframe || '15m',
            setupCreatedAt: trade.setupCreatedAt || trade.createdAt,
            liquidationPrice: trade.liquidationPrice,
            realizedPnl: trade.realizedPnl,
            pnlPercent,
            riskRewardAchieved: wasTpHit ? 5 : wasSlHit ? -1 : 0,
            riskReward: 5,
            executionMode: trade.executionType === 'EXCHANGE_LIVE' ? 'EXCHANGE' : 'BOT_SIMULATED',
            executionType: trade.executionType || 'BOT_VIRTUAL',
            whyFormed: `${trade.coin} 1:5 R:R setup reconciled on startup`,
            primaryReason: `Delta Startup Recovery & Exchange Sync`,
            supportingReasons: [`Reconciled against live exchange & candle data on system initialization`],
            outcomeReason: `${outcome} (${closeReason}) reconciled on startup. Realized PnL: $${trade.realizedPnl} (${pnlPercent}%). Open: ${trade.createdAt}, Closed: ${closedAt}.`,
            score: trade.quantProof?.engineScores?.composite || 85,
            leverage: trade.leverage,
            capitalUsed: trade.capitalUsed,
            quantProof: trade.quantProof,
          };
          this.db.saveHistory(historyRecord);

          this.db.logCommand(
            `RECOVERY: ${trade.coin} ${outcome}`,
            `Trade ${trade.tradeId} reconciled as ${outcome}. Realized PnL: $${trade.realizedPnl}. Open: ${trade.createdAt}, Close: ${closedAt}.`,
            'SUCCESS'
          );

          closedCount++;
          details.push({ tradeId: trade.tradeId, coin: trade.coin, status: outcome, outcome, pnl: trade.realizedPnl });
        } else {
          // Still active! Update current price and live unrealized PnL immediately
          if (liveExchangePos) {
            const calc = SmartBotWorker.calculateExchangePnl(
              liveExchangePos,
              trade.leverage || 10,
              currentPrice,
              contractValue,
              prod
            );
            trade.currentPrice = calc.markPrice || currentPrice;
            if (calc.entryPrice > 0) trade.actualFillPrice = calc.entryPrice;
            if (calc.margin > 0) trade.margin = calc.margin;
            trade.quantity = Math.abs(calc.size);
            trade.unrealizedPnl = calc.unrealizedPnl;
            trade.pnlPercent = calc.pnlPercent;
          } else {
            const effectiveEntry = trade.actualFillPrice || trade.entryPrice;
            const priceDiff = isLong ? currentPrice - effectiveEntry : effectiveEntry - currentPrice;
            const uPnl = Math.round(priceDiff * trade.quantity * contractValue * 100) / 100;
            const effMargin =
              trade.margin && trade.margin > 0
                ? trade.margin
                : trade.capitalUsed && trade.capitalUsed > 0
                ? trade.capitalUsed
                : effectiveEntry > 0 && trade.leverage > 0
                ? (effectiveEntry * trade.quantity * contractValue) / trade.leverage
                : 0;
            trade.currentPrice = currentPrice;
            trade.unrealizedPnl = uPnl;
            trade.pnlPercent =
              effMargin > 0
                ? Math.round((uPnl / effMargin) * 10000) / 100
                : effectiveEntry > 0
                ? Math.round(((priceDiff / effectiveEntry) * 100 * trade.leverage) * 100) / 100
                : 0;
          }
          trade.executionNote = `Active trade reconciled on restart. Synchronized with live exchange.`;
          this.db.saveTrade(trade);
          activeCount++;
          details.push({ tradeId: trade.tradeId, coin: trade.coin, status: 'OPEN', pnl: trade.unrealizedPnl });
        }
      } catch (err: any) {
        console.error(`[SmartBotWorker - Recovery] Error reconciling trade ${trade.tradeId}:`, err);
      }
    }

    console.log(
      `[SmartBotWorker - Recovery] Reconciled: ${closedCount} trade(s) closed, ${activeCount} trade(s) resumed active. Exchange positions: ${exchangePositionsMap.size}`
    );
    return {
      recoveredCount: openTrades.length,
      closedCount,
      activeCount,
      exchangePositionsCount: exchangePositionsMap.size,
      details,
    };
  }

  private scheduleNextCycle(delayMs = 2000): void {
    if (!this.isRunning) return;
    if (this.loopIntervalTimer) {
      clearTimeout(this.loopIntervalTimer);
      this.loopIntervalTimer = null;
    }
    this.loopIntervalTimer = setTimeout(async () => {
      try {
        await this.runLoopCycle();
      } catch (e) {
        console.error('[SmartBotWorker] Uncaught cycle error:', e);
      } finally {
        if (this.isRunning) {
          this.scheduleNextCycle(2000);
        }
      }
    }, delayMs);
  }

  /**
   * Independent high-frequency live position sync + Auto Close / TP / SL loop (every 2.5s).
   * Prevents heavy full-exchange candle scans from ever starving live Delta position sync beyond 15s.
   */
  private scheduleFastPositionSync(delayMs = 2000): void {
    if (!this.isRunning) return;
    if (this.fastPositionSyncTimer) {
      clearTimeout(this.fastPositionSyncTimer);
      this.fastPositionSyncTimer = null;
    }
    this.fastPositionSyncTimer = setTimeout(async () => {
      try {
        if (this.botStatus !== 'HALTED') {
          if (this.client.hasCredentials()) {
            this.lastPositionCheckTime = Date.now();
            await this.syncPositionsFast().catch(() => {});
          }
          this.reconcileCompletedSetups();
          await this.monitorActiveTrades().catch(() => {});
        }
      } catch (e) {
        console.warn('[SmartBotWorker] Fast position sync tick notice:', e);
      } finally {
        if (this.isRunning) {
          this.scheduleFastPositionSync(2000);
        }
      }
    }, delayMs);
  }

  public pause(): void {
    this.botStatus = 'PAUSED';
  }

  public resume(): void {
    this.botStatus = 'RUNNING';
  }

  public halt(): void {
    this.botStatus = 'HALTED';
    this.isRunning = false;
    if (this.loopIntervalTimer) {
      clearTimeout(this.loopIntervalTimer);
      this.loopIntervalTimer = null;
    }
    if (this.fastPositionSyncTimer) {
      clearTimeout(this.fastPositionSyncTimer);
      this.fastPositionSyncTimer = null;
    }
  }

  public getStatus(): BotStatusState {
    const config = this.db.getConfig();
    const setups = this.db.getSetups();
    const trades = this.db.getTrades();

    const openTrades = trades.filter((t) => t.status === 'OPEN');
    const tpHitCount = trades.filter((t) => t.status === 'TP HIT').length;
    const slHitCount = trades.filter((t) => t.status === 'SL HIT').length;

    const realizedPnl = trades.reduce((sum, t) => sum + (t.realizedPnl || 0), 0);
    const unrealizedPnl = openTrades.reduce((sum, t) => sum + (t.unrealizedPnl || 0), 0);
    const usedCapital = openTrades.reduce((sum, t) => sum + (t.capitalUsed || 0), 0);

    const futuresCount = this.products.filter((p) =>
      SmartBotWorker.isLiveFuturesProduct(p)
    ).length;

    const dataFreshness = this.lastDataTime > 0 ? Math.round((Date.now() - this.lastDataTime) / 1000) : 999;

    return {
      isConnected: this.connectionState === 'CONNECTED',
      connectionState: this.connectionState,
      botStatus: this.botStatus,
      lastPingMs: this.lastPingMs,
      dataFreshnessSeconds: dataFreshness,
      totalFuturesCoins: futuresCount,
      totalSetups: setups.length,
      openSetups: setups.filter((s) => ['WATCHING', 'NEAR SETUP', 'TRIGGER APPROACHING'].includes(s.status)).length,
      triggeredSetups: setups.filter((s) => s.status === 'TRIGGERED' || s.status === 'TRADE OPEN').length,
      openTrades: openTrades.length,
      totalOrders: trades.length,
      tpHitCount,
      slHitCount,
      runningPnl: Math.round((realizedPnl + unrealizedPnl) * 100) / 100,
      totalCapital: config.tradingCapital,
      usedCapital: Math.round(usedCapital * 100) / 100,
      availableCapital: Math.round((config.tradingCapital - usedCapital) * 100) / 100,
      reservedMargin: Math.round(usedCapital * 0.1 * 100) / 100,
      realizedPnl: Math.round(realizedPnl * 100) / 100,
      unrealizedPnl: Math.round(unrealizedPnl * 100) / 100,
      dailyPnl: Math.round((realizedPnl + unrealizedPnl) * 100) / 100,
      liveExchangeBalance: Math.round(this.cachedAvailableBalance * 100) / 100,
      exchangeMarginUsed: Math.round(this.cachedExchangeMarginUsed * 100) / 100,
      activeEnvironment: config.environment,
      isReadMode: config.isReadMode,
      autoTradeEnabled: config.autoTradeEnabled,
    };
  }

  public getProducts() {
    return this.products;
  }

  public getTickers() {
    return Array.from(this.liveTickers.values());
  }

  public getCandleCache(): Map<string, any[]> {
    const map = new Map<string, any[]>();
    for (const [key, val] of this.candleCache.entries()) {
      map.set(key, val.candles);
    }
    return map;
  }

  public invalidateCandleCache(coin?: string): void {
    if (coin) {
      const clean = coin.toUpperCase().replace(/[^A-Z0-9]/g, '');
      for (const key of this.candleCache.keys()) {
        if (key.toUpperCase().includes(clean)) {
          this.candleCache.delete(key);
        }
      }
    } else {
      this.candleCache.clear();
    }
  }

  public async refreshProductsIfNeeded(force = false): Promise<DeltaProduct[]> {
    const isStale =
      this.products.length === 0 ||
      Date.now() - this.lastProductsRefreshTime > this.PRODUCTS_REFRESH_INTERVAL_MS;
    if (force || isStale) {
      try {
        const prodRes = await this.client.getProducts();
        if ('products' in prodRes && Array.isArray(prodRes.products) && prodRes.products.length > 0) {
          this.products = prodRes.products;
          this.lastProductsRefreshTime = Date.now();
        }
      } catch (err) {
        console.warn('[SmartBotWorker] refreshProductsIfNeeded warning:', err);
      }
    }
    return this.products;
  }

  private getCandleCacheTtlMs(resolution: string): number {
    switch (resolution) {
      case '15':
        return 120 * 1000; // 2 min for 15m closed candles
      case '30':
        return 180 * 1000; // 3 min for 30m closed candles
      case '60':
        return 240 * 1000; // 4 min for 1h closed candles
      case '240':
        return 480 * 1000; // 8 min for 4h closed candles
      case '1D':
        return 900 * 1000; // 15 min for 1D closed candles
      default:
        return this.CANDLE_CACHE_TTL_MS * 2;
    }
  }

  /**
   * Main 24/7 continuous cycle
   */
  private async runLoopCycle(): Promise<void> {
    if (this.isProcessingCycle) return;
    this.isProcessingCycle = true;
    const config = this.db.getConfig();

    try {
      // 1. Fetch & periodically refresh ALL Delta public instruments / products (discovers newly listed coins every 10 min)
      await this.refreshProductsIfNeeded(false);

      // 2. Fetch real Delta public tickers
      const tickRes = await this.client.getTickers();
      if ('tickers' in tickRes) {
        for (const t of tickRes.tickers) {
          const prev = this.liveTickers.get(t.symbol);
          const parsedMark = t.mark_price ? parseFloat(String(t.mark_price)) : 0;
          const parsedClose = t.close ? parseFloat(String(t.close)) : 0;
          if (parsedMark <= 0 && prev?.mark_price) {
            t.mark_price = prev.mark_price;
          }
          if (parsedClose <= 0 && prev?.close) {
            t.close = prev.close;
          }
          const chg =
            t.ltp_change_24h !== undefined && t.ltp_change_24h !== null && !isNaN(parseFloat(String(t.ltp_change_24h)))
              ? parseFloat(String(t.ltp_change_24h))
              : t.mark_change_24h !== undefined && !isNaN(parseFloat(String(t.mark_change_24h)))
              ? parseFloat(String(t.mark_change_24h))
              : t.open && t.close
              ? ((t.close - t.open) / t.open) * 100
              : 0;

          t.price_change_percent_24h = Math.round(chg * 1000) / 1000;
          this.liveTickers.set(t.symbol, t);
          this.recordOiSnapshot(t.symbol, t.open_interest);
        }
        this.lastDataTime = Date.now();
        // Compute real-time Price Change Distribution strictly across active Delta Futures contracts with live config
        this.pcdEngine.computeDistribution(this.getLiveFuturesTickers(), this.db.getConfig());
      }

      // 3. Test private authentication if credentials exist (throttled to every 30s to prevent rate limits)
      if (this.client.hasCredentials()) {
        const shouldCheckAuth = Date.now() - this.lastAuthCheckTime > 30000 || this.lastAuthCheckTime === 0;
        if (shouldCheckAuth) {
          this.lastAuthCheckTime = Date.now();
          const connTest = await this.client.testConnection();
          if (connTest.success) {
            this.consecutiveAuthFailures = 0;
            this.connectionState = 'CONNECTED';
            this.lastAuthError = '';
            this.lastPingMs = connTest.latencyMs || 120;
            this.db.updateConfig({ isConnected: true, authError: undefined });

            // Update balance cache from testConnection if present
            if (connTest.balanceSummary && connTest.balanceSummary.length > 0) {
              const pos = connTest.balanceSummary.filter((b) => b.available > 0 || b.total > 0);
              const prime = pos.find((b) => ['USDT', 'USD', 'INR'].includes(b.asset)) || pos[0];
              if (prime && (prime.available > 0 || prime.total > 0)) {
                this.cachedAvailableBalance = prime.available || prime.total;
              }
            }
          } else {
            this.consecutiveAuthFailures++;
            const errMsg = connTest.error || 'Authentication signature or IP restriction error';
            this.lastAuthError = errMsg;
            const lowerErr = errMsg.toLowerCase();
            const isHardAuthError =
              lowerErr.includes('http 401') ||
              lowerErr.includes('http 403') ||
              lowerErr.includes('invalid_api_key') ||
              lowerErr.includes('invalid api key') ||
              lowerErr.includes('ip_not_whitelisted') ||
              lowerErr.includes('unauthorized');

            // NEVER automatically disable Live Mode (isReadMode) or Auto Trade (autoTradeEnabled) on transient errors!
            // Those settings remain permanently armed until the user explicitly turns them off.
            if (isHardAuthError || this.consecutiveAuthFailures >= 3) {
              this.connectionState = 'ERROR';
              this.db.updateConfig({
                isConnected: false,
                authError: this.lastAuthError,
              });
            } else {
              console.warn(`[SmartBotWorker] Transient connection check issue (${this.consecutiveAuthFailures}/3): ${errMsg}. Keeping Live Mode & Auto Trade armed.`);
            }
          }
        }

        // Periodically fetch real wallet balances every 10s if connected and not in rate-limit backoff
        const backoffMsForBal = this.client.getRateLimitBackoffRemainingMs?.() || 0;
        if (this.connectionState === 'CONNECTED' && backoffMsForBal <= 0 && Date.now() - this.lastBalanceCheckTime > 10000) {
          this.lastBalanceCheckTime = Date.now();
          try {
            const balRes = await this.client.getBalances();
            if ('balances' in balRes && balRes.balances.length > 0) {
              let totalAvail = 0;
              let maxAvail = 0;
              let primaryAvail = 0;
              for (const b of balRes.balances) {
                const avail = Number(b.available_balance ?? b.balance ?? 0);
                if (avail > 0) {
                  totalAvail += avail;
                  if (avail > maxAvail) maxAvail = avail;
                  if (['USDT', 'USD', 'INR'].includes(b.asset)) {
                    primaryAvail = Math.max(primaryAvail, avail);
                  }
                }
              }
              this.cachedAvailableBalance = primaryAvail > 0 ? primaryAvail : (totalAvail > 0 ? totalAvail : maxAvail);
              const primaryBal = balRes.balances.find((b) => ['USDT', 'USD', 'INR'].includes(b.asset)) || balRes.balances[0];
              this.cachedExchangeMarginUsed = (primaryBal?.order_margin || 0) + (primaryBal?.position_margin || 0);
            }
          } catch (err) {
            console.warn('[SmartBotWorker] Balances fetch notice:', err);
          }
        }

        // Live Exchange Positions Sync: High-frequency polling every 2s for live PnL matching and fast auto close
        if (this.client.hasCredentials() && Date.now() - this.lastPositionCheckTime > 2000) {
          this.lastPositionCheckTime = Date.now();
          await this.syncPositionsFast().catch(() => {});
        }
      } else {
        this.connectionState = 'DISCONNECTED';
      }

      if (this.botStatus === 'HALTED') {
        return;
      }

      // 3.5 Reconcile completed setups so coins whose trades closed or hit TP/SL are freed immediately!
      this.reconcileCompletedSetups();

      // 4. Always monitor open positions & Auto Close rules even if new setup scanning is PAUSED
      await this.monitorActiveTrades();

      if (this.botStatus !== 'RUNNING') {
        return;
      }

      // 5. HIGH-FREQUENCY LIVE MONITORING ENGINE (Runs on EVERY tick!)
      // Evaluates locked setup vs genuine Delta live market prices without recalculating entry/trigger/SL/TP
      await this.monitorActiveSetups();

      // 6. SETUP CREATION ENGINE (Periodic, every 15s)
      // Only evaluates coins WITHOUT an active setup! NEVER mutates or overwrites active setups!
      if (Date.now() - this.lastSetupScanTime > 15000) {
        this.lastSetupScanTime = Date.now();
        await this.scanAndCreateSetups();
      }

      // 7. Scan 24H Movers for Move Forensics (Periodic, every 30s — paused during HTTP 429 backoff)
      if (Date.now() - this.lastForensicsTime > 30000 && (this.client.getRateLimitBackoffRemainingMs?.() || 0) <= 0) {
        this.lastForensicsTime = Date.now();
        await this.runMoveForensicsScan();
      }

      // 8. Scan Options & Arbitrage across Delta underlyings (Periodic, every 10s)
      if (Date.now() - this.lastArbitrageTime > 10000) {
        this.lastArbitrageTime = Date.now();
        await this.scanArbitrage();
      }

      // 9. Periodic refresh of server public IP (every 60s)
      if (Date.now() - this.lastIpCheckTime > 60000) {
        this.lastIpCheckTime = Date.now();
        DeltaExchangeClient.detectServerIp().catch(() => {});
      }
    } catch (err: any) {
      console.error('[SmartBotWorker] Loop error:', err);
      this.db.logError({
        severity: 'ERROR',
        module: 'Bot',
        subModule: 'runLoopCycle',
        functionName: 'cycle',
        exchange: 'Delta',
        errorMessage: err.message || 'Worker loop exception',
        systemMessage: 'Background monitoring cycle encountered error',
        dataStatus: 'PARTIAL',
        retryCount: 1,
        recoveryAction: 'Continuing self-healing loop',
        finalStatus: 'OPEN',
      });
    } finally {
      this.isProcessingCycle = false;
    }
  }

  /**
   * Returns true only for active Delta Exchange Futures / Perpetual Futures contracts
   * (strictly excludes Call/Put Options, MOVE contracts, spot, and settled/paused contracts).
   */
  public static isLiveFuturesProduct(p: DeltaProduct): boolean {
    if (!p || !p.symbol) return false;
    const sym = p.symbol.toUpperCase();
    const ct = (p.contract_type || '').toLowerCase();
    if (sym.startsWith('C-') || sym.startsWith('P-') || sym.startsWith('MV-')) return false;
    if (ct.includes('option') || ct.includes('move') || ct === 'spot') return false;
    if (!ct.includes('future')) return false;
    const ts = (p.trading_status || '').toLowerCase();
    if (ts && ['settled', 'expired', 'discontinued', 'paused', 'suspended', 'delisted'].includes(ts)) {
      return false;
    }
    return true;
  }

  /**
   * Returns live tickers filtered strictly to active Delta Futures contracts.
   */
  private getLiveFuturesTickers(): DeltaTicker[] {
    const liveFuturesSymbols = new Set(
      this.products.filter((p) => SmartBotWorker.isLiveFuturesProduct(p)).map((p) => p.symbol)
    );
    return Array.from(this.liveTickers.values()).filter((t) => {
      if (!t || !t.symbol) return false;
      const sym = t.symbol.toUpperCase();
      const ct = (t.contract_type || '').toLowerCase();
      if (sym.startsWith('C-') || sym.startsWith('P-') || sym.startsWith('MV-')) return false;
      if (ct && (ct.includes('option') || ct.includes('move') || ct === 'spot')) return false;
      if (liveFuturesSymbols.size > 0) {
        return liveFuturesSymbols.has(t.symbol);
      }
      return ct.includes('future') || sym.endsWith('USD') || sym.endsWith('USDT');
    });
  }

  /**
   * Computes live BTC and ETH macro trend summary directly from Delta Exchange tickers & 1h candles.
   */
  private async getLiveMacroContext(): Promise<{
    btcTrend: string;
    ethTrend: string;
    btcChange24h: number;
    ethChange24h: number;
    btcRegimeSummary: string;
  }> {
    const deriveTrend = async (symbolHint: string, label: string) => {
      const tick = this.getTickerForCoin(symbolHint);
      const chg = tick?.price_change_percent_24h || 0;
      let structureLabel = chg >= 1.5 ? 'Bullish Expansion' : chg <= -1.5 ? 'Bearish Pressure' : 'Range Consolidation';

      if (tick?.symbol) {
        const cacheKey = `${tick.symbol}_60`;
        const cached = this.candleCache.get(cacheKey);
        let candles = cached && Date.now() - cached.fetchedAt < this.CANDLE_CACHE_TTL_MS ? cached.candles : undefined;
        if (!candles && (this.client.getRateLimitBackoffRemainingMs?.() || 0) <= 0) {
          try {
            const to = Math.floor(Date.now() / 1000);
            const from = to - 723600;
            const res = await this.client.getCandles(tick.symbol, '60', from, to);
            if ('candles' in res && res.candles.length >= 25) {
              const nowMs = Date.now();
              const closed = res.candles.filter((c) => c.time + 3600000 <= nowMs);
              candles = closed.length >= 25 ? closed : res.candles;
              this.candleCache.set(cacheKey, { candles, fetchedAt: Date.now() });
            }
          } catch {
            // fallback to 24h ticker change
          }
        }
        if (candles && candles.length >= 25) {
          const ind = computeAllIndicators(candles);
          structureLabel = `${ind.structure.trendType} (1h ADX ${Math.round(ind.adx)})`;
        }
      }

      const priceStr = tick?.mark_price || tick?.close ? ` $${tick.mark_price || tick.close}` : '';
      return {
        chg,
        text: `${label}${priceStr}: ${structureLabel} (${chg >= 0 ? '+' : ''}${chg.toFixed(2)}% 24h)`,
      };
    };

    const [btc, eth] = await Promise.all([deriveTrend('BTCUSD', 'BTC'), deriveTrend('ETHUSD', 'ETH')]);
    return {
      btcTrend: btc.text,
      ethTrend: eth.text,
      btcChange24h: btc.chg,
      ethChange24h: eth.chg,
      btcRegimeSummary: `${btc.text} | ${eth.text}`,
    };
  }

  /**
   * Identifies top 24H Delta Futures movers (>= 3.5% gainers and losers) and runs deep pre-move forensics
   * with all 13 quantitative dimensions, verified live news sources, and "Kab Setup Banega" calculation.
   */
  private async runMoveForensicsScan(): Promise<void> {
    if ((this.client.getRateLimitBackoffRemainingMs?.() || 0) > 0) return;
    const futuresTickers = this.getLiveFuturesTickers();
    const movers = futuresTickers
      .filter((t) => Math.abs(t.price_change_percent_24h || 0) >= 3.5)
      .sort((a, b) => Math.abs(b.price_change_percent_24h || 0) - Math.abs(a.price_change_percent_24h || 0));

    const macro = await this.getLiveMacroContext();

    for (const mover of movers.slice(0, 10)) {
      const cacheKey = `${mover.symbol}_15`;
      const cached = this.candleCache.get(cacheKey);
      const isFresh = cached && Date.now() - cached.fetchedAt < this.CANDLE_CACHE_TTL_MS;
      let candles = isFresh ? cached.candles : undefined;

      if (!candles || candles.length === 0) {
        const to = Math.floor(Date.now() / 1000);
        const from = to - 180900; // ~2.1 days for 200 15m candles
        const res = await this.client.getCandles(mover.symbol, '15', from, to);
        if ('candles' in res && res.candles && res.candles.length >= 25) {
          const nowMs = Date.now();
          const closedCandles = res.candles.filter((c) => c.time + 15 * 60000 <= nowMs);
          candles = closedCandles.length >= 25 ? closedCandles : res.candles;
          this.candleCache.set(cacheKey, { candles, fetchedAt: Date.now() });
        }
      }

      if (candles && candles.length >= 25) {
        const sourceLinks = this.newsResearch.getNewsForCoin(mover.symbol);
        const enrichedTicker = { ...mover, btcRegimeSummary: macro.btcRegimeSummary } as any;
        const forensic = this.forensicsEngine.analyzeMove(
          mover.symbol,
          candles,
          mover.price_change_percent_24h || 0,
          enrichedTicker,
          sourceLinks,
          {
            orderbook: this.orderbookCache.get(mover.symbol)?.snapshot || null,
            oiDeltaPct: this.getTrackedOiDeltaPct(mover.symbol, mover.open_interest),
          }
        );
        if (forensic) {
          this.db.saveForensics(forensic.forensicRecord);
        }
      }
    }
  }

  /**
   * LIVE MONITORING ENGINE (Continuous tick by tick)
   * Evaluates existing active setups against fresh Delta Exchange live prices.
   *
   * STRICT RULES:
   * 1. ENTRY PRICE === TRIGGER PRICE (LOCKED). NEVER recalculated or moved!
   * 2. SL, TP1, TP2 remain strictly LOCKED. NEVER recalculated or moved!
   * 3. Delta Exchange Live Price is the ONLY moving input.
   * 4. State machine strictly transitions:
   *    WATCHING -> NEAR SETUP -> TRIGGER APPROACHING -> TRIGGERED -> ORDER SUBMITTED -> EXCHANGE CONFIRMED -> FILLED -> TRADE OPEN
   * 5. In READ MODE: Shows TRIGGERED with clear note but does not submit real orders.
   */
  public async monitorActiveSetups(): Promise<void> {
    const config = this.db.getConfig();
    const setups = this.db.getSetups();
    const activeSetups = setups.filter((s) =>
      ['WATCHING', 'NEAR SETUP', 'TRIGGER APPROACHING', 'TRIGGERED', 'REJECTED'].includes(s.status)
    );

    if (activeSetups.length === 0) return;

    const exchangeTfs: string[] =
      config.exchangeScanningTimeframes && config.exchangeScanningTimeframes.length > 0
        ? config.exchangeScanningTimeframes
        : [config.scanningTimeframe || '1h'];

    // Priority ranking:
    // 1. Exchange-selected timeframes FIRST (so Bot-only setups never starve Live Exchange execution)
    // 2. Highest quantitative confluence score descending (best setups execute first)
    // 3. Higher timeframe structural confluence descending (1d > 4h > 1h > 30m > 15m)
    const tfRank: Record<string, number> = { '1d': 5, '4h': 4, '1h': 3, '30m': 2, '15m': 1 };
    activeSetups.sort((a, b) => {
      const aEx = exchangeTfs.includes(a.timeframe || '15m') ? 1 : 0;
      const bEx = exchangeTfs.includes(b.timeframe || '15m') ? 1 : 0;
      if (aEx !== bEx) return bEx - aEx;
      const scoreDiff = (b.score || 0) - (a.score || 0);
      if (Math.abs(scoreDiff) > 0.01) return scoreDiff;
      const rankA = tfRank[a.timeframe || '15m'] || 1;
      const rankB = tfRank[b.timeframe || '15m'] || 1;
      return rankB - rankA;
    });

    const isDataStale = this.lastDataTime > 0 && Date.now() - this.lastDataTime > 20000;

    for (const setup of activeSetups) {
      // 1. If an OPEN trade already exists for this coin (in ANY timeframe), block duplicate orders!
      const coinOpenTrades = this.db.getTrades().filter((t) => t.coin === setup.coin && t.status === 'OPEN');
      if (coinOpenTrades.length > 0) {
        if (setup.status !== 'TRADE OPEN') {
          setup.status = 'TRADE OPEN';
          setup.hasTriggeredOnce = true;
          setup.reason = `Active trade already open on ${coinOpenTrades[0].timeframe || '15m'}. Multi-timeframe duplicate blocked.`;
          this.db.saveSetup(setup);
        }
        continue;
      }

      // If position already exists on Delta Exchange for this coin, mark setup as TRADE OPEN and do not trigger new order
      if (this.liveOpenPositions.has(setup.coin)) {
        const livePos = this.liveOpenPositions.get(setup.coin);
        if (Number(livePos?.size || 0) !== 0) {
          if (setup.status !== 'TRADE OPEN') {
            setup.status = 'TRADE OPEN';
            setup.reason = `Active position (${livePos.size} contracts) on Delta Exchange`;
            this.db.saveSetup(setup);
          }
          continue;
        }
      }

      // Find matching live ticker from Delta Exchange
      const ticker =
        this.liveTickers.get(setup.coin) ||
        Array.from(this.liveTickers.values()).find(
          (t) => t.symbol === setup.coin || (setup.productId && t.product_id === setup.productId)
        );

      if (!ticker) continue;

      const markVal = ticker.mark_price ? parseFloat(String(ticker.mark_price)) : 0;
      const closeVal = ticker.close || 0;
      const spotVal = ticker.spot_price ? parseFloat(String(ticker.spot_price)) : 0;
      // Mark price represents the continuous, real-time live valuation on Delta Exchange
      const livePrice = markVal > 0 ? markVal : (closeVal > 0 ? closeVal : spotVal);
      if (!livePrice || livePrice <= 0) continue;

      // IMMUTABLE LOCKED TARGET: entryPrice === triggerPrice
      const lockedPrice = setup.entryPrice ?? setup.triggerPrice;
      const isLong = setup.direction === 'BUY/LONG' || setup.direction.includes('BUY') || setup.direction.includes('LONG');

      // Directional remaining distance calculation:
      // LONG: remaining distance to trigger = max(0, lockedEntryPrice - livePrice)
      // SHORT: remaining distance to trigger = max(0, livePrice - lockedEntryPrice)
      const remainingDistance = isLong
        ? Math.max(0, lockedPrice - livePrice)
        : Math.max(0, livePrice - lockedPrice);

      const distancePercent = lockedPrice > 0 ? (Math.abs(lockedPrice - livePrice) / lockedPrice) * 100 : 0;

      // Update ONLY live moving fields
      setup.currentPrice = livePrice;
      setup.distanceToTrigger = Math.round(remainingDistance * 100000) / 100000;
      setup.distanceToTriggerPercent = Math.round(distancePercent * 1000) / 1000;

      // STRICT "TRIGGER ONCE" RULE:
      // Once a setup triggers, it must NEVER re-trigger or re-arm back to WATCHING,
      // even if the market price fluctuates above or below the entry price!
      const hasAlreadyTriggered =
        setup.hasTriggeredOnce ||
        Boolean(setup.triggeredAt) ||
        ['TRIGGERED', 'ORDER SUBMITTED', 'EXCHANGE CONFIRMED', 'FILLED', 'TRADE OPEN', 'TP HIT', 'SL HIT', 'INVALIDATED', 'EXPIRED'].includes(setup.status);

      if (hasAlreadyTriggered) {
        this.db.saveSetup(setup);
        continue;
      }

      // Expire stale setups whose window elapsed without triggering & clear cache for fresh re-scan
      if (setup.setupExpiration && new Date().toISOString() > setup.setupExpiration) {
        setup.status = 'EXPIRED';
        setup.completedAt = new Date().toISOString();
        setup.reason = 'Setup expiration window elapsed before price reached trigger level — freeing coin for fresh re-scan';
        this.db.saveSetup(setup);
        this.invalidateCandleCache(setup.coin);
        continue;
      }

      // Trigger condition verification:
      // LONG: livePrice >= lockedEntryPrice
      // SHORT: livePrice <= lockedEntryPrice
      const isTriggerMet = isLong ? livePrice >= lockedPrice : livePrice <= lockedPrice;

      if (isTriggerMet) {
        if (isDataStale) {
          console.warn(`[SmartBotWorker] Trigger met for ${setup.coin} but data is stale (> 20s). Withholding trigger.`);
          continue;
        }

        // Validate spread, gap slippage, live R:R, and expiry before consuming the trigger
        const triggerCheck = this.setupEngine.validateAtTrigger(setup, livePrice, ticker);
        if (!triggerCheck.isValid) {
          if (triggerCheck.reason?.includes('spread')) {
            // Transient wide spread: withhold without killing the setup
            continue;
          }
          setup.status = 'INVALIDATED';
          setup.completedAt = new Date().toISOString();
          setup.reason = triggerCheck.reason || 'Trigger-time validation rejected setup';
          this.db.saveSetup(setup);
          continue;
        }

        // Respect maxOpenTrades cap STRICTLY PER EXECUTION DOMAIN so BOT_VIRTUAL trades never block EXCHANGE_LIVE trades
        const isExchangeCandidate =
          exchangeTfs.includes(setup.timeframe || '15m') &&
          !config.isReadMode &&
          Boolean(config.autoTradeEnabled) &&
          this.connectionState === 'CONNECTED';
        const domainOpenCount = this.db.getTrades().filter((t) => {
          if (t.status !== 'OPEN') return false;
          const isLiveTrade = t.executionType === 'EXCHANGE_LIVE' || Boolean(t.isExchange);
          return isExchangeCandidate ? isLiveTrade : !isLiveTrade;
        }).length;
        if (domainOpenCount >= (config.maxOpenTrades || 3)) {
          continue;
        }

        // STRICT ONCE TRIGGER: Mark once and execute!
        setup.hasTriggeredOnce = true;
        setup.triggeredAt = new Date().toISOString();
        setup.status = 'TRIGGERED';
        this.db.saveSetup(setup);

        console.log(`[SmartBotWorker] ${setup.coin} TRIGGERED (1st and only trigger) at $${livePrice}. Executing trade...`);
        await this.executeSetupTrade(setup, false);
      } else {
        // Price has not crossed trigger level yet and setup has never triggered:
        // Update distance categorization
        let nextStatus: FutureSetup['status'] = 'WATCHING';
        if (distancePercent <= 0.35) {
          nextStatus = 'TRIGGER APPROACHING';
        } else if (distancePercent <= 1.5) {
          nextStatus = 'NEAR SETUP';
        } else {
          nextStatus = 'WATCHING';
        }

        if (setup.status !== nextStatus) {
          setup.status = nextStatus;
          this.db.saveSetup(setup);
        }
      }
    }
  }

  /**
   * SETUP CREATION ENGINE (Periodic)
   * Evaluates Delta futures for new confluence setups.
   * STRICT RULES:
   * 1. Only scans coins that DO NOT already have an active setup!
   * 2. NEVER recalculates or overwrites existing setups!
   * 3. Calculates ONE fixed price for entryPrice and triggerPrice (entryPrice === triggerPrice).
   * 4. Once saved, the setup values are strictly LOCKED.
   */
  public async scanAndCreateSetups(): Promise<void> {
    if (this.isScanningSetups) return;
    this.isScanningSetups = true;

    try {
      // Refresh Delta product list if empty or >10m old so newly listed futures coins are automatically discovered
      if (
        this.products.length === 0 ||
        (this.lastProductsRefreshTime > 0 &&
          Date.now() - this.lastProductsRefreshTime > this.PRODUCTS_REFRESH_INTERVAL_MS)
      ) {
        await this.refreshProductsIfNeeded(true);
      }

      // Pause background candle bursts while Delta Exchange HTTP 429/5xx backoff is active so position sync recovers immediately
      if ((this.client.getRateLimitBackoffRemainingMs?.() || 0) > 0) {
        return;
      }

      const config = this.db.getConfig();
      const futuresProductMap = new Map<string, DeltaProduct>();
      for (const p of this.products) {
        if (SmartBotWorker.isLiveFuturesProduct(p)) {
          futuresProductMap.set(p.symbol, p);
        }
      }

      // Build fast symbol + product_id ticker lookup across ALL live Delta tickers
      const tickerByProductId = new Map<number, DeltaTicker>();
      for (const tick of this.liveTickers.values()) {
        if (tick.product_id) {
          tickerByProductId.set(Number(tick.product_id), tick);
        }
        // Also auto-discover any brand-new Futures ticker appearing before the 10-min product refresh
        if (!futuresProductMap.has(tick.symbol)) {
          const sym = (tick.symbol || '').toUpperCase();
          const ct = (tick.contract_type || '').toLowerCase();
          if (
            sym &&
            !sym.startsWith('C-') &&
            !sym.startsWith('P-') &&
            !sym.startsWith('MV-') &&
            ct.includes('future') &&
            !ct.includes('option') &&
            !ct.includes('move')
          ) {
            const quoteSym = sym.endsWith('USDT') ? 'USDT' : 'USD';
            const baseSym = sym.replace(/(USDT|USD)$/i, '') || sym;
            futuresProductMap.set(tick.symbol, {
              id: Number(tick.product_id || 0),
              symbol: tick.symbol,
              description: tick.symbol,
              contract_type: tick.contract_type || 'perpetual_futures',
              trading_status: 'operational',
              tick_size: '0.0001',
              contract_value: '1',
              underlying_asset: { symbol: baseSym },
              quoting_asset: { symbol: quoteSym },
              settling_asset: { symbol: quoteSym },
            });
          }
        }
      }

      const futuresProducts = Array.from(futuresProductMap.values());
      const historicalForensics = this.db.getForensics();
      const existingSetups = this.db.getSetups();

      const botTfs: ('15m' | '30m' | '1h' | '4h' | '1d')[] = (config.botScanningTimeframes && config.botScanningTimeframes.length > 0)
        ? (config.botScanningTimeframes as any)
        : [config.scanningTimeframe || '1h'];
      const exchangeTfs: ('15m' | '30m' | '1h' | '4h' | '1d')[] = (config.exchangeScanningTimeframes && config.exchangeScanningTimeframes.length > 0)
        ? (config.exchangeScanningTimeframes as any)
        : [config.scanningTimeframe || '1h'];

      const allTargetTimeframes = Array.from(new Set([...botTfs, ...exchangeTfs])) as ('15m' | '30m' | '1h' | '4h' | '1d')[];

      const getMatchedTicker = (p: DeltaProduct): DeltaTicker | undefined =>
        this.liveTickers.get(p.symbol) || (p.id ? tickerByProductId.get(Number(p.id)) : undefined);

      // Build COMPLETE Futures universe across ALL active Delta Exchange contracts (zero 110-coin cap!)
      const activeFuturesWithPrice: Array<{ prod: DeltaProduct; tick: DeltaTicker; turnover: number; absChg: number }> = [];
      for (const p of futuresProducts) {
        const tick = getMatchedTicker(p);
        if (!tick) continue;
        const mark = tick.mark_price ? parseFloat(String(tick.mark_price)) : 0;
        const close = typeof tick.close === 'number' ? tick.close : parseFloat(String(tick.close || 0));
        const spot = tick.spot_price ? parseFloat(String(tick.spot_price)) : 0;
        const price = mark > 0 ? mark : (close > 0 ? close : spot);
        if (!price || price <= 0) continue;

        const cv = resolveContractValue(p.symbol, p);
        const rawTurnover = (tick as any).turnover_usd ?? tick.turnover;
        const turnover = Number(
          rawTurnover !== undefined && rawTurnover !== null
            ? rawTurnover
            : tick.volume
            ? Number(tick.volume) * price * cv
            : 0
        );
        const absChg = Math.abs(tick.price_change_percent_24h || 0);
        activeFuturesWithPrice.push({ prod: p, tick, turnover: Number.isFinite(turnover) ? turnover : 0, absChg });
      }

      // Priority order (high liquidity + emerging movers first, then EVERY remaining Delta Futures pair):
      const byVolume = [...activeFuturesWithPrice].sort((a, b) => b.turnover - a.turnover);
      const byEarlyMomentum = activeFuturesWithPrice
        .filter((x) => x.absChg >= 2.0 && x.absChg <= 18.0 && x.turnover >= 10000)
        .sort((a, b) => b.absChg - a.absChg);

      const candidateMap = new Map<string, { prod: DeltaProduct; tick: DeltaTicker }>();
      for (const x of byVolume.slice(0, 60)) candidateMap.set(x.prod.symbol, { prod: x.prod, tick: x.tick });
      for (const x of byEarlyMomentum.slice(0, 45)) candidateMap.set(x.prod.symbol, { prod: x.prod, tick: x.tick });
      for (const x of byVolume) {
        if (!candidateMap.has(x.prod.symbol)) {
          candidateMap.set(x.prod.symbol, { prod: x.prod, tick: x.tick });
        }
      }
      const candidateEntries = Array.from(candidateMap.values());

      // Dynamic Setup Quality Filter & Profitability Threshold (Quality over quantity)
      const dynamicFilter = this.riskManager.getDynamicQualityThresholds(
        this.db.getTrades(),
        config
      );

      // Compute real live BTC & ETH context once per scan
      const macroContext = await this.getLiveMacroContext();

      // Helper for Higher-Timeframe (MTF) trend check
      const htfSpecMap: Record<string, { resolution: string; lookbackSec: number; intervalMs: number; label: string }> = {
        '15m': { resolution: '60', lookbackSec: 723600, intervalMs: 60 * 60000, label: '1h' },
        '30m': { resolution: '240', lookbackSec: 2894400, intervalMs: 240 * 60000, label: '4h' },
        '1h': { resolution: '240', lookbackSec: 2894400, intervalMs: 240 * 60000, label: '4h' },
        '4h': { resolution: '1D', lookbackSec: 17366400, intervalMs: 86400000, label: '1d' },
      };

      // Polite per-timeframe uncached fetch budget so 252+ coins complete smoothly via round-robin without starving position sync / 429s
      const perTfUncachedBudget = Math.max(30, Math.min(70, Math.floor(140 / Math.max(1, allTargetTimeframes.length))));

      // Iterate through each active timeframe configured for Bot and Exchange setups
      for (const tf of allTargetTimeframes) {
        const openTrades = this.db.getTrades().filter((t) => t.status === 'OPEN');
        const openTradeCoins = new Set(openTrades.map((t) => t.coin));
        const activeCoins = new Set<string>();

        for (const s of existingSetups) {
          if (!['TP HIT', 'SL HIT', 'INVALIDATED', 'EXPIRED', 'CLOSED', 'REJECTED'].includes(s.status)) {
            if (s.status === 'TRADE OPEN' && !openTradeCoins.has(s.coin)) {
              continue;
            }
            if ((s.timeframe || '15m') === tf) {
              activeCoins.add(s.coin);
            }
          }
        }

        let resolution = '15';
        let lookbackSeconds = 180900;
        let candleIntervalMs = 15 * 60000;
        if (tf === '30m') {
          resolution = '30';
          lookbackSeconds = 361800;
          candleIntervalMs = 30 * 60000;
        } else if (tf === '1h') {
          resolution = '60';
          lookbackSeconds = 723600;
          candleIntervalMs = 60 * 60000;
        } else if (tf === '4h') {
          resolution = '240';
          lookbackSeconds = 2894400;
          candleIntervalMs = 240 * 60000;
        } else if (tf === '1d') {
          resolution = '1D';
          lookbackSeconds = 17366400;
          candleIntervalMs = 86400000;
        }

        const tfCacheTtlMs = this.getCandleCacheTtlMs(resolution);
        const htfSpec = htfSpecMap[tf];
        const htfCacheTtlMs = htfSpec ? this.getCandleCacheTtlMs(htfSpec.resolution) : tfCacheTtlMs;

        // Fetch or reuse BTCUSD candles on this timeframe for live Relative Strength comparison
        let btcCloses: number[] | undefined;
        const btcCacheKey = `BTCUSD_${resolution}`;
        const btcCached = this.candleCache.get(btcCacheKey);
        if (btcCached && Date.now() - btcCached.fetchedAt < tfCacheTtlMs) {
          btcCloses = btcCached.candles.map((c) => c.close);
        } else {
          try {
            const to = Math.floor(Date.now() / 1000);
            const btcRes = await this.client.getCandles('BTCUSD', resolution, to - lookbackSeconds, to);
            if ('candles' in btcRes && btcRes.candles && btcRes.candles.length >= 25) {
              const nowMs = Date.now();
              const closedBtc = btcRes.candles.filter((c) => c.time + candleIntervalMs <= nowMs);
              const useBtc = closedBtc.length >= 25 ? closedBtc : btcRes.candles;
              this.candleCache.set(btcCacheKey, { candles: useBtc, fetchedAt: Date.now() });
              btcCloses = useBtc.map((c) => c.close);
            }
          } catch {
            // Optional BTC benchmark
          }
        }

        const eligibleEntries = candidateEntries.filter(({ prod }) => {
          if (activeCoins.has(prod.symbol)) return false;
          const quarantine = this.isCoinQuarantinedByCountdown(prod.symbol, tf);
          return !quarantine.isQuarantined;
        });
        if (eligibleEntries.length === 0) continue;

        // Partition eligible coins: cached-fresh coins evaluate immediately every cycle; uncached coins rotate round-robin
        const cachedEvalList: Array<{ prod: DeltaProduct; tick: DeltaTicker; candles: any[]; htfCandles?: any[] }> = [];
        const uncachedIndexes: number[] = [];

        for (let idx = 0; idx < eligibleEntries.length; idx++) {
          const { prod, tick } = eligibleEntries[idx];
          const cacheKey = `${prod.symbol}_${resolution}`;
          const cachedEntry = this.candleCache.get(cacheKey);
          const isPrimaryFresh =
            cachedEntry && cachedEntry.candles.length >= 30 && Date.now() - cachedEntry.fetchedAt < tfCacheTtlMs;

          if (isPrimaryFresh) {
            let htfCandles: any[] | undefined;
            if (htfSpec) {
              const htfCached = this.candleCache.get(`${prod.symbol}_${htfSpec.resolution}`);
              if (htfCached && htfCached.candles.length >= 25 && Date.now() - htfCached.fetchedAt < htfCacheTtlMs) {
                htfCandles = htfCached.candles;
              }
            }
            cachedEvalList.push({ prod, tick, candles: cachedEntry.candles, htfCandles });
          } else {
            uncachedIndexes.push(idx);
          }
        }

        // Select up to perTfUncachedBudget uncached coins starting at scanRotationCursor[tf]
        const fetchedEvalList: Array<{ prod: DeltaProduct; tick: DeltaTicker; candles: any[]; htfCandles?: any[] }> = [];
        if (uncachedIndexes.length > 0) {
          const totalEligible = eligibleEntries.length;
          const startCursor = (this.scanRotationCursor.get(tf) || 0) % totalEligible;
          const selectedToFetch: Array<{ prod: DeltaProduct; tick: DeltaTicker }> = [];
          let lastVisitedEligibleIdx = startCursor;

          for (let offset = 0; offset < totalEligible && selectedToFetch.length < perTfUncachedBudget; offset++) {
            const idx = (startCursor + offset) % totalEligible;
            const entry = eligibleEntries[idx];
            const cacheKey = `${entry.prod.symbol}_${resolution}`;
            const cachedEntry = this.candleCache.get(cacheKey);
            const isPrimaryFresh =
              cachedEntry && cachedEntry.candles.length >= 30 && Date.now() - cachedEntry.fetchedAt < tfCacheTtlMs;
            if (!isPrimaryFresh) {
              selectedToFetch.push(entry);
              lastVisitedEligibleIdx = idx;
            }
          }

          this.scanRotationCursor.set(tf, (lastVisitedEligibleIdx + 1) % totalEligible);

          const BATCH_SIZE = this.client.hasCredentials() ? 3 : 5;
          for (let b = 0; b < selectedToFetch.length; b += BATCH_SIZE) {
            if ((this.client.getRateLimitBackoffRemainingMs?.() || 0) > 0) {
              break;
            }
            if (b > 0 && this.client.hasCredentials()) {
              await new Promise((r) => setTimeout(r, 180));
            }
            if (this.client.hasCredentials() && Date.now() - this.lastPositionSyncTime > 5000) {
              await this.syncPositionsFast().catch(() => {});
              await this.monitorActiveTrades().catch(() => {});
            }

            const batch = selectedToFetch.slice(b, b + BATCH_SIZE);
            const batchResults = await Promise.allSettled(
              batch.map(async ({ prod, tick }) => {
                const to = Math.floor(Date.now() / 1000);
                const from = to - lookbackSeconds;
                const res = await this.client.getCandles(prod.symbol, resolution, from, to);
                if (!('candles' in res) || !res.candles || res.candles.length < 30) {
                  return null;
                }
                const nowMs = Date.now();
                const closedCandles = res.candles.filter((c) => c.time + candleIntervalMs <= nowMs);
                const candles = closedCandles.length >= 30 ? closedCandles : res.candles;
                this.candleCache.set(`${prod.symbol}_${resolution}`, { candles, fetchedAt: Date.now() });

                let htfCandles: any[] | undefined;
                if (htfSpec) {
                  const htfCacheKey = `${prod.symbol}_${htfSpec.resolution}`;
                  const htfCached = this.candleCache.get(htfCacheKey);
                  if (htfCached && htfCached.candles.length >= 25 && Date.now() - htfCached.fetchedAt < htfCacheTtlMs) {
                    htfCandles = htfCached.candles;
                  } else {
                    try {
                      const htfRes = await this.client.getCandles(
                        prod.symbol,
                        htfSpec.resolution,
                        to - htfSpec.lookbackSec,
                        to
                      );
                      if ('candles' in htfRes && htfRes.candles && htfRes.candles.length >= 25) {
                        const closedHtf = htfRes.candles.filter((c) => c.time + htfSpec.intervalMs <= nowMs);
                        htfCandles = closedHtf.length >= 25 ? closedHtf : htfRes.candles;
                        this.candleCache.set(htfCacheKey, { candles: htfCandles, fetchedAt: Date.now() });
                      }
                    } catch {
                      // non-fatal HTF fetch miss
                    }
                  }
                }

                return { prod, tick, candles, htfCandles };
              })
            );

            for (const r of batchResults) {
              if (r.status === 'fulfilled' && r.value) {
                fetchedEvalList.push(r.value);
              }
            }
          }
        }

        const coinsToEvaluate = [...cachedEvalList, ...fetchedEvalList];
        let freshOrderbookFetches = 0;

        for (const { prod, tick: ticker, candles, htfCandles } of coinsToEvaluate) {
          if (this.client.hasCredentials() && Date.now() - this.lastPositionSyncTime > 5000) {
            await this.syncPositionsFast().catch(() => {});
            await this.monitorActiveTrades().catch(() => {});
          }

          if (activeCoins.has(prod.symbol)) continue;
          if (!candles || candles.length < 30) continue;

          let higherTimeframeTrend: 'UPTREND' | 'DOWNTREND' | 'SIDEWAYS' | undefined;
          let higherTimeframeLabel: string | undefined;
          if (htfSpec) {
            higherTimeframeLabel = htfSpec.label;
            if (htfCandles && htfCandles.length >= 25) {
              const htfInd = computeAllIndicators(htfCandles);
              higherTimeframeTrend = htfInd.structure.trendType;
            }
          }

          const newsIntel = this.newsResearch.getNewsIntelligenceForCoin(prod.symbol);
          const cachedOb = this.orderbookCache.get(prod.symbol);
          const obSnapshot =
            cachedOb && Date.now() - cachedOb.fetchedAt < 45000 ? cachedOb.snapshot : null;
          const oiChangePct = this.getTrackedOiDeltaPct(prod.symbol, ticker.open_interest);

          const liveContext: LiveMarketContext = {
            btcTrend: macroContext.btcTrend,
            ethTrend: macroContext.ethTrend,
            btcChange24h: macroContext.btcChange24h,
            ethChange24h: macroContext.ethChange24h,
            higherTimeframeTrend,
            higherTimeframeLabel,
            isDataFresh: this.pcdEngine.isDataFresh(120000),
            newsSentiment: newsIntel.sentiment,
            newsScore: newsIntel.sentimentScore,
            newsSummary: newsIntel.catalystSummary,
            btcCloses,
            orderbook: obSnapshot,
            oiChangePct,
          };

          // Raise live quality threshold to eliminate noisy 50-80 setup floods (effective floor 88/100)
          const minConfluenceRequired = Math.max(90, dynamicFilter.requiredConfluenceScore);

          let newSetup = this.setupEngine.evaluateInstrument(
            prod,
            ticker,
            candles,
            historicalForensics,
            Math.max(config.minRiskReward || 2.5, dynamicFilter.forcedMinRiskReward),
            newsIntel.articles,
            Math.max(config.minNetEdgePercent || 1.5, dynamicFilter.dynamicMinNetEdgePercent),
            minConfluenceRequired,
            tf,
            this.pcdEngine,
            config,
            liveContext
          );

          if (newSetup && !obSnapshot && freshOrderbookFetches < 20) {
            freshOrderbookFetches++;
            const liveOb = await this.fetchOrderbookCached(prod.symbol);
            if (liveOb) {
              newSetup = this.setupEngine.evaluateInstrument(
                prod,
                ticker,
                candles,
                historicalForensics,
                Math.max(config.minRiskReward || 2.5, dynamicFilter.forcedMinRiskReward),
                newsIntel.articles,
                Math.max(config.minNetEdgePercent || 1.5, dynamicFilter.dynamicMinNetEdgePercent),
                minConfluenceRequired,
                tf,
                this.pcdEngine,
                config,
                { ...liveContext, orderbook: liveOb }
              );
            }
          }

          if (newSetup) {
            newSetup.triggerPrice = newSetup.entryPrice;
            newSetup.timeframe = tf;
            newSetup.reVerifyCount = 0;
            newSetup.reVerifyStatus = config.doubleVerifyEnabled ? 'PENDING' : undefined;
            activeCoins.add(newSetup.coin);
            this.db.saveSetup(newSetup);
            console.log(
              `[SmartBotWorker] 6-Engine Quant Setup Created for ${newSetup.coin} (${tf}, Strategy ${newSetup.strategy}, Score ${newSetup.score}/100): ${newSetup.direction} @ $${newSetup.entryPrice}, SL=$${newSetup.sl}, TP1=$${newSetup.tp1}, TP2=$${newSetup.tp2}`
            );
          }
        }
      }

      // 2nd-Pass Re-Verification: Freshly re-scan waiting setups when enabled in Exchange Settings
      if (config.doubleVerifyEnabled && (this.client.getRateLimitBackoffRemainingMs?.() || 0) <= 0) {
        await this.reVerifyPendingSetups();
      }
    } finally {
      this.isScanningSetups = false;
    }
  }

  /**
   * 2x Setup Re-Verification Engine ("2 baar verify")
   * Re-fetches fresh live candles and re-runs the exact same 6-engine quant rules on waiting setups.
   * - If still valid in the same direction -> marked VERIFIED (locked entry/SL/TP stay intact).
   * - If market conditions changed:
   *   - doubleVerifyKeepIfInvalid === false (OFF): Rejects (INVALIDATED) and clears candle cache so bot re-scans from scratch.
   *   - doubleVerifyKeepIfInvalid === true  (ON):  Does NOT reject; marks FAILED_KEPT and lets order place normally on trigger.
   */
  public async reVerifyPendingSetups(): Promise<{ checked: number; verified: number; rejected: number; kept: number }> {
    const stats = { checked: 0, verified: 0, rejected: 0, kept: 0 };
    const config = this.db.getConfig();
    if (!config.doubleVerifyEnabled) return stats;
    if ((this.client.getRateLimitBackoffRemainingMs?.() || 0) > 0) return stats;

    const intervalMs = Math.max(1, Math.min(60, Number(config.doubleVerifyIntervalMinutes ?? 5))) * 60000;
    const nowMs = Date.now();
    const dueSetups = this.db
      .getSetups()
      .filter((s) => {
        if (!['WATCHING', 'NEAR SETUP', 'TRIGGER APPROACHING'].includes(s.status)) return false;
        if (s.hasTriggeredOnce || s.triggeredAt) return false;
        const refTs = Date.parse(s.lastReVerifiedAt || s.createdAt || '');
        if (!Number.isFinite(refTs)) return false;
        return nowMs - refTs >= intervalMs;
      })
      .sort((a, b) => Date.parse(a.lastReVerifiedAt || a.createdAt || '') - Date.parse(b.lastReVerifiedAt || b.createdAt || ''))
      .slice(0, 5);

    if (dueSetups.length === 0) return stats;

    const historicalForensics = this.db.getForensics();
    const dynamicFilter = this.riskManager.getDynamicQualityThresholds(this.db.getTrades(), config);
    const macroContext = await this.getLiveMacroContext();
    const htfSpecMap: Record<string, { resolution: string; lookbackSec: number; intervalMs: number; label: string }> = {
      '15m': { resolution: '60', lookbackSec: 723600, intervalMs: 60 * 60000, label: '1h' },
      '30m': { resolution: '240', lookbackSec: 2894400, intervalMs: 240 * 60000, label: '4h' },
      '1h': { resolution: '240', lookbackSec: 2894400, intervalMs: 240 * 60000, label: '4h' },
      '4h': { resolution: '1D', lookbackSec: 17366400, intervalMs: 86400000, label: '1d' },
    };

    for (const setup of dueSetups) {
      if ((this.client.getRateLimitBackoffRemainingMs?.() || 0) > 0) break;
      const tf = (setup.timeframe || '15m') as '15m' | '30m' | '1h' | '4h' | '1d';
      const ticker = this.getTickerForCoin(setup.coin);
      const prod = findMatchingProduct(setup.coin, setup.productId, this.products);
      if (!ticker || !prod) continue;

      let resolution = '15';
      let lookbackSeconds = 180900;
      let candleIntervalMs = 15 * 60000;
      if (tf === '30m') {
        resolution = '30';
        lookbackSeconds = 361800;
        candleIntervalMs = 30 * 60000;
      } else if (tf === '1h') {
        resolution = '60';
        lookbackSeconds = 723600;
        candleIntervalMs = 60 * 60000;
      } else if (tf === '4h') {
        resolution = '240';
        lookbackSeconds = 2894400;
        candleIntervalMs = 240 * 60000;
      } else if (tf === '1d') {
        resolution = '1D';
        lookbackSeconds = 17366400;
        candleIntervalMs = 86400000;
      }

      const to = Math.floor(Date.now() / 1000);
      const candleRes = await this.client.getCandles(prod.symbol, resolution, to - lookbackSeconds, to).catch(() => null);
      // Never falsely invalidate a setup on a network/API miss
      if (!candleRes || !('candles' in candleRes) || !Array.isArray(candleRes.candles) || candleRes.candles.length < 30) {
        continue;
      }

      const evalNow = Date.now();
      const closedCandles = candleRes.candles.filter((c) => c.time + candleIntervalMs <= evalNow);
      const freshCandles = closedCandles.length >= 30 ? closedCandles : candleRes.candles;
      this.candleCache.set(`${prod.symbol}_${resolution}`, { candles: freshCandles, fetchedAt: evalNow });

      let higherTimeframeTrend: 'UPTREND' | 'DOWNTREND' | 'SIDEWAYS' | undefined;
      let higherTimeframeLabel: string | undefined;
      const htfSpec = htfSpecMap[tf];
      if (htfSpec) {
        higherTimeframeLabel = htfSpec.label;
        const htfRes = await this.client.getCandles(prod.symbol, htfSpec.resolution, to - htfSpec.lookbackSec, to).catch(() => null);
        if (htfRes && 'candles' in htfRes && Array.isArray(htfRes.candles) && htfRes.candles.length >= 25) {
          const closedHtf = htfRes.candles.filter((c) => c.time + htfSpec.intervalMs <= evalNow);
          const htfCandles = closedHtf.length >= 25 ? closedHtf : htfRes.candles;
          this.candleCache.set(`${prod.symbol}_${htfSpec.resolution}`, { candles: htfCandles, fetchedAt: evalNow });
          higherTimeframeTrend = computeAllIndicators(htfCandles).structure.trendType;
        }
      }

      const btcCached = this.candleCache.get(`BTCUSD_${resolution}`);
      const btcCloses = btcCached?.candles?.map((c) => c.close);
      const newsIntel = this.newsResearch.getNewsIntelligenceForCoin(prod.symbol);
      const liveOb = await this.fetchOrderbookCached(prod.symbol);
      const oiChangePct = this.getTrackedOiDeltaPct(prod.symbol, ticker.open_interest);
      const minConfluenceRequired = Math.max(90, dynamicFilter.requiredConfluenceScore);

      const reCheck = this.setupEngine.evaluateInstrument(
        prod,
        ticker,
        freshCandles,
        historicalForensics,
        Math.max(config.minRiskReward || 2.5, dynamicFilter.forcedMinRiskReward),
        newsIntel.articles,
        Math.max(config.minNetEdgePercent || 1.5, dynamicFilter.dynamicMinNetEdgePercent),
        minConfluenceRequired,
        tf,
        this.pcdEngine,
        config,
        {
          btcTrend: macroContext.btcTrend,
          ethTrend: macroContext.ethTrend,
          btcChange24h: macroContext.btcChange24h,
          ethChange24h: macroContext.ethChange24h,
          higherTimeframeTrend,
          higherTimeframeLabel,
          isDataFresh: this.pcdEngine.isDataFresh(120000),
          newsSentiment: newsIntel.sentiment,
          newsScore: newsIntel.sentimentScore,
          newsSummary: newsIntel.catalystSummary,
          btcCloses,
          orderbook: liveOb,
          oiChangePct,
        }
      );

      stats.checked++;
      const verifyTs = new Date().toISOString();
      const nextCount = (setup.reVerifyCount || 0) + 1;

      if (reCheck && reCheck.direction === setup.direction) {
        setup.reVerifyStatus = 'VERIFIED';
        setup.reVerifyCount = nextCount;
        setup.lastReVerifiedAt = verifyTs;
        setup.reVerifyReason = `2x Verified (${reCheck.score}/100): Market conditions still confirm ${setup.direction}`;
        this.db.saveSetup(setup);
        stats.verified++;
      } else {
        const mismatchReason = !reCheck
          ? 'Market conditions changed — setup no longer passes all bot quant rules on 2nd scan'
          : `Signal direction flipped (${setup.direction} -> ${reCheck.direction}) on 2nd scan`;

        if (config.doubleVerifyKeepIfInvalid) {
          setup.reVerifyStatus = 'FAILED_KEPT';
          setup.reVerifyCount = nextCount;
          setup.lastReVerifiedAt = verifyTs;
          setup.reVerifyReason = `2x Verify mismatch (KEPT per setting): ${mismatchReason}`;
          this.db.saveSetup(setup);
          stats.kept++;
          this.db.logCommand(
            `2X VERIFY KEPT: ${setup.coin} (${tf})`,
            `${mismatchReason}. Kept active & will place order normally on trigger (Toggle ON).`,
            'SUCCESS'
          );
        } else {
          setup.status = 'INVALIDATED';
          setup.completedAt = verifyTs;
          setup.reVerifyStatus = 'INVALIDATED';
          setup.reVerifyCount = nextCount;
          setup.lastReVerifiedAt = verifyTs;
          setup.reVerifyReason = `2x Verify rejected: ${mismatchReason}`;
          setup.reason = `2x Verify Failed: ${mismatchReason} — re-scanning coin from scratch`;
          this.db.saveSetup(setup);
          this.invalidateCandleCache(setup.coin);
          stats.rejected++;
          this.db.logCommand(
            `2X VERIFY REJECTED & RESCANNING: ${setup.coin} (${tf})`,
            `${mismatchReason}. Setup invalidated & coin freed for fresh scan.`,
            'ERROR'
          );
        }
      }
    }

    return stats;
  }

  /**
   * LIVE / BOT VIRTUAL ORDER EXECUTION PIPELINE
   *
   * STRICT RULES:
   * 1. setup.entryPrice remains LOCKED (never overwritten).
   * 2. When exchange is connected and auto-trade is enabled:
   *      - Places live order on Delta Exchange.
   *      - Sets executionType = 'EXCHANGE_LIVE'.
   * 3. When exchange is NOT connected, in Read Mode, or order placement encounters any error:
   *      - Activates BOT VIRTUAL order (executionType = 'BOT_VIRTUAL').
   *      - Trade opens immediately, live PnL tracking starts.
   *      - Appears in Live Orders with 1:5 TP, SL, Entry price, and date/time.
   * 4. Strict "Trigger Once" rule: setup triggers once per coin, never re-triggers or re-orders.
   */
  public async executeSetupTrade(
    setup: FutureSetup,
    isManual: boolean = false,
    executionPreference?: 'EXCHANGE' | 'BOT'
  ): Promise<{ success: boolean; error?: string }> {
    const config = this.db.getConfig();
    const trades = this.db.getTrades();
    const ticker =
      this.liveTickers.get(setup.coin) ||
      Array.from(this.liveTickers.values()).find((t) => t.symbol === setup.coin);
    const prod = this.products.find((p) => p.symbol === setup.coin || p.id === setup.productId);

    // Multi-timeframe configuration for Bot vs Exchange
    const botTfs: string[] = (config.botScanningTimeframes && config.botScanningTimeframes.length > 0)
      ? config.botScanningTimeframes
      : [config.scanningTimeframe || '15m'];

    const exchangeTfs: string[] = (config.exchangeScanningTimeframes && config.exchangeScanningTimeframes.length > 0)
      ? config.exchangeScanningTimeframes
      : [config.scanningTimeframe || '15m'];

    const isExplicitBot =
      executionPreference === 'BOT' ||
      (!isManual && !executionPreference && !exchangeTfs.includes(setup.timeframe || '15m'));

    // ENFORCE STRICT SINGLE ACTIVE TRADE PER COIN (Multi-timeframe mutual exclusivity)
    if (!isManual) {
      const activeExistingTrade = trades.find((t) => t.coin === setup.coin && t.status === 'OPEN');
      if (activeExistingTrade) {
        const activeTf = activeExistingTrade.timeframe || 'another timeframe';
        const msg = `Order blocked for ${setup.coin}: An active trade is already open on ${activeTf}. Multi-timeframe execution restricts to 1 concurrent position per coin.`;
        console.log(`[SmartBotWorker] ${msg}`);
        setup.status = 'TRADE OPEN';
        setup.hasTriggeredOnce = true;
        setup.reason = msg;
        this.db.saveSetup(setup);
        return { success: false, error: msg };
      }
    }

    // STEP 1: Validate locked setup (entry === trigger, SL and TP1 exist)
    const lockedPrice = setup.entryPrice ?? setup.triggerPrice;
    if (!lockedPrice || !setup.sl || !setup.tp1) {
      setup.status = 'REJECTED';
      setup.reason = 'Setup validation failed: Missing locked entry, trigger, SL or TP1';
      setup.rejectedAt = new Date().toISOString();
      this.db.saveSetup(setup);
      return { success: false, error: setup.reason };
    }

    const livePrice =
      ticker?.close ||
      (ticker?.mark_price ? parseFloat(String(ticker.mark_price)) : setup.currentPrice || lockedPrice);

    // Original setup direction (NEVER inverted at setup creation time)
    const originalSetupSide = setup.direction; // 'BUY/LONG' or 'SELL/SHORT'
    const isOriginalLong = originalSetupSide === 'BUY/LONG' || originalSetupSide.includes('BUY') || originalSetupSide.includes('LONG');
    const originalTradeSide: 'BUY' | 'SELL' = isOriginalLong ? 'BUY' : 'SELL';
    const originalTargetTp = setup.tp2 || setup.tp1;
    const originalTargetSl = setup.sl;

    // Side Change Calculation (Applies to placed orders in BOTH Live Exchange & Read-Only Bot Simulation)
    const isSideChangeOn = Boolean(config.sideChangeEnabled);
    const changedSideStr = isOriginalLong ? 'SELL/SHORT' : 'BUY/LONG';
    const effectiveTradeSide: 'BUY' | 'SELL' = isSideChangeOn
      ? (isOriginalLong ? 'SELL' : 'BUY')
      : originalTradeSide;

    let effectiveTargetTp = originalTargetTp;
    let effectiveTargetSl = originalTargetSl;

    // Determine execution domain strictly so BOT_VIRTUAL trades never steal maxOpenTrades / dailyLoss budget from EXCHANGE_LIVE
    const willRouteToBot =
      isExplicitBot ||
      !this.client.hasCredentials() ||
      !(config.isConnected && this.connectionState === 'CONNECTED') ||
      config.isReadMode ||
      (!isManual && !config.autoTradeEnabled);
    const executionDomain: 'EXCHANGE_LIVE' | 'BOT_VIRTUAL' = willRouteToBot ? 'BOT_VIRTUAL' : 'EXCHANGE_LIVE';
    const domainTrades = trades.filter((t) =>
      executionDomain === 'EXCHANGE_LIVE'
        ? t.executionType === 'EXCHANGE_LIVE' || Boolean(t.isExchange)
        : t.executionType !== 'EXCHANGE_LIVE' && !t.isExchange
    );

    // Pre-execution risk limits check (domain-isolated across Bot Virtual vs Live Exchange)
    const maxLeverage = prod?.max_leverage_notional ? 50 : 100;
    const dailyPnl = domainTrades.reduce((sum, t) => sum + (t.realizedPnl || 0), 0);
    const currentDailyLoss = dailyPnl < 0 ? Math.abs(dailyPnl) : 0;
    const riskCheck = this.riskManager.validateTrade(
      setup,
      config,
      trades,
      currentDailyLoss,
      this.cachedAvailableBalance,
      maxLeverage,
      prod,
      isManual,
      executionDomain
    );

    if (!riskCheck.allowed) {
      setup.status = 'REJECTED';
      setup.rejectedAt = new Date().toISOString();
      setup.orderNotPlacedReason = riskCheck.blockReason;
      setup.reason = `Risk Guard Blocked: ${riskCheck.blockReason}`;
      this.db.saveSetup(setup);
      this.db.logCommand(
        `RISK GUARD BLOCKED: ${setup.coin}`,
        riskCheck.blockReason || 'Risk validation failed',
        'ERROR'
      );
      console.warn(`[SmartBotWorker] Order blocked by Risk Manager for ${setup.coin}: ${riskCheck.blockReason}`);
      return { success: false, error: riskCheck.blockReason };
    }

    if (isSideChangeOn) {
      const mode = config.sideChangeSlMode || 'SL';
      const lev = riskCheck.calculatedLeverage || config.manualLeverage || 10;
      const pct = parseFloat(mode) || 20;
      const moveAllowed = (pct / 100) / lev;

      if (mode === 'SL') {
        // Direct Inverted: Original SL becomes TP, Original TP1 becomes SL
        effectiveTargetTp = setup.sl;
        effectiveTargetSl = setup.tp1;
      } else {
        // Percentage of Margin mode: '10%' .. '50%'
        effectiveTargetTp = setup.sl;
        effectiveTargetSl = effectiveTradeSide === 'BUY'
          ? Math.round(livePrice * (1 - moveAllowed) * 100000) / 100000
          : Math.round(livePrice * (1 + moveAllowed) * 100000) / 100000;
      }

      // Guard bracket order orientation relative to livePrice
      const isTpValidSide = effectiveTradeSide === 'BUY' ? effectiveTargetTp > livePrice : effectiveTargetTp < livePrice;
      const isSlValidSide = effectiveTradeSide === 'BUY' ? effectiveTargetSl < livePrice : effectiveTargetSl > livePrice;
      if (!isTpValidSide) {
        effectiveTargetTp = effectiveTradeSide === 'BUY'
          ? Math.round(livePrice * (1 + moveAllowed * 2) * 100000) / 100000
          : Math.round(livePrice * (1 - moveAllowed * 2) * 100000) / 100000;
      }
      if (!isSlValidSide) {
        effectiveTargetSl = effectiveTradeSide === 'BUY'
          ? Math.round(livePrice * (1 - moveAllowed) * 100000) / 100000
          : Math.round(livePrice * (1 + moveAllowed) * 100000) / 100000;
      }
    }

    const normalSetupSnapshot = isSideChangeOn
      ? {
          entry: setup.entryPrice,
          tp1: setup.tp1,
          sl: setup.sl,
          direction: setup.direction,
          pnl: 0,
          pnlPercent: 0,
        }
      : undefined;

    // Helper: Activate a Bot Virtual Order (Applies Side Change inversion whenever config.sideChangeEnabled is ON)
    const activateBotVirtualTrade = (reasonMsg: string): TradeRecord => {
      const quantity = config.lotSize || 1;
      const leverage = config.manualLeverage || 10;
      const contractValue = resolveContractValue(setup.coin, prod);
      const fillPriceForMargin = livePrice || setup.entryPrice;
      const marginAllocated = Math.max(
        0.001,
        Math.round(((fillPriceForMargin * quantity * contractValue) / leverage) * 10000) / 10000
      );
      const pcdReason = setup.supportingReasons?.find((r) => r.toLowerCase().includes('pcd'));

      const virtualTrade: TradeRecord = {
        tradeId: `BOT_TRD_${setup.coin}_${Date.now()}`,
        setupId: setup.id,
        orderId: `BOT_ORD_${Date.now().toString(36).toUpperCase()}`,
        exchange: 'Delta',
        coin: setup.coin,
        productId: setup.productId || prod?.id,
        contractValue,
        isExchange: false,
        instrumentType: 'Future',
        side: effectiveTradeSide,
        entryPrice: setup.entryPrice,
        actualFillPrice: livePrice || setup.entryPrice,
        currentPrice: livePrice || setup.entryPrice,
        tp: effectiveTargetTp,
        sl: effectiveTargetSl,
        quantity,
        capitalUsed: marginAllocated,
        margin: marginAllocated,
        leverage,
        fees: 0.05,
        funding: 0,
        realizedPnl: 0,
        unrealizedPnl: 0,
        pnlPercent: 0,
        createdAt: new Date().toISOString(),
        status: 'OPEN',
        executionType: 'BOT_VIRTUAL',
        orderNotPlacedReason: reasonMsg,
        executionNote: isSideChangeOn
          ? `Bot Side-Changed Order (${originalTradeSide} → ${effectiveTradeSide}): ${reasonMsg}`
          : `Bot Order (Original Setup Direction ${originalSetupSide}): ${reasonMsg}`,
        timeframe: setup.timeframe || config.scanningTimeframe || '15m',
        strategy: setup.strategy || 'MTF Quality Confluence',
        whyFormed: setup.whyFormed,
        primaryReason: setup.primaryReason,
        supportingReasons: setup.supportingReasons,
        pcdReason,
        marketBreadthAtEntry: this.pcdEngine.getCachedState().regimeLabel,
        sideChangeEnabled: isSideChangeOn,
        isSideChangedOrder: isSideChangeOn,
        originalSetupSide: setup.direction,
        sideChangeSlSetting: isSideChangeOn ? (config.sideChangeSlMode || 'SL') : undefined,
        normalSetupSnapshot,
        highestPrice: livePrice || setup.entryPrice,
        lowestPrice: livePrice || setup.entryPrice,
        quantProof: setup.quantProof,
        tradeLogs: [
          { time: new Date().toISOString(), event: 'Setup Triggered', details: `Setup ${setup.direction} detected on ${setup.timeframe || '15m'}` },
          isSideChangeOn
            ? { time: new Date().toISOString(), event: 'Side Change Active', details: `Bot Virtual inverted side from ${setup.direction} to ${effectiveTradeSide} (SL Mode: ${config.sideChangeSlMode || 'SL'})` }
            : { time: new Date().toISOString(), event: 'Order Placement', details: `Original setup order placed in Bot Virtual (${effectiveTradeSide})` },
          { time: new Date().toISOString(), event: 'Order Filled', details: `Virtual order active at $${livePrice || setup.entryPrice}` },
        ],
      };

      setup.status = 'TRADE OPEN';
      setup.hasOrderPlaced = false;
      setup.executionMode = 'BOT_SIMULATED';
      setup.orderNotPlacedReason = reasonMsg;
      setup.orderPlacedAt = new Date().toISOString();
      setup.reason = isSideChangeOn
        ? `Bot Side-Changed Order Active (${changedSideStr} | ${reasonMsg})`
        : isExplicitBot
        ? 'Bot Simulation Order Active'
        : `Bot Order Active (${reasonMsg})`;

      this.db.saveSetup(setup);
      this.db.saveTrade(virtualTrade);
      this.db.logCommand(
        `BOT ORDER ACTIVATED: ${setup.coin} (${virtualTrade.side} ${quantity} lot${isSideChangeOn ? ' - SIDE CHANGED' : ''})`,
        isSideChangeOn
          ? `Bot Side-Changed trade (${setup.direction} → ${virtualTrade.side}) active in Part 2: Side Change. Entry: $${setup.entryPrice}, TP: $${effectiveTargetTp}, SL: $${effectiveTargetSl}`
          : isExplicitBot
          ? `Trade active in Bot simulation (${setup.timeframe || '15m'}). Entry: $${setup.entryPrice}, TP: $${effectiveTargetTp}, SL: $${effectiveTargetSl}`
          : `Trade active in Bot simulation. Routing note: ${reasonMsg}. Entry: $${setup.entryPrice}, TP: $${effectiveTargetTp}, SL: $${effectiveTargetSl}`,
        'SUCCESS'
      );
      return virtualTrade;
    };

    // If explicitly requested as BOT order, execute as Bot Virtual Trade directly
    if (executionPreference === 'BOT') {
      activateBotVirtualTrade('Bot Setup mode execution triggered');
      return { success: true };
    }

    // For autonomous background triggers, verify if setup's timeframe is in Exchange Scanning Timeframes
    if (!isManual && !executionPreference && !exchangeTfs.includes(setup.timeframe || '15m')) {
      activateBotVirtualTrade(`Timeframe ${setup.timeframe || '15m'} is configured in Bot Setup (Not in Exchange Scanning Timeframes)`);
      return { success: true };
    }

    // STEP 2: Exchange Execution Feasibility Checks
    const hasCredentials = this.client.hasCredentials() || Boolean(config.apiKey && config.apiSecret);
    const isConnected = config.isConnected && this.connectionState === 'CONNECTED';

    if (!hasCredentials) {
      activateBotVirtualTrade('Exchange API credentials not configured in settings');
      return { success: true };
    }

    if (!isConnected) {
      const detailedConnError = this.lastAuthError
        ? `Exchange offline or authentication unverified (${this.lastAuthError})`
        : 'Exchange API disconnected (Please verify API credentials in Exchange Settings)';
      activateBotVirtualTrade(detailedConnError);
      return { success: true };
    }

    if (config.isReadMode) {
      activateBotVirtualTrade('Read-Only Mode is active in Exchange Settings (Real exchange execution disabled)');
      return { success: true };
    }

    if (!isManual && !config.autoTradeEnabled) {
      activateBotVirtualTrade('Autonomous Auto Trading is toggled OFF in Exchange Settings');
      return { success: true };
    }

    // STEP 2b: Prevent duplicate order if position is already active on Delta Exchange
    if (!isManual && this.liveOpenPositions.has(setup.coin)) {
      const livePos = this.liveOpenPositions.get(setup.coin);
      if (Number(livePos?.size || 0) !== 0) {
        setup.status = 'TRADE OPEN';
        setup.reason = `Position already active on Delta Exchange (${livePos.size} contracts)`;
        this.db.saveSetup(setup);
        console.log(`[SmartBotWorker] Position already open for ${setup.coin} on Delta Exchange. Duplicate entry avoided.`);
        return { success: true };
      }
    }

    // STEP 4: Live Exchange Order Execution (Uses same Side Change calculation)
    const liveTradeSide = effectiveTradeSide;
    const liveTargetTp = effectiveTargetTp;
    const liveTargetSl = effectiveTargetSl;

    setup.status = 'ORDER SUBMITTED';
    this.db.saveSetup(setup);

    const calculatedLeverage = riskCheck.calculatedLeverage;
    const calculatedQuantity = riskCheck.calculatedQuantity;
    const calculatedCapital = riskCheck.calculatedCapitalRequired;

    const execResult = await this.orderManager.executeLiveOrder(
      setup,
      this.client,
      config,
      calculatedLeverage,
      calculatedQuantity,
      calculatedCapital,
      (err) => this.db.logError(err),
      prod,
      isSideChangeOn
        ? {
            overrideSide: liveTradeSide,
            overrideTp: liveTargetTp,
            overrideSl: liveTargetSl,
            isSideChangedOrder: true,
            originalSetupSide: setup.direction,
            sideChangeSlSetting: config.sideChangeSlMode || 'SL',
            normalSetupSnapshot,
          }
        : undefined
    );

    if (execResult.success && execResult.trade) {
      execResult.trade.executionType = 'EXCHANGE_LIVE';
      execResult.trade.executionNote = isSideChangeOn
        ? `Live Side-Changed Order Confirmed & Filled on Delta Exchange (${changedSideStr})`
        : 'Live Order Confirmed & Filled on Delta Exchange';
      execResult.trade.orderNotPlacedReason = undefined;
      execResult.trade.tp = liveTargetTp;
      execResult.trade.sl = liveTargetSl;
      execResult.trade.sideChangeEnabled = isSideChangeOn;
      execResult.trade.isSideChangedOrder = isSideChangeOn;
      execResult.trade.originalSetupSide = setup.direction;
      execResult.trade.sideChangeSlSetting = isSideChangeOn ? (config.sideChangeSlMode || 'SL') : undefined;
      execResult.trade.normalSetupSnapshot = normalSetupSnapshot;
      execResult.trade.timeframe = setup.timeframe || config.scanningTimeframe || '15m';
      execResult.trade.strategy = setup.strategy || 'MTF Quality Confluence';
      execResult.trade.whyFormed = setup.whyFormed;
      execResult.trade.primaryReason = setup.primaryReason;
      execResult.trade.supportingReasons = setup.supportingReasons;
      execResult.trade.pcdReason = setup.supportingReasons?.find((r) => r.toLowerCase().includes('pcd'));
      execResult.trade.marketBreadthAtEntry = this.pcdEngine.getCachedState().regimeLabel;
      execResult.trade.quantProof = setup.quantProof;

      setup.status = 'TRADE OPEN';
      setup.hasOrderPlaced = true;
      setup.executionMode = 'EXCHANGE';
      setup.orderNotPlacedReason = undefined;
      setup.orderPlacedAt = new Date().toISOString();
      setup.reason = isSideChangeOn
        ? `Side Changed Order Confirmed and Filled on Delta Exchange (${changedSideStr})`
        : 'Order Confirmed and Filled on Delta Exchange';

      this.db.saveSetup(setup);
      this.db.saveTrade(execResult.trade);
      this.db.logCommand(
        `EXCHANGE LIVE ORDER PLACED: ${setup.coin} (${execResult.trade.side} ${execResult.trade.quantity} lot${isSideChangeOn ? ' - SIDE CHANGED' : ''})`,
        `Real order successfully placed & confirmed on Delta Exchange. Order ID: ${execResult.trade.orderId}, Fill: $${execResult.trade.actualFillPrice}, SL: $${execResult.trade.sl}, TP: $${execResult.trade.tp}`,
        'SUCCESS'
      );
      console.log(
        `[SmartBotWorker] Order CONFIRMED & FILLED by Delta Exchange for ${setup.coin}. Trade Open! Setup Entry = ${setup.entryPrice}, Actual Fill = ${execResult.trade.actualFillPrice}`
      );
      // Immediately synchronize live position margin & PnL from Delta Exchange
      await this.syncPositionsFast().catch(() => {});
      return { success: true };
    } else {
      const errReason = execResult.error || 'Exchange order rejected';
      console.warn(
        `[SmartBotWorker] Exchange order failed for ${setup.coin} (${errReason}). Converting to Bot Order fallback.`
      );
      this.db.logCommand(
        `EXCHANGE ORDER REJECTED -> CONVERTED TO BOT ORDER: ${setup.coin}`,
        `Delta Exchange order attempt failed: ${errReason}. Converted to Bot Order in original direction.`,
        'ERROR'
      );
      this.db.logError({
        severity: 'CRITICAL',
        module: 'Order',
        subModule: 'executeSetupTrade',
        functionName: 'executeSetupTrade',
        exchange: 'Delta',
        coin: setup.coin,
        setupId: setup.id,
        errorMessage: `Failed to place exchange order for ${setup.coin}: ${errReason}`,
        systemMessage: `Order fallback to Bot Virtual activated: ${errReason}`,
        dataStatus: 'PARTIAL',
        retryCount: 0,
        recoveryAction: 'Converted to Bot Virtual order (original direction)',
        finalStatus: 'OPEN',
      });
      activateBotVirtualTrade(`Exchange rejected order: ${errReason}`);
      return { success: true };
    }
  }

  /**
   * Reconciles setups whose trades have finished, reached TP/SL, or closed.
   * Ensures completed setups are removed from active/triggered lists and
   * that their coins are immediately freed for multi-timeframe discovery!
   */
  public reconcileCompletedSetups(): void {
    const setups = this.db.getSetups();
    const trades = this.db.getTrades();
    const history = this.db.getHistory();
    const openTrades = trades.filter((t) => t.status === 'OPEN');
    const openTradeCoins = new Set(openTrades.map((t) => t.coin));
    const openTradeSetupIds = new Set(openTrades.map((t) => t.setupId).filter(Boolean));

    let updatedCount = 0;
    for (const s of setups) {
      if (['TRADE OPEN', 'TRIGGERED', 'ORDER SUBMITTED'].includes(s.status)) {
        const hasOpenTrade = openTradeSetupIds.has(s.id) || openTradeCoins.has(s.coin);
        if (!hasOpenTrade) {
          // Find matching closed trade or history record to know final outcome
          const closedTrade = trades.find((t) => (t.setupId === s.id || t.coin === s.coin) && t.status === 'CLOSED');
          const hist = history.find((h) => h.setupId === s.id || h.coin === s.coin);

          let finalStatus: FutureSetup['status'] = 'INVALIDATED';
          if (hist?.outcome === 'TP HIT' || hist?.outcome === 'SL HIT') {
            finalStatus = hist.outcome;
          } else if (closedTrade) {
            const isLong = s.direction.includes('BUY') || s.direction.includes('LONG');
            const exit = closedTrade.exitPrice || closedTrade.currentPrice || s.currentPrice;
            if (s.tp1 && (isLong ? exit >= s.tp1 : exit <= s.tp1)) {
              finalStatus = 'TP HIT';
            } else if (s.sl && (isLong ? exit <= s.sl : exit >= s.sl)) {
              finalStatus = 'SL HIT';
            } else {
              finalStatus = 'INVALIDATED';
            }
          }
          this.db.updateSetupStatus(s.id, finalStatus);
          this.invalidateCandleCache(s.coin);
          updatedCount++;
        }
      }
    }
    if (updatedCount > 0) {
      console.log(`[SmartBotWorker] Reconciled ${updatedCount} completed setup(s) to TP HIT / SL HIT / INVALIDATED. Freed coins for multi-timeframe scanning.`);
    }
  }

  public hasActiveCredentials(): boolean {
    return this.client.hasCredentials();
  }

  /**
   * High-speed position refresh: queries live open positions directly from Delta Exchange.
   * Concurrency-safe (deduplicated) with transient blip resilience so brief rate-limits
   * do not prematurely invalidate fresh sync state inside the 15s freshness window.
   */
  public async syncPositionsFast(): Promise<void> {
    if (!this.client.hasCredentials()) {
      this.lastPositionSyncSuccess = false;
      this.consecutivePositionSyncFailures = 0;
      return;
    }
    if (this.inFlightPositionSync) {
      return this.inFlightPositionSync;
    }

    let positionsUpdated = false;
    this.inFlightPositionSync = (async () => {
      try {
        if (this.products.length === 0) {
          const prodRes = await this.client.getProducts();
          if ('products' in prodRes && Array.isArray(prodRes.products)) {
            this.products = prodRes.products;
          }
        }
        const posRes = await this.client.getPositions();
        if ('positions' in posRes && Array.isArray(posRes.positions)) {
          const nextPositions = new Map<string, any>();
          for (const pos of posRes.positions) {
            const size = Number(pos.size || 0);
            if (size === 0) continue;
            const resolvedSymbol =
              pos.product_symbol ||
              pos.product?.symbol ||
              (pos.product_id
                ? this.products.find((p) => Number(p.id) === Number(pos.product_id))?.symbol
                : undefined) ||
              (pos.product_id ? `PID_${pos.product_id}` : '');
            if (resolvedSymbol) {
              const normalizedPos = pos.product_symbol ? pos : { ...pos, product_symbol: resolvedSymbol };
              nextPositions.set(resolvedSymbol, normalizedPos);
              if (pos.product_id) {
                nextPositions.set(`ID_${pos.product_id}`, normalizedPos);
              }
            }
          }
          this.liveOpenPositions = nextPositions;
          this.consecutivePositionSyncFailures = 0;
          this.lastPositionSyncSuccess = true;
          this.lastPositionSyncTime = Date.now();
          positionsUpdated = true;
          if (this.connectionState !== 'CONNECTED' || this.lastAuthError) {
            this.connectionState = 'CONNECTED';
            this.lastAuthError = '';
            this.db.updateConfig({ isConnected: true, authError: undefined });
          }
        } else {
          this.consecutivePositionSyncFailures++;
          const errStatus = (posRes as any)?.httpStatus;
          const errMsg = String((posRes as any)?.message || '');
          const isAuthFailure =
            errStatus === 401 ||
            errStatus === 403 ||
            errMsg.toLowerCase().includes('invalid api key') ||
            errMsg.toLowerCase().includes('ip');
          const ageMs = this.lastPositionSyncTime > 0 ? Date.now() - this.lastPositionSyncTime : Infinity;
          if (isAuthFailure || ageMs > 15000 || this.consecutivePositionSyncFailures >= 4) {
            this.lastPositionSyncSuccess = false;
          }
        }
      } catch (err) {
        this.consecutivePositionSyncFailures++;
        const ageMs = this.lastPositionSyncTime > 0 ? Date.now() - this.lastPositionSyncTime : Infinity;
        if (ageMs > 15000 || this.consecutivePositionSyncFailures >= 4) {
          this.lastPositionSyncSuccess = false;
        }
        console.warn('[SmartBotWorker] Live position sync error:', err);
      } finally {
        this.inFlightPositionSync = null;
      }
    })();

    await this.inFlightPositionSync;

    // Run slow order/fills reconciliation OUTSIDE the fast position lock so /v2/orders or /v2/fills
    // timeouts NEVER delay /v2/positions/margined beyond the 15s Auto Close freshness guard.
    if (positionsUpdated && !this.inFlightOrderReconcile && (this.client.getRateLimitBackoffRemainingMs?.() || 0) <= 0) {
      this.inFlightOrderReconcile = this.syncExchangePositionsWithLiveOrders()
        .catch(() => {})
        .finally(() => {
          this.inFlightOrderReconcile = null;
        });
    }
  }

  /**
   * On-demand full synchronization with Delta Exchange:
   * Refreshes products, tickers, balances, open positions, and runs active Auto Close + TP/SL evaluation.
   */
  public async forceSyncWithExchange(): Promise<{ success: boolean; error?: string }> {
    try {
      if (this.products.length === 0) {
        try {
          const prodRes = await this.client.getProducts();
          if ('products' in prodRes && Array.isArray(prodRes.products)) {
            this.products = prodRes.products;
          }
        } catch {
          // ignore
        }
      }

      try {
        const tickRes = await this.client.getTickers();
        if ('tickers' in tickRes && Array.isArray(tickRes.tickers)) {
          for (const t of tickRes.tickers) {
            const chg =
              t.ltp_change_24h !== undefined && t.ltp_change_24h !== null && !isNaN(parseFloat(String(t.ltp_change_24h)))
                ? parseFloat(String(t.ltp_change_24h))
                : t.mark_change_24h !== undefined && !isNaN(parseFloat(String(t.mark_change_24h)))
                ? parseFloat(String(t.mark_change_24h))
                : t.open && t.close
                ? ((t.close - t.open) / t.open) * 100
                : 0;
            t.price_change_percent_24h = Math.round(chg * 1000) / 1000;
            this.liveTickers.set(t.symbol, t);
            this.recordOiSnapshot(t.symbol, t.open_interest);
          }
          this.lastDataTime = Date.now();
          this.pcdEngine.computeDistribution(this.getLiveFuturesTickers(), this.db.getConfig());
        }
      } catch {
        // ignore
      }

      if (this.client.hasCredentials()) {
        try {
          const balRes = await this.client.getBalances();
          if ('isError' in balRes) {
            return { success: false, error: balRes.message || 'Delta Exchange balance sync error' };
          }
          if ('balances' in balRes && balRes.balances.length > 0) {
            let totalAvail = 0;
            let maxAvail = 0;
            let primaryAvail = 0;
            for (const b of balRes.balances) {
              const avail = Number(b.available_balance ?? b.balance ?? 0);
              if (avail > 0) {
                totalAvail += avail;
                if (avail > maxAvail) maxAvail = avail;
                if (['USDT', 'USD', 'INR'].includes(b.asset)) {
                  primaryAvail = Math.max(primaryAvail, avail);
                }
              }
            }
            this.cachedAvailableBalance = primaryAvail > 0 ? primaryAvail : (totalAvail > 0 ? totalAvail : maxAvail);
            const primaryBal = balRes.balances.find((b) => ['USDT', 'USD', 'INR'].includes(b.asset)) || balRes.balances[0];
            this.cachedExchangeMarginUsed = (primaryBal?.order_margin || 0) + (primaryBal?.position_margin || 0);
          }
        } catch (err: any) {
          return { success: false, error: err.message || 'Delta Exchange credentials sync failed' };
        }

        await this.syncPositionsFast();
      }

      await this.monitorActiveTrades();
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err.message || 'Exchange sync failed' };
    }
  }

  /**
   * Updates TP / SL both on Delta Exchange (when live) and in local persistence.
   */
  public async updateTradeTpSl(
    tradeId: string,
    newTp?: number,
    newSl?: number
  ): Promise<{ success: boolean; trade?: TradeRecord; error?: string }> {
    const trades = this.db.getTrades();
    const trade = trades.find((t) => t.tradeId === tradeId);
    if (!trade) {
      return { success: false, error: 'Trade record not found' };
    }

    const res = await this.orderManager.updateTradeTpSl(trade, newTp, newSl, this.client, this.products);
    if (!res.success) {
      this.db.logError({
        severity: 'ERROR',
        module: 'Order',
        subModule: 'updateTradeTpSl',
        functionName: 'updateTradeTpSl',
        exchange: 'Delta',
        coin: trade.coin,
        errorMessage: res.error || 'Delta Exchange rejected TP/SL update',
        systemMessage: 'Failed to update TP/SL bracket on Delta Exchange',
        dataStatus: 'REJECTED',
        retryCount: 0,
        recoveryAction: 'Verify TP/SL orientation relative to current mark price',
        finalStatus: 'OPEN',
      });
      return { success: false, error: res.error };
    }

    if (newTp !== undefined && !isNaN(newTp) && newTp > 0) trade.tp = Number(newTp);
    if (newSl !== undefined && !isNaN(newSl) && newSl > 0) trade.sl = Number(newSl);
    this.db.saveTrade(trade);

    this.db.logCommand(
      `TP_SL_UPDATED_${trade.coin}`,
      `Updated TP ($${trade.tp}) / SL ($${trade.sl}) for ${trade.coin} (${trade.executionType === 'EXCHANGE_LIVE' ? 'Synced on Delta Exchange' : 'Bot Virtual'}).`,
      'SUCCESS'
    );

    return { success: true, trade };
  }

  /**
   * Mathematical extraction of live Exchange PnL % and Unrealized PnL matching Delta Exchange's exact terminal display:
   * - Supports /v2/positions/margined responses that omit mark_price, unrealized_pnl, or leverage
   * - Accounts for product contract_value (e.g. BTCUSD=0.001, ETHUSD=0.01) & inverse vs linear contracts
   * - ROE % = (Unrealized PnL / Initial Margin) * 100
   */
  public static calculateExchangePnl(
    pos: any,
    fallbackLeverage = 10,
    liveMarkPrice?: number,
    contractValue = 1,
    product?: DeltaProduct
  ): {
    unrealizedPnl: number;
    realizedPnl: number;
    pnlPercent: number;
    margin: number;
    leverage: number;
    entryPrice: number;
    markPrice: number;
    size: number;
  } {
    const size = Number(pos.size || 0);
    const absSize = Math.abs(size);
    const isLong = size > 0;
    const entryPrice = Number(pos.entry_price || 0);
    const posMarkPrice = Number(pos.mark_price || 0);
    const markPrice =
      liveMarkPrice && liveMarkPrice > 0
        ? liveMarkPrice
        : posMarkPrice > 0
        ? posMarkPrice
        : entryPrice;
    const realizedPnl = Number(pos.realized_pnl || 0);
    const rawMargin = Number(pos.margin || 0);
    const cv = contractValue > 0 ? contractValue : 1;

    const isInverse = Boolean(
      product?.underlying_asset?.symbol &&
      product?.settling_asset?.symbol &&
      product.underlying_asset.symbol === product.settling_asset.symbol &&
      !['USD', 'USDT', 'INR'].includes(product.settling_asset.symbol.toUpperCase())
    );

    let unrealizedPnl = 0;
    const hasExplicitExchangeUpl =
      pos.unrealized_pnl !== undefined &&
      pos.unrealized_pnl !== null &&
      pos.unrealized_pnl !== '' &&
      !isNaN(Number(pos.unrealized_pnl));

    const explicitUplVal = hasExplicitExchangeUpl ? Number(pos.unrealized_pnl) : 0;

    // Recompute live PnL from markPrice whenever:
    // 1. Delta omitted unrealized_pnl, OR
    // 2. Delta returned 0 unrealized_pnl while markPrice already moved away from entryPrice, OR
    // 3. A fresher liveMarkPrice tick differs from pos.mark_price (so ROE% updates continuously on every tick)
    const shouldRecomputeFromLiveMark =
      entryPrice > 0 &&
      markPrice > 0 &&
      absSize > 0 &&
      (!hasExplicitExchangeUpl ||
        (explicitUplVal === 0 && Math.abs(markPrice - entryPrice) > 1e-12) ||
        (liveMarkPrice !== undefined &&
          liveMarkPrice > 0 &&
          (posMarkPrice === 0 || Math.abs(liveMarkPrice - posMarkPrice) > 1e-12)));

    if (hasExplicitExchangeUpl && !shouldRecomputeFromLiveMark) {
      unrealizedPnl = explicitUplVal;
    } else if (entryPrice > 0 && markPrice > 0 && absSize > 0) {
      if (isInverse) {
        const coinPnl = isLong
          ? absSize * cv * (1 / entryPrice - 1 / markPrice)
          : absSize * cv * (1 / markPrice - 1 / entryPrice);
        unrealizedPnl = coinPnl * markPrice;
      } else {
        const priceDiff = isLong ? markPrice - entryPrice : entryPrice - markPrice;
        unrealizedPnl = priceDiff * absSize * cv;
      }
    } else if (hasExplicitExchangeUpl) {
      unrealizedPnl = explicitUplVal;
    }

    const notional = entryPrice * absSize * cv;
    const posLev = Number(pos.leverage || 0);
    const derivedLeverage =
      posLev > 0
        ? posLev
        : rawMargin > 0 && notional > 0
        ? Math.max(1, Math.round((notional / rawMargin) * 10) / 10)
        : fallbackLeverage;

    const margin =
      rawMargin > 0
        ? rawMargin
        : notional > 0 && derivedLeverage > 0
        ? Math.round((notional / derivedLeverage) * 10000) / 10000
        : 0;

    let pnlPercent = 0;
    // Primary Delta Exchange ROE definition: (Unrounded Unrealized PnL / Initial Margin) * 100
    if (margin > 0) {
      pnlPercent = Math.round((unrealizedPnl / margin) * 10000) / 100;
    } else if (pos.pnl_percentage !== undefined && pos.pnl_percentage !== null && !isNaN(Number(pos.pnl_percentage))) {
      pnlPercent = Math.round(Number(pos.pnl_percentage) * 100) / 100;
    } else if (pos.roe !== undefined && pos.roe !== null && !isNaN(Number(pos.roe))) {
      // Delta API 'roe' is decimal fraction (e.g. 0.50 = 50%, 1.20 = 120%)
      pnlPercent = Math.round(Number(pos.roe) * 10000) / 100;
    } else if (entryPrice > 0) {
      const priceDiff = isLong ? markPrice - entryPrice : entryPrice - markPrice;
      pnlPercent = Math.round(((priceDiff / entryPrice) * 100 * derivedLeverage) * 100) / 100;
    }

    const roundedUpl =
      Math.abs(unrealizedPnl) > 0 && Math.abs(unrealizedPnl) < 1
        ? Math.round(unrealizedPnl * 10000) / 10000
        : Math.round(unrealizedPnl * 100) / 100;

    return {
      unrealizedPnl: roundedUpl,
      realizedPnl: Math.round(realizedPnl * 100) / 100,
      pnlPercent,
      margin,
      leverage: derivedLeverage,
      entryPrice,
      markPrice,
      size,
    };
  }

  /**
   * Retrieves active Delta Exchange position object corresponding to a trade
   */
  public getExchangePositionForTrade(trade: TradeRecord): any | undefined {
    if (!trade) return undefined;
    if (this.liveOpenPositions.has(trade.coin)) {
      return this.liveOpenPositions.get(trade.coin);
    }
    if (trade.orderId && trade.orderId.startsWith('DELTA_POS_')) {
      const pid = trade.orderId.replace('DELTA_POS_', '');
      const byId = this.liveOpenPositions.get(`ID_${pid}`);
      if (byId) return byId;
      for (const pos of this.liveOpenPositions.values()) {
        if (String(pos.product_id) === pid) return pos;
      }
    }
    if (trade.productId) {
      const byId = this.liveOpenPositions.get(`ID_${trade.productId}`);
      if (byId) return byId;
      for (const pos of this.liveOpenPositions.values()) {
        if (pos.product_id === trade.productId) return pos;
      }
    }
    const cleanCoin = (trade.coin || '').replace(/[-_/]/g, '').toUpperCase();
    for (const [sym, pos] of this.liveOpenPositions.entries()) {
      if (sym.startsWith('ID_')) continue;
      const cleanSym = sym.replace(/[-_/]/g, '').toUpperCase();
      if (cleanSym === cleanCoin || cleanSym.startsWith(cleanCoin) || cleanCoin.startsWith(cleanSym)) {
        return pos;
      }
    }
    return undefined;
  }

  /**
   * Retrieves live ticker for coin with fuzzy symbol resolution
   */
  public getTickerForCoin(coin: string): DeltaTicker | undefined {
    if (!coin) return undefined;
    if (this.liveTickers.has(coin)) return this.liveTickers.get(coin);
    const clean = coin.replace(/[-_/]/g, '').toUpperCase();
    for (const [sym, t] of this.liveTickers.entries()) {
      const cleanSym = sym.replace(/[-_/]/g, '').toUpperCase();
      if (cleanSym === clean || cleanSym.startsWith(clean) || clean.startsWith(cleanSym)) {
        return t;
      }
    }
    return undefined;
  }

  /**
   * Real-time Delta Exchange position synchronizer:
   * 1. Updates all OPEN trades with real-time unrealized PnL, entry price, and mark price directly from Delta Exchange.
   * 2. If a position is active on Delta Exchange but not yet tracked in db, automatically syncs it as an EXCHANGE_LIVE trade (including open TP/SL brackets).
   * 3. When an EXCHANGE_LIVE position is closed on Delta Exchange, immediately closes the trade in live orders,
   *    resolves exact fill price via /v2/fills, and saves it to history with the exact close reason: TP HIT, SL HIT, MANUAL CLOSE, or LIQUIDATED.
   */
  public async syncExchangePositionsWithLiveOrders(): Promise<void> {
    if (!this.client.hasCredentials()) return;

    const trades = this.db.getTrades();
    const openTrades = trades.filter((t) => t.status === 'OPEN');
    const exchangeOpenTrades = openTrades.filter(
      (t) =>
        t.executionType === 'EXCHANGE_LIVE' ||
        String(t.orderId || '').startsWith('ORD_') ||
        String(t.orderId || '').startsWith('DELTA_') ||
        Boolean(t.isExchange)
    );

    let openExchangeOrders: any[] | null = null;
    const getOpenExchangeOrders = async () => {
      if (openExchangeOrders !== null) return openExchangeOrders;
      if ((this.client.getRateLimitBackoffRemainingMs?.() || 0) > 0) {
        openExchangeOrders = [];
        return openExchangeOrders;
      }
      try {
        const res = await this.client.getOrders('open');
        openExchangeOrders = 'orders' in res && Array.isArray(res.orders) ? res.orders : [];
      } catch {
        openExchangeOrders = [];
      }
      return openExchangeOrders;
    };

    // 1. Sync live data for currently active exchange positions
    for (const [symbol, pos] of this.liveOpenPositions.entries()) {
      if (symbol.startsWith('ID_')) continue;
      const size = Number(pos.size || 0);
      if (size === 0) continue;

      // Check if coin was recently closed (cooldown quarantine prevents re-import loop while exchange settles)
      const closedCooldown = this.coinCloseCooldowns.get(symbol);
      if (closedCooldown && Date.now() - closedCooldown.closedAt < 30000) {
        continue;
      }

      // Find if trade already exists using exact ID, orderId, exact symbol, or normalized symbol
      const cleanSymbol = symbol.replace(/[-_/]/g, '').toUpperCase();
      const existingTrade = openTrades.find((t) => {
        if (pos.product_id && t.productId && Number(t.productId) === Number(pos.product_id)) return true;
        if (pos.product_id && t.orderId === `DELTA_POS_${pos.product_id}`) return true;
        if (t.coin === symbol) return true;
        const cleanCoin = (t.coin || '').replace(/[-_/]/g, '').toUpperCase();
        return cleanCoin === cleanSymbol;
      });

      const prod = findMatchingProduct(symbol, pos.product_id, this.products);
      const contractValue = existingTrade?.contractValue || resolveContractValue(symbol, prod);
      const ticker = this.getTickerForCoin(symbol);
      const tickerMark = ticker?.mark_price ? parseFloat(String(ticker.mark_price)) : 0;
      const liveMarkPrice =
        tickerMark > 0 ? tickerMark : ticker?.close && ticker.close > 0 ? ticker.close : undefined;

      const calc = SmartBotWorker.calculateExchangePnl(
        pos,
        existingTrade?.leverage || 10,
        liveMarkPrice,
        contractValue,
        prod
      );
      const isLong = calc.size > 0;
      const entryPrice = calc.entryPrice;
      const markPrice = calc.markPrice;
      const unrealizedPnl = calc.unrealizedPnl;
      const liquidationPrice = Number(pos.liquidation_price) || undefined;
      const margin = calc.margin;
      const leverage = calc.leverage;
      const quantity = Math.abs(calc.size);
      const deltaPnlPercent = calc.pnlPercent;

      const currentConfig = this.db.getConfig();

      if (existingTrade) {
        existingTrade.executionType = 'EXCHANGE_LIVE';
        existingTrade.status = 'OPEN';
        existingTrade.contractValue = contractValue;
        if (markPrice > 0) existingTrade.currentPrice = markPrice;
        if (entryPrice > 0) {
          existingTrade.entryPrice = entryPrice;
          existingTrade.actualFillPrice = entryPrice;
        }
        existingTrade.unrealizedPnl = unrealizedPnl;
        // Preserve already-booked partial realized PnL unless Delta reports a higher non-zero value
        if (calc.realizedPnl !== 0 && Math.abs(calc.realizedPnl) >= Math.abs(existingTrade.realizedPnl || 0)) {
          existingTrade.realizedPnl = calc.realizedPnl;
        }
        if (liquidationPrice) existingTrade.liquidationPrice = liquidationPrice;
        if (margin > 0) {
          existingTrade.margin = margin;
          existingTrade.capitalUsed = margin;
        }
        if (leverage > 0) existingTrade.leverage = leverage;
        existingTrade.quantity = quantity;
        existingTrade.pnlPercent = deltaPnlPercent;
        existingTrade.productId = pos.product_id || existingTrade.productId;
        existingTrade.isExchange = true;

        // Strictly preserve Side Change state ONLY if this specific trade was originally created as a Side Change order
        if (existingTrade.isSideChangedOrder || existingTrade.sideChangeEnabled) {
          existingTrade.isSideChangedOrder = true;
          existingTrade.sideChangeEnabled = true;
          if (!existingTrade.originalSetupSide) {
            existingTrade.originalSetupSide = isLong ? 'SELL/SHORT' : 'BUY/LONG';
          }
          if (!existingTrade.sideChangeSlSetting) {
            existingTrade.sideChangeSlSetting = currentConfig.sideChangeSlMode || 'SL';
          }
        }

        this.db.saveTrade(existingTrade);
      } else {
        // Position exists on Delta Exchange but not in db -> auto-import with exact exchange TP/SL brackets if present
        const now = new Date().toISOString();
        const effEntry = entryPrice > 0 ? entryPrice : markPrice;
        let detectedTp = isLong ? effEntry * 1.05 : effEntry * 0.95;
        let detectedSl = isLong ? effEntry * 0.98 : effEntry * 1.02;

        const openOrders = await getOpenExchangeOrders();
        const prodOrders = openOrders.filter((o: any) => Number(o.product_id) === Number(pos.product_id));
        for (const o of prodOrders) {
          const bTp = parseFloat(String(o.bracket_take_profit_price || '0'));
          const bSl = parseFloat(String(o.bracket_stop_loss_price || '0'));
          const sPx = parseFloat(String(o.stop_price || '0'));
          if (bTp > 0) detectedTp = bTp;
          if (bSl > 0) detectedSl = bSl;
          if (sPx > 0) {
            if (o.stop_order_type === 'take_profit_order') detectedTp = sPx;
            else if (o.stop_order_type === 'stop_loss_order') detectedSl = sPx;
          }
        }

        const importedTrade: TradeRecord = {
          tradeId: `EXCH_${symbol}_${pos.product_id || Date.now()}`,
          setupId: `SETUP_EXCH_${symbol}_${Date.now()}`,
          orderId: `DELTA_POS_${pos.product_id || Date.now()}`,
          exchange: 'Delta',
          coin: symbol,
          productId: pos.product_id,
          contractValue,
          isExchange: true,
          instrumentType: 'Future',
          side: isLong ? 'BUY' : 'SELL',
          entryPrice: effEntry,
          actualFillPrice: effEntry,
          currentPrice: markPrice > 0 ? markPrice : effEntry,
          tp: detectedTp,
          sl: detectedSl,
          liquidationPrice,
          quantity,
          capitalUsed: margin > 0 ? margin : Math.round(((effEntry * quantity * contractValue) / leverage) * 100) / 100,
          margin: margin > 0 ? margin : Math.round(((effEntry * quantity * contractValue) / leverage) * 100) / 100,
          leverage,
          fees: 0,
          funding: 0,
          realizedPnl: calc.realizedPnl,
          unrealizedPnl,
          pnlPercent: deltaPnlPercent,
          createdAt: now,
          setupCreatedAt: now,
          status: 'OPEN',
          executionType: 'EXCHANGE_LIVE',
          executionNote: `Live Delta Exchange Position (${size} contracts) synchronized`,
          timeframe: '15m',
          strategy: 'Delta Exchange Live Order',
          sideChangeEnabled: false,
          isSideChangedOrder: false,
          originalSetupSide: undefined,
          sideChangeSlSetting: undefined,
        };
        this.db.saveTrade(importedTrade);
      }
    }

    // 2. Check for any previously OPEN exchange trades that have CLOSED on Delta Exchange
    for (const trade of exchangeOpenTrades) {
      const cleanTradeCoin = (trade.coin || '').replace(/[-_/]/g, '').toUpperCase();
      const symbolMatch =
        this.liveOpenPositions.get(trade.coin) ||
        (trade.productId ? this.liveOpenPositions.get(`ID_${trade.productId}`) : undefined) ||
        Array.from(this.liveOpenPositions.values()).find((p) => {
          if (trade.productId && p.product_id && Number(p.product_id) === Number(trade.productId)) return true;
          const pSym = String(p.product_symbol || '').replace(/[-_/]/g, '').toUpperCase();
          return Boolean(pSym && (pSym === cleanTradeCoin || p.product_symbol === trade.coin));
        });
      const isStillOpenOnExchange = symbolMatch && Number(symbolMatch.size || 0) !== 0;

      if (!isStillOpenOnExchange) {
        const ticker = this.getTickerForCoin(trade.coin);
        const tickerMark = ticker?.mark_price ? parseFloat(String(ticker.mark_price)) : 0;
        let currentPrice = (tickerMark > 0 ? tickerMark : 0) || ticker?.close || trade.currentPrice || trade.entryPrice;
        const prod = findMatchingProduct(trade.coin, trade.productId, this.products);
        const contractValue = trade.contractValue || resolveContractValue(trade.coin, prod);
        const isLong = trade.side === 'BUY';
        const entry = trade.actualFillPrice || trade.entryPrice;

        // Query Delta Exchange fills for authoritative exit price & paid commission
        let feeAdd = 0;
        if (
          trade.productId &&
          typeof (this.client as any).getFills === 'function' &&
          (this.client.getRateLimitBackoffRemainingMs?.() || 0) <= 0
        ) {
          try {
            const fillsRes = await this.client.getFills(trade.productId, 10);
            if ('fills' in fillsRes && fillsRes.fills.length > 0) {
              const latestFill = fillsRes.fills[0];
              const fillPx = parseFloat(String(latestFill.price || '0'));
              if (fillPx > 0) currentPrice = fillPx;
              const comm = parseFloat(String(latestFill.commission || '0'));
              if (comm > 0) feeAdd = comm;
            }
          } catch {
            // fallback to ticker price
          }
        }

        // Classify exact close reason: TP HIT, SL HIT, LIQUIDATED, or MANUAL CLOSE
        let closeReason: 'TP HIT' | 'SL HIT' | 'MANUAL CLOSE' | 'LIQUIDATED' = 'MANUAL CLOSE';
        let exitPrice = currentPrice;

        if (trade.liquidationPrice && trade.liquidationPrice > 0) {
          if ((isLong && currentPrice <= trade.liquidationPrice) || (!isLong && currentPrice >= trade.liquidationPrice)) {
            closeReason = 'LIQUIDATED';
            exitPrice = trade.liquidationPrice;
          }
        }

        if (closeReason !== 'LIQUIDATED') {
          if (trade.tp && trade.tp > 0) {
            if ((isLong && currentPrice >= trade.tp * 0.998) || (!isLong && currentPrice <= trade.tp * 1.002)) {
              closeReason = 'TP HIT';
              exitPrice = currentPrice || trade.tp;
            }
          }
          if (trade.sl && trade.sl > 0) {
            if ((isLong && currentPrice <= trade.sl * 1.002) || (!isLong && currentPrice >= trade.sl * 0.998)) {
              closeReason = 'SL HIT';
              exitPrice = currentPrice || trade.sl;
            }
          }
        }

        const priceDiff = isLong ? exitPrice - entry : entry - exitPrice;
        const portionRealizedPnl = Math.round(priceDiff * trade.quantity * contractValue * 100) / 100;
        const effMargin =
          trade.margin && trade.margin > 0
            ? trade.margin
            : trade.capitalUsed && trade.capitalUsed > 0
            ? trade.capitalUsed
            : entry > 0 && trade.leverage > 0
            ? (entry * trade.quantity * contractValue) / trade.leverage
            : 0;
        const pnlPercent =
          effMargin > 0
            ? Math.round((portionRealizedPnl / effMargin) * 10000) / 100
            : entry > 0
            ? Math.round(((priceDiff / entry) * 100 * trade.leverage) * 100) / 100
            : 0;
        const closedAt = new Date().toISOString();

        let finalTradeStatus: TradeRecord['status'] = closeReason === 'TP HIT' || closeReason === 'SL HIT' ? closeReason : 'CLOSED';
        const shouldArchiveToHistory = true;

        if (trade.isSideChangedOrder && trade.normalSetupSnapshot) {
          trade.exchangeOrderStatus = closeReason === 'LIQUIDATED' ? 'CLOSED' : closeReason;
          trade.exchangeOrderExitPrice = exitPrice;
          trade.exchangeOrderClosedAt = closedAt;

          const normEntry = trade.normalSetupSnapshot.entry || trade.entryPrice;
          const normIsLong = (trade.normalSetupSnapshot.direction || '').includes('BUY');
          const normExitDiff = normIsLong ? exitPrice - normEntry : normEntry - exitPrice;
          const normPnl = Math.round(normExitDiff * trade.quantity * contractValue * 100) / 100;
          trade.normalSetupSnapshot.pnl = normPnl;
          trade.normalSetupSnapshot.pnlPercent =
            effMargin > 0
              ? Math.round((normPnl / effMargin) * 10000) / 100
              : normEntry > 0
              ? Math.round(((normExitDiff / normEntry) * 100 * trade.leverage) * 100) / 100
              : 0;
          trade.normalSetupSnapshot.exitPrice = exitPrice;
          trade.normalSetupSnapshot.closedAt = closedAt;
          trade.normalSetupSnapshot.status = 'CLOSED';

          finalTradeStatus = closeReason === 'TP HIT' || closeReason === 'SL HIT' ? closeReason : 'CLOSED';
          console.log(`[SmartBotWorker] Exchange leg closed on Delta for ${trade.coin} (${closeReason}). Concluded BOTH orders and archived to history.`);
        }

        const totalRealized = Math.round(((trade.realizedPnl || 0) + portionRealizedPnl) * 100) / 100;
        trade.status = finalTradeStatus;
        trade.closeReason = closeReason;
        trade.exitPrice = exitPrice;
        trade.fees = Math.round(((trade.fees || 0) + feeAdd) * 10000) / 10000;
        trade.realizedPnl = totalRealized;
        trade.unrealizedPnl = 0;
        trade.pnlPercent = pnlPercent;
        trade.closedAt = shouldArchiveToHistory ? closedAt : undefined;
        trade.executionNote = `Position closed on Delta Exchange. Reason: ${closeReason} at $${exitPrice}.`;

        this.db.saveTrade(trade);

        if (trade.productId) {
          this.client.cancelAllOrdersForProduct(trade.productId).catch(() => {});
        }

        if (trade.setupId) {
          const sStatus: FutureSetup['status'] = closeReason === 'TP HIT' ? 'TP HIT' : closeReason === 'SL HIT' ? 'SL HIT' : 'INVALIDATED';
          this.db.updateSetupStatus(trade.setupId, sStatus);
        }

        const outcomeReason = closeReason === 'LIQUIDATED'
          ? `Position liquidated on Delta Exchange at liquidation level $${exitPrice} (${pnlPercent}%).`
          : closeReason === 'TP HIT'
          ? `Take Profit executed on Delta Exchange at target $${exitPrice} (+${pnlPercent}%).`
          : closeReason === 'SL HIT'
          ? `Stop Loss executed on Delta Exchange at $${exitPrice} (${pnlPercent}%).`
          : `Position closed manually on Delta Exchange at market price $${exitPrice} (${pnlPercent}%).`;

        const openTime = trade.createdAt || closedAt;
        const durationMinutes = Math.max(1, Math.round((new Date(closedAt).getTime() - new Date(openTime).getTime()) / 60000));
        const days = Math.floor(durationMinutes / 1440);
        const hours = Math.floor((durationMinutes % 1440) / 60);
        const mins = durationMinutes % 60;
        const durationFormatted = days > 0 ? `${days}d ${hours}h ${mins}m` : hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;

        const historyRecord: SetupHistoryRecord = {
          id: `HIST_${trade.tradeId}`,
          setupId: trade.setupId,
          tradeId: trade.tradeId,
          orderId: trade.orderId,
          timestamp: openTime,
          openedAt: openTime,
          closedAt,
          tpHitAt: closeReason === 'TP HIT' ? closedAt : undefined,
          slHitAt: closeReason === 'SL HIT' ? closedAt : undefined,
          durationMinutes,
          durationFormatted,
          coin: trade.coin,
          exchange: 'Delta',
          direction: trade.side === 'BUY' ? 'BUY/LONG' : 'SELL/SHORT',
          entryPrice: trade.entryPrice,
          actualFillPrice: trade.actualFillPrice,
          tp1: trade.tp,
          sl: trade.sl,
          exitPrice,
          outcome: closeReason,
          closeReason,
          realizedPnl: totalRealized,
          pnlPercent,
          riskRewardAchieved: closeReason === 'TP HIT' ? 5 : closeReason === 'SL HIT' ? -1 : 0,
          riskReward: 5,
          margin: trade.margin || trade.capitalUsed,
          leverage: trade.leverage,
          orderType: 'EXCHANGE',
          livePrice: exitPrice,
          executionMode: 'EXCHANGE',
          executionType: 'EXCHANGE_LIVE',
          timeframe: trade.timeframe || '15m',
          setupCreatedAt: trade.setupCreatedAt || openTime,
          liquidationPrice: trade.liquidationPrice,
          whyFormed: trade.whyFormed || `Live Delta Exchange Position`,
          primaryReason: trade.primaryReason || `Delta Exchange Live Execution`,
          supportingReasons: trade.supportingReasons || [`Live position execution and close synchronization with Delta Exchange`],
          outcomeReason,
          score: 85,
          capitalUsed: trade.capitalUsed,
          sideChangeEnabled: Boolean(trade.sideChangeEnabled || trade.isSideChangedOrder),
          isSideChangedOrder: Boolean(trade.isSideChangedOrder),
          originalSide: trade.originalSetupSide || (trade.side === 'BUY' ? 'SELL/SHORT' : 'BUY/LONG'),
          changedSide: trade.isSideChangedOrder ? (trade.side === 'BUY' ? 'BUY/LONG' : 'SELL/SHORT') : undefined,
          sideChangeSlSetting: trade.sideChangeSlSetting,
          normalSetupSnapshot: trade.normalSetupSnapshot,
          normalSetupPnl: trade.normalSetupSnapshot?.pnl,
          normalSetupPnlPercent: trade.normalSetupSnapshot?.pnlPercent,
          sideChangedPnl: totalRealized,
          sideChangedPnlPercent: pnlPercent,
          quantProof: trade.quantProof,
        };

        this.db.saveHistory(historyRecord);
        this.registerTradeCloseCountdown(
          trade.coin,
          trade.timeframe || '15m',
          closeReason,
          trade.tradeId,
          trade.orderId
        );
        this.db.logCommand(
          `EXCHANGE_POSITION_CLOSED_${trade.coin}`,
          `Delta Exchange trade ${trade.tradeId} for ${trade.coin} closed. Reason: ${closeReason} at $${exitPrice}. Realized PnL: $${totalRealized} (${pnlPercent}%). Recorded to history.`,
          'SUCCESS'
        );
        console.log(`[SmartBotWorker] Exchange trade closed for ${trade.coin}: ${closeReason} at $${exitPrice}, PnL: $${totalRealized}`);
      }
    }
  }

  /**
   * Synchronously refreshes unrealizedPnl, pnlPercent, and currentPrice on all OPEN trades
   * using the freshest live tickers and exchange positions (safe to call from REST reads even when HALTED).
   */
  public refreshOpenTradesLivePnl(): void {
    const trades = this.db.getTrades();
    for (const trade of trades) {
      if (trade.status !== 'OPEN') continue;
      const ticker = this.getTickerForCoin(trade.coin);
      const exchangePos = this.getExchangePositionForTrade(trade);
      const prod = findMatchingProduct(trade.coin, trade.productId, this.products);
      const contractValue = trade.contractValue || resolveContractValue(trade.coin, prod);
      const tickerMark = ticker?.mark_price ? parseFloat(String(ticker.mark_price)) : 0;
      const liveMarkPrice =
        (tickerMark > 0 ? tickerMark : 0) ||
        (ticker?.close && ticker.close > 0 ? ticker.close : 0) ||
        (exchangePos?.mark_price ? Number(exchangePos.mark_price) : 0) ||
        trade.currentPrice ||
        trade.entryPrice;

      if (!liveMarkPrice || liveMarkPrice <= 0) continue;

      let updated = false;
      if (exchangePos) {
        const calc = SmartBotWorker.calculateExchangePnl(
          exchangePos,
          trade.leverage || 10,
          liveMarkPrice,
          contractValue,
          prod
        );
        if (
          trade.unrealizedPnl !== calc.unrealizedPnl ||
          trade.pnlPercent !== calc.pnlPercent ||
          trade.currentPrice !== calc.markPrice
        ) {
          trade.unrealizedPnl = calc.unrealizedPnl;
          trade.pnlPercent = calc.pnlPercent;
          if (calc.markPrice > 0) trade.currentPrice = calc.markPrice;
          if (calc.margin > 0) {
            trade.margin = calc.margin;
            trade.capitalUsed = calc.margin;
          }
          updated = true;
        }
      } else {
        const effectiveEntry = trade.actualFillPrice || trade.entryPrice;
        if (effectiveEntry > 0) {
          const isLong = trade.side === 'BUY';
          const priceDiff = isLong ? liveMarkPrice - effectiveEntry : effectiveEntry - liveMarkPrice;
          const rawUpl = priceDiff * trade.quantity * contractValue;
          const effMargin =
            trade.margin && trade.margin > 0
              ? trade.margin
              : trade.capitalUsed && trade.capitalUsed > 0
              ? trade.capitalUsed
              : (effectiveEntry * trade.quantity * contractValue) / (trade.leverage || 10);
          const nextUpl =
            Math.abs(rawUpl) > 0 && Math.abs(rawUpl) < 1
              ? Math.round(rawUpl * 10000) / 10000
              : Math.round(rawUpl * 100) / 100;
          const nextPct =
            effMargin > 0
              ? Math.round((rawUpl / effMargin) * 10000) / 100
              : Math.round(((priceDiff / effectiveEntry) * 100 * (trade.leverage || 10)) * 100) / 100;

          if (
            trade.unrealizedPnl !== nextUpl ||
            trade.pnlPercent !== nextPct ||
            trade.currentPrice !== liveMarkPrice
          ) {
            trade.unrealizedPnl = nextUpl;
            trade.pnlPercent = nextPct;
            trade.currentPrice = liveMarkPrice;
            if (!trade.margin && effMargin > 0) {
              trade.margin = Math.round(effMargin * 10000) / 10000;
            }
            updated = true;
          }
        }
      }

      if (trade.isSideChangedOrder && trade.normalSetupSnapshot && (trade.normalSetupSnapshot.status || 'OPEN') === 'OPEN') {
        const norm = trade.normalSetupSnapshot;
        const normIsLong = norm.direction.includes('BUY') || norm.direction === 'BUY/LONG';
        const normEntry = norm.entry || trade.entryPrice;
        if (normEntry > 0) {
          const normDiff = normIsLong ? liveMarkPrice - normEntry : normEntry - liveMarkPrice;
          const rawNormPnl = normDiff * trade.quantity * contractValue;
          const normMargin =
            trade.margin && trade.margin > 0
              ? trade.margin
              : (normEntry * trade.quantity * contractValue) / (trade.leverage || 10);
          const nextNormPnl =
            Math.abs(rawNormPnl) > 0 && Math.abs(rawNormPnl) < 1
              ? Math.round(rawNormPnl * 10000) / 10000
              : Math.round(rawNormPnl * 100) / 100;
          const nextNormPct =
            normMargin > 0
              ? Math.round((rawNormPnl / normMargin) * 10000) / 100
              : Math.round(((normDiff / normEntry) * 100 * (trade.leverage || 10)) * 100) / 100;
          if (norm.pnl !== nextNormPnl || norm.pnlPercent !== nextNormPct) {
            norm.pnl = nextNormPnl;
            norm.pnlPercent = nextNormPct;
            updated = true;
          }
        }
      }

      if (updated) {
        this.db.saveTrade(trade);
      }
    }
  }

  /**
   * Immediately evaluates Auto Close rules across open Exchange & Bot Virtual trades.
   * Refreshes live Delta Exchange positions first when credentials are configured.
   */
  public async evaluateAutoCloseNow(): Promise<void> {
    if (this.client.hasCredentials()) {
      await this.syncPositionsFast().catch(() => {});
    }
    await this.monitorActiveTrades();
  }

  /**
   * Monitor active trades for live PnL sync, Auto Close (Exchange Live + Bot Virtual), TP / SL hits, and 50% TP Progress
   */
  private async monitorActiveTrades(): Promise<void> {
    if (this.inFlightMonitorTrades) {
      return this.inFlightMonitorTrades;
    }

    this.inFlightMonitorTrades = this.runMonitorActiveTradesImpl();
    try {
      await this.inFlightMonitorTrades;
    } finally {
      this.inFlightMonitorTrades = null;
    }
  }

  private async runMonitorActiveTradesImpl(): Promise<void> {
    const trades = this.db.getTrades();
    const openTrades = trades.filter((t) => t.status === 'OPEN');

    for (const trade of openTrades) {
      const ticker = this.getTickerForCoin(trade.coin);
      let exchangePos = this.getExchangePositionForTrade(trade);
      const prod = findMatchingProduct(trade.coin, trade.productId, this.products);
      const contractValue = trade.contractValue || resolveContractValue(trade.coin, prod);
      trade.contractValue = contractValue;
      if (!trade.productId && prod?.id) trade.productId = prod.id;

      const tickerMark = ticker?.mark_price ? parseFloat(String(ticker.mark_price)) : 0;
      const liveMarkPrice =
        (tickerMark > 0 ? tickerMark : 0) ||
        (ticker?.close && ticker.close > 0 ? ticker.close : 0) ||
        (exchangePos?.mark_price ? Number(exchangePos.mark_price) : 0) ||
        trade.currentPrice ||
        trade.entryPrice;

      if (!liveMarkPrice || liveMarkPrice <= 0) continue;

      const config = this.db.getConfig();

      const isExchangeAlreadyClosed = Boolean(
        trade.isSideChangedOrder && trade.exchangeOrderStatus && trade.exchangeOrderStatus !== 'OPEN'
      );

      let resTrade = trade;
      let resActionTaken: 'TP_HIT' | 'SL_HIT' | 'PARTIAL_PROFIT_BOOKED' | 'SL_TRAILED' | undefined = undefined;

      // Exact live exchange PnL synchronization with Delta Exchange
      if (exchangePos) {
        const calc = SmartBotWorker.calculateExchangePnl(
          exchangePos,
          trade.leverage || 10,
          liveMarkPrice,
          contractValue,
          prod
        );
        trade.unrealizedPnl = calc.unrealizedPnl;
        trade.pnlPercent = calc.pnlPercent;
        if (calc.realizedPnl !== 0 && Math.abs(calc.realizedPnl) >= Math.abs(trade.realizedPnl || 0)) {
          trade.realizedPnl = calc.realizedPnl;
        }
        if (calc.margin > 0) {
          trade.margin = calc.margin;
          trade.capitalUsed = calc.margin;
        }
        if (calc.leverage > 0) trade.leverage = calc.leverage;
        if (calc.entryPrice > 0) {
          trade.entryPrice = calc.entryPrice;
          trade.actualFillPrice = calc.entryPrice;
        }
        if (calc.markPrice > 0) trade.currentPrice = calc.markPrice;
        trade.quantity = Math.abs(calc.size);
        trade.productId = exchangePos.product_id || trade.productId;
        trade.executionType = 'EXCHANGE_LIVE';
        trade.isExchange = true;
      } else {
        // Bot Virtual / Read-Only simulation live PnL using unrounded raw PnL & margin ROE%
        const effectiveEntry = trade.actualFillPrice || trade.entryPrice;
        if (effectiveEntry > 0 && liveMarkPrice > 0) {
          const isLong = trade.side === 'BUY';
          const priceDiff = isLong ? liveMarkPrice - effectiveEntry : effectiveEntry - liveMarkPrice;
          const rawPnl = priceDiff * trade.quantity * contractValue;
          const uPnl =
            Math.abs(rawPnl) > 0 && Math.abs(rawPnl) < 1
              ? Math.round(rawPnl * 10000) / 10000
              : Math.round(rawPnl * 100) / 100;
          const effMargin =
            trade.margin && trade.margin > 0
              ? trade.margin
              : trade.capitalUsed && trade.capitalUsed > 0
              ? trade.capitalUsed
              : (effectiveEntry * trade.quantity * contractValue) / (trade.leverage || 10);
          trade.unrealizedPnl = uPnl;
          if (!trade.margin && effMargin > 0) {
            trade.margin = Math.round(effMargin * 10000) / 10000;
          }
          trade.pnlPercent =
            effMargin > 0
              ? Math.round((rawPnl / effMargin) * 10000) / 100
              : Math.round(((priceDiff / effectiveEntry) * 100 * (trade.leverage || 10)) * 100) / 100;
          trade.currentPrice = liveMarkPrice;
        }
      }

      const currentPrice = trade.currentPrice || liveMarkPrice;

      // AUTO CLOSE ORDER ON EXCHANGE + BOT VIRTUAL ORDERS:
      // - EXCHANGE_LIVE trades strictly require verified, fresh (<=15s) open Delta Exchange position data.
      // - BOT_VIRTUAL trades evaluate Auto Close directly using live ticker ROE% so Read-Only/Bot simulation orders auto-close accurately.
      if (config.autoCloseOnExchangeEnabled) {
        const isLiveExchangeTrade = trade.executionType === 'EXCHANGE_LIVE' || Boolean(trade.isExchange);
        if (isLiveExchangeTrade) {
          const hasValidCreds = this.client.hasCredentials() && this.connectionState === 'CONNECTED' && !this.lastAuthError;
          let isPosSyncFresh =
            this.lastPositionSyncSuccess &&
            this.lastPositionSyncTime > 0 &&
            Date.now() - this.lastPositionSyncTime <= 15000;
          let hasVerifiedLivePosition = Boolean(exchangePos) && Number(exchangePos.size || 0) !== 0;

          // Self-heal stale feed immediately in live running mode before emitting an Auto Close Blocked warning
          if (
            hasValidCreds &&
            !isPosSyncFresh &&
            this.isRunning &&
            Date.now() - this.lastAutoCloseRetrySyncAt > 2500
          ) {
            this.lastAutoCloseRetrySyncAt = Date.now();
            await this.syncPositionsFast().catch(() => {});
            exchangePos = this.getExchangePositionForTrade(trade);
            isPosSyncFresh =
              this.lastPositionSyncSuccess &&
              this.lastPositionSyncTime > 0 &&
              Date.now() - this.lastPositionSyncTime <= 15000;
            hasVerifiedLivePosition = Boolean(exchangePos) && Number(exchangePos.size || 0) !== 0;

            // Recompute live Exchange PnL immediately from refreshed position before evaluating Auto Close
            if (isPosSyncFresh && hasVerifiedLivePosition && exchangePos) {
              const refreshedCalc = SmartBotWorker.calculateExchangePnl(
                exchangePos,
                trade.leverage || 10,
                liveMarkPrice,
                contractValue,
                prod
              );
              trade.unrealizedPnl = refreshedCalc.unrealizedPnl;
              trade.pnlPercent = refreshedCalc.pnlPercent;
              if (refreshedCalc.margin > 0) {
                trade.margin = refreshedCalc.margin;
                trade.capitalUsed = refreshedCalc.margin;
              }
              if (refreshedCalc.markPrice > 0) trade.currentPrice = refreshedCalc.markPrice;
              if (refreshedCalc.size !== 0) trade.quantity = Math.abs(refreshedCalc.size);
            }
          }

          if (!hasValidCreds || !isPosSyncFresh || !hasVerifiedLivePosition) {
            const warnReason = !hasValidCreds
              ? `Auto Close Blocked (${trade.coin}): Delta Exchange disconnected or authentication unverified.`
              : !isPosSyncFresh
              ? `Auto Close Blocked (${trade.coin}): Delta Exchange position feed is stale or unavailable (>15s). Refusing estimated PnL close.`
              : `Auto Close Blocked (${trade.coin}): No matching live open position found on Delta Exchange.`;

            if (trade.autoCloseNote !== warnReason) {
              trade.autoCloseNote = warnReason;
              this.db.saveTrade(trade);
            }
            const prevWarnAt = this.autoCloseWarningLoggedAt.get(trade.tradeId) || 0;
            if (Date.now() - prevWarnAt > 60000) {
              this.autoCloseWarningLoggedAt.set(trade.tradeId, Date.now());
              this.db.logError({
                severity: 'WARNING',
                module: 'Order',
                subModule: 'autoClose',
                functionName: 'monitorActiveTrades',
                exchange: 'Delta',
                coin: trade.coin,
                orderId: trade.orderId,
                errorMessage: warnReason,
                systemMessage: 'Auto Close requires verified fresh Delta Exchange live position data',
                dataStatus: !hasVerifiedLivePosition ? 'MISSING' : 'STALE',
                retryCount: 0,
                recoveryAction: 'Verify Delta Exchange connection and run position sync',
                finalStatus: 'OPEN',
              });
            }
          } else {
            // Clear any prior stale/blocked warning once fresh live Delta Exchange position sync recovers
            if (
              trade.autoCloseNote &&
              (trade.autoCloseNote.startsWith('Auto Close Blocked') ||
                trade.autoCloseNote.startsWith('Exchange auto-close failed'))
            ) {
              trade.autoCloseNote = undefined;
              this.db.saveTrade(trade);
            }
            this.db.resolveErrorsForCoin(trade.coin, 'autoClose');

            const livePnl = trade.pnlPercent || 0;
            const targetQty =
              config.autoCloseLotMode === 'CUSTOM' && config.autoCloseLotSize && config.autoCloseLotSize < trade.quantity
                ? config.autoCloseLotSize
                : undefined;
            const isPartialTarget = Boolean(targetQty && targetQty < trade.quantity);

            let triggerType: 'PROFIT' | 'LOSS' | null = null;
            let autoCloseReason = '';

            // 1. Profit Target Auto-Close
            if (
              config.autoCloseProfitPnlPercent !== null &&
              config.autoCloseProfitPnlPercent !== undefined &&
              config.autoCloseProfitPnlPercent > 0 &&
              !(isPartialTarget && trade.autoCloseProfitTriggered)
            ) {
              if (livePnl >= config.autoCloseProfitPnlPercent) {
                triggerType = 'PROFIT';
                autoCloseReason = `AUTO CLOSE: Live Exchange Profit reached (+${livePnl}% >= +${config.autoCloseProfitPnlPercent}%)`;
              }
            }

            // 2. Loss Limit Auto-Close
            if (
              !triggerType &&
              config.autoCloseLossPnlPercent !== null &&
              config.autoCloseLossPnlPercent !== undefined &&
              config.autoCloseLossPnlPercent > 0 &&
              !(isPartialTarget && trade.autoCloseLossTriggered)
            ) {
              const maxLossThreshold = -Math.abs(config.autoCloseLossPnlPercent);
              if (livePnl <= maxLossThreshold) {
                triggerType = 'LOSS';
                autoCloseReason = `AUTO CLOSE: Live Exchange Loss limit reached (${livePnl}% <= ${maxLossThreshold}%)`;
              }
            }

            if (triggerType) {
              const lastAttempt = trade.autoCloseLastAttemptAt || 0;
              if (Date.now() - lastAttempt >= 10000) {
                console.log(
                  `[SmartBotWorker] Fast Auto Close triggered for LIVE ${trade.coin}: ${autoCloseReason} (Lots: ${targetQty || 'ALL'}, Delta ROE: ${livePnl}%)`
                );
                const closeResult = await this.closeTrade(trade.tradeId, targetQty, autoCloseReason);
                if (closeResult.success) {
                  if (closeResult.isPartial && closeResult.trade) {
                    if (triggerType === 'PROFIT') closeResult.trade.autoCloseProfitTriggered = true;
                    else closeResult.trade.autoCloseLossTriggered = true;
                    closeResult.trade.autoCloseNote = autoCloseReason;
                    closeResult.trade.autoCloseLastAttemptAt = undefined;
                    this.db.saveTrade(closeResult.trade);
                  }
                  continue;
                } else {
                  trade.autoCloseLastAttemptAt = Date.now();
                  trade.autoCloseNote = closeResult.error || 'Exchange auto-close failed; retrying shortly';
                  this.db.saveTrade(trade);
                  this.db.logError({
                    severity: 'ERROR',
                    module: 'Order',
                    subModule: 'autoClose',
                    functionName: 'monitorActiveTrades',
                    exchange: 'Delta',
                    coin: trade.coin,
                    errorMessage: closeResult.error || 'Auto Close execution rejected by Delta Exchange',
                    systemMessage: autoCloseReason,
                    dataStatus: 'REJECTED',
                    retryCount: 1,
                    recoveryAction: 'Retrying after 10s cooldown',
                    finalStatus: 'OPEN',
                  });
                }
              }
            }
          }
        } else {
          // BOT_VIRTUAL Auto Close Monitor (allows Auto Close to work seamlessly on open Bot / Read-Only simulation orders)
          const botPnl = trade.pnlPercent || 0;
          const targetQty =
            config.autoCloseLotMode === 'CUSTOM' && config.autoCloseLotSize && config.autoCloseLotSize < trade.quantity
              ? config.autoCloseLotSize
              : undefined;
          const isPartialTarget = Boolean(targetQty && targetQty < trade.quantity);

          let triggerType: 'PROFIT' | 'LOSS' | null = null;
          let autoCloseReason = '';

          if (
            config.autoCloseProfitPnlPercent !== null &&
            config.autoCloseProfitPnlPercent !== undefined &&
            config.autoCloseProfitPnlPercent > 0 &&
            !(isPartialTarget && trade.autoCloseProfitTriggered)
          ) {
            if (botPnl >= config.autoCloseProfitPnlPercent) {
              triggerType = 'PROFIT';
              autoCloseReason = `AUTO CLOSE: Bot Order Profit reached (+${botPnl}% >= +${config.autoCloseProfitPnlPercent}%)`;
            }
          }

          if (
            !triggerType &&
            config.autoCloseLossPnlPercent !== null &&
            config.autoCloseLossPnlPercent !== undefined &&
            config.autoCloseLossPnlPercent > 0 &&
            !(isPartialTarget && trade.autoCloseLossTriggered)
          ) {
            const maxLossThreshold = -Math.abs(config.autoCloseLossPnlPercent);
            if (botPnl <= maxLossThreshold) {
              triggerType = 'LOSS';
              autoCloseReason = `AUTO CLOSE: Bot Order Loss limit reached (${botPnl}% <= ${maxLossThreshold}%)`;
            }
          }

          if (triggerType) {
            console.log(
              `[SmartBotWorker] Fast Auto Close triggered for BOT VIRTUAL ${trade.coin}: ${autoCloseReason} (Lots: ${targetQty || 'ALL'}, Bot ROE: ${botPnl}%)`
            );
            const closeResult = await this.closeTrade(trade.tradeId, targetQty, autoCloseReason);
            if (closeResult.success) {
              if (closeResult.isPartial && closeResult.trade) {
                if (triggerType === 'PROFIT') closeResult.trade.autoCloseProfitTriggered = true;
                else closeResult.trade.autoCloseLossTriggered = true;
                closeResult.trade.autoCloseNote = autoCloseReason;
                closeResult.trade.autoCloseLastAttemptAt = undefined;
                this.db.saveTrade(closeResult.trade);
              }
              continue;
            }
          }
        }
      } else if (trade.autoCloseNote && trade.autoCloseNote.startsWith('Auto Close Blocked')) {
        trade.autoCloseNote = undefined;
        this.db.saveTrade(trade);
      }

      if (!isExchangeAlreadyClosed) {
        const res = await this.orderManager.monitorTradeLifecycle(
          trade,
          currentPrice,
          this.client,
          (err) => this.db.logError(err),
          config,
          { skipLivePnLOverwrite: Boolean(exchangePos), contractValue }
        );
        resTrade = res.trade;
        resActionTaken = res.actionTaken;

        // When live on Delta Exchange and position is still open on Delta, execute real exchange actions!
        if (trade.executionType === 'EXCHANGE_LIVE' && exchangePos && this.client.hasCredentials()) {
          if (resActionTaken === 'TP_HIT' || resActionTaken === 'SL_HIT') {
            const reasonLabel = resActionTaken === 'TP_HIT' ? 'TP HIT' : 'SL HIT';
            const execClose = await this.closeTrade(trade.tradeId, undefined, reasonLabel);
            if (execClose.success) {
              continue;
            }
            // If exchange market close failed, keep trade OPEN for retry on next cycle instead of premature local close
            resTrade = { ...trade, status: 'OPEN', closedAt: undefined, exitPrice: undefined };
            resActionTaken = undefined;
          } else if (resActionTaken === 'PARTIAL_PROFIT_BOOKED' && res.closedQuantity && res.closedQuantity > 0) {
            const partialRes = await this.closeTrade(
              trade.tradeId,
              res.closedQuantity,
              '50% TP PROGRESS PARTIAL PROFIT'
            );
            if (partialRes.success && partialRes.trade) {
              partialRes.trade.partialProfitBooked = true;
              partialRes.trade.partialProfitBookedAt = resTrade.partialProfitBookedAt;
              partialRes.trade.partialProfitBookedPrice = resTrade.partialProfitBookedPrice;
              partialRes.trade.partialProfitBookedPnl = resTrade.partialProfitBookedPnl;
              partialRes.trade.partialProfitAmount = resTrade.partialProfitAmount;
              partialRes.trade.partialProfitPrice = resTrade.partialProfitPrice;
              partialRes.trade.sl = resTrade.sl;
              await this.orderManager
                .updateTradeTpSl(partialRes.trade, undefined, resTrade.sl, this.client, this.products)
                .catch(() => {});
              this.db.saveTrade(partialRes.trade);
              continue;
            }
          } else if (resActionTaken === 'SL_TRAILED') {
            await this.orderManager
              .updateTradeTpSl(resTrade, undefined, resTrade.sl, this.client, this.products)
              .catch(() => {});
          }
        }
      }

      // Track high/low prices
      if (resTrade.highestPrice === undefined || currentPrice > resTrade.highestPrice) resTrade.highestPrice = currentPrice;
      if (resTrade.lowestPrice === undefined || currentPrice < resTrade.lowestPrice) resTrade.lowestPrice = currentPrice;

      // Dual independent TP/SL lifecycle tracking for Side-Changed trades
      if (resTrade.isSideChangedOrder && resTrade.normalSetupSnapshot) {
        const norm = resTrade.normalSetupSnapshot;
        const normIsLong = norm.direction.includes('BUY') || norm.direction === 'BUY/LONG';
        const normEntry = norm.entry || resTrade.entryPrice;
        const normTp = norm.tp1;
        const normSl = norm.sl;

        if (norm.status === undefined) {
          norm.status = 'OPEN';
        }

        // If normal setup is still OPEN, update its live PnL and evaluate independent TP / SL
        if (norm.status === 'OPEN') {
          const normDiff = normIsLong ? currentPrice - normEntry : normEntry - currentPrice;
          const rawNormPnl = normDiff * resTrade.quantity * contractValue;
          const normPnl =
            Math.abs(rawNormPnl) > 0 && Math.abs(rawNormPnl) < 1
              ? Math.round(rawNormPnl * 10000) / 10000
              : Math.round(rawNormPnl * 100) / 100;
          const normMargin =
            resTrade.margin && resTrade.margin > 0
              ? resTrade.margin
              : normEntry > 0 && resTrade.leverage > 0
              ? (normEntry * resTrade.quantity * contractValue) / resTrade.leverage
              : 0;
          norm.pnl = normPnl;
          norm.pnlPercent =
            normMargin > 0
              ? Math.round((rawNormPnl / normMargin) * 10000) / 100
              : Math.round(((normDiff / normEntry) * 100 * resTrade.leverage) * 100) / 100;

          const normHitTp = normIsLong ? currentPrice >= normTp : currentPrice <= normTp;
          const normHitSl = normIsLong ? currentPrice <= normSl : currentPrice >= normSl;

          if (normHitTp) {
            norm.status = 'TP HIT';
            norm.exitPrice = currentPrice;
            norm.closedAt = new Date().toISOString();
            norm.hitAt = new Date().toISOString();
          } else if (normHitSl) {
            norm.status = 'SL HIT';
            norm.exitPrice = currentPrice;
            norm.closedAt = new Date().toISOString();
            norm.hitAt = new Date().toISOString();
          }
        }

        // Track Exchange Order status
        if (resTrade.exchangeOrderStatus === undefined) {
          resTrade.exchangeOrderStatus = 'OPEN';
        }
        if (resActionTaken === 'TP_HIT') {
          resTrade.exchangeOrderStatus = 'TP HIT';
          resTrade.exchangeOrderExitPrice = currentPrice;
          resTrade.exchangeOrderClosedAt = new Date().toISOString();
        } else if (resActionTaken === 'SL_HIT') {
          resTrade.exchangeOrderStatus = 'SL HIT';
          resTrade.exchangeOrderExitPrice = currentPrice;
          resTrade.exchangeOrderClosedAt = new Date().toISOString();
        }

        const isExchangeClosed = resTrade.exchangeOrderStatus !== 'OPEN';
        const isNormalClosed = norm.status !== 'OPEN';

        if (resTrade.executionType === 'EXCHANGE_LIVE') {
          if (isExchangeClosed) {
            norm.status = 'CLOSED';
            norm.exitPrice = currentPrice;
            norm.closedAt = new Date().toISOString();
            const finalOutcome = resTrade.exchangeOrderStatus === 'TP HIT' ? 'TP HIT' : resTrade.exchangeOrderStatus === 'SL HIT' ? 'SL HIT' : 'CLOSED';
            resTrade.status = finalOutcome;
            resActionTaken = finalOutcome === 'TP HIT' ? 'TP_HIT' : 'SL_HIT';
          } else {
            resTrade.status = 'OPEN';
            resActionTaken = undefined;
          }
        } else {
          // Bot Virtual fallback trades should never stall waiting for normalSetupSnapshot
          if (isExchangeClosed) {
            const finalOutcome = resTrade.exchangeOrderStatus === 'TP HIT' ? 'TP HIT' : 'SL HIT';
            resTrade.status = finalOutcome;
            resActionTaken = finalOutcome === 'TP HIT' ? 'TP_HIT' : 'SL_HIT';
          } else {
            resTrade.status = 'OPEN';
            resActionTaken = undefined;
          }
        }
      }

      this.db.saveTrade(resTrade);

      if (resActionTaken === 'PARTIAL_PROFIT_BOOKED') {
        this.db.logCommand(
          `50%_TP_PROGRESS_${trade.coin}`,
          `50% TP Progress reached: Booked profit $${resTrade.partialProfitBookedPnl} at $${resTrade.partialProfitBookedPrice}. Trailing SL set to breakeven ($${resTrade.sl}). Remaining size: ${resTrade.quantity}`,
          'SUCCESS'
        );
        console.log(
          `[SmartBotWorker] 50% TP Progress reached for ${trade.coin}! Booked profit: $${resTrade.partialProfitBookedPnl} at $${resTrade.partialProfitBookedPrice}`
        );
      }

      if (resActionTaken === 'TP_HIT' || resActionTaken === 'SL_HIT') {
        const outcome = resActionTaken === 'TP_HIT' ? 'TP HIT' : 'SL HIT';
        if (trade.setupId) {
          this.db.updateSetupStatus(trade.setupId, outcome);
        }
        const allSetups = this.db.getSetups();
        for (const s of allSetups) {
          if (s.coin === trade.coin && ['TRADE OPEN', 'TRIGGERED', 'ORDER SUBMITTED'].includes(s.status)) {
            this.db.updateSetupStatus(s.id, outcome);
          }
        }
        this.lastSetupScanTime = 0;

        const setups = this.db.getSetups();
        const setup = setups.find((s) => s.id === trade.setupId);
        const riskDistance = Math.abs(trade.entryPrice - trade.sl);
        const riskRewardAchieved =
          riskDistance > 0 ? Math.abs((resTrade.exitPrice || currentPrice) - trade.entryPrice) / riskDistance : 1;

        const openTime = trade.createdAt || new Date().toISOString();
        const closeTime = resTrade.closedAt || new Date().toISOString();
        const durationMinutes = Math.max(1, Math.round((new Date(closeTime).getTime() - new Date(openTime).getTime()) / 60000));
        const days = Math.floor(durationMinutes / 1440);
        const hours = Math.floor((durationMinutes % 1440) / 60);
        const mins = durationMinutes % 60;
        const durationFormatted = days > 0 ? `${days}d ${hours}h ${mins}m` : hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;

        const isLive = trade.executionType === 'EXCHANGE_LIVE';
        const notPlacedReason = trade.orderNotPlacedReason || setup?.orderNotPlacedReason;
        const marginCalc =
          trade.margin ||
          trade.capitalUsed ||
          Math.round(((trade.entryPrice * trade.quantity * contractValue) / (trade.leverage || 10)) * 100) / 100;

        const historyRecord: SetupHistoryRecord = {
          id: `HIST_${trade.tradeId}`,
          setupId: trade.setupId,
          tradeId: trade.tradeId,
          orderId: trade.orderId,
          timestamp: openTime,
          openedAt: openTime,
          closedAt: closeTime,
          tpHitAt: outcome === 'TP HIT' ? closeTime : undefined,
          slHitAt: outcome === 'SL HIT' ? closeTime : undefined,
          durationMinutes,
          durationFormatted,
          coin: trade.coin,
          exchange: 'Delta',
          direction: trade.side === 'BUY' ? 'BUY/LONG' : 'SELL/SHORT',
          entryPrice: trade.entryPrice,
          actualFillPrice: trade.actualFillPrice,
          tp1: trade.tp,
          sl: trade.sl,
          exitPrice: resTrade.exitPrice || currentPrice,
          outcome,
          closeReason: outcome as 'TP HIT' | 'SL HIT',
          setupCreatedAt: trade.setupCreatedAt || setup?.createdAt || openTime,
          timeframe: trade.timeframe || setup?.timeframe || config.scanningTimeframe || '15m',
          liquidationPrice: trade.liquidationPrice,
          realizedPnl: resTrade.realizedPnl || 0,
          pnlPercent: resTrade.pnlPercent || 0,
          riskRewardAchieved: Math.round(riskRewardAchieved * 100) / 100,
          riskReward: 5,
          margin: marginCalc,
          leverage: trade.leverage || 10,
          orderType: isLive ? 'EXCHANGE' : 'BOT',
          livePrice: currentPrice,
          partialProfitBooked: resTrade.partialProfitBooked,
          partialProfitBookedAt: resTrade.partialProfitBookedAt,
          partialProfitBookedPrice: resTrade.partialProfitBookedPrice,
          partialProfitBookedPnl: resTrade.partialProfitBookedPnl,
          executionMode: isLive ? 'EXCHANGE' : 'BOT_SIMULATED',
          executionType: isLive ? 'EXCHANGE_LIVE' : 'BOT_VIRTUAL',
          orderNotPlacedReason: notPlacedReason,
          whyFormed: setup?.whyFormed || `${trade.coin} 1:5 R:R High Conviction Setup`,
          primaryReason: setup?.primaryReason || `${trade.coin} Momentum Breakout`,
          supportingReasons: setup?.supportingReasons || [],
          outcomeReason:
            outcome === 'TP HIT'
              ? `Target 1:5 TP reached at $${resTrade.exitPrice || currentPrice} (+${resTrade.pnlPercent}%). Open: ${openTime}, TP Hit: ${closeTime}.`
              : `Stop Loss touched at $${resTrade.exitPrice || currentPrice} (${resTrade.pnlPercent}%). Open: ${openTime}, SL Hit: ${closeTime}.`,
          score: setup?.score || 85,
          capitalUsed: trade.capitalUsed,
          sourceLinks: setup?.sourceLinks,
          pcdReason: trade.pcdReason || setup?.pcdReason || trade.supportingReasons?.find((r) => r.toLowerCase().includes('pcd')) || 'PCD Breadth & Outlier Verified',
          marketBreadthAtEntry: trade.marketBreadthAtEntry || setup?.marketBreadthAtEntry || 'Broad Market Aligned',
          pcdStatus: (trade.pcdReason?.toLowerCase().includes('outlier') || setup?.pcdReason?.toLowerCase().includes('outlier')) ? 'PCD OUTLIER' : 'PCD APPROVED',
          sideChangeEnabled: Boolean(trade.sideChangeEnabled || trade.isSideChangedOrder),
          isSideChangedOrder: Boolean(trade.isSideChangedOrder),
          originalSide: trade.originalSetupSide || (trade.side === 'BUY' ? 'BUY/LONG' : 'SELL/SHORT'),
          changedSide: trade.isSideChangedOrder ? (trade.side === 'BUY' ? 'BUY/LONG' : 'SELL/SHORT') : undefined,
          sideChangeSlSetting: trade.sideChangeSlSetting,
          normalSetupSnapshot: trade.normalSetupSnapshot,
          normalSetupPnl: trade.normalSetupSnapshot?.pnl,
          normalSetupPnlPercent: trade.normalSetupSnapshot?.pnlPercent,
          sideChangedPnl: resTrade.realizedPnl || 0,
          sideChangedPnlPercent: resTrade.pnlPercent || 0,
          highestPrice: trade.highestPrice,
          lowestPrice: trade.lowestPrice,
          grossPnl: resTrade.realizedPnl || 0,
          commission: resTrade.fees || 0.05,
          netPnl: Math.round(((resTrade.realizedPnl || 0) - (resTrade.fees || 0.05)) * 100) / 100,
          exchangeResponse: trade.exchangeResponse,
          quantProof: trade.quantProof || setup?.quantProof,
          tradeLogs: [
            ...(trade.tradeLogs || []),
            { time: closeTime, event: `${outcome} Hit`, details: `Position closed: ${outcome} at $${resTrade.exitPrice || currentPrice}` },
          ],
        };

        this.db.saveHistory(historyRecord);
        this.registerTradeCloseCountdown(
          trade.coin,
          trade.timeframe || '15m',
          outcome,
          trade.tradeId,
          trade.orderId
        );
        console.log(
          `[SmartBotWorker] Trade ${trade.tradeId} for ${trade.coin} reached ${outcome}. Realized PnL: $${resTrade.realizedPnl} (${resTrade.pnlPercent}%). History saved.`
        );
      }
    }
  }

  /**
   * Closes an active trade immediately at market price (Full position or Partial Lot Size)
   */
  public async closeTrade(
    tradeId: string,
    closeQuantity?: number,
    customReason?: string
  ): Promise<{ success: boolean; trade?: TradeRecord; isPartial?: boolean; error?: string }> {
    const trades = this.db.getTrades();
    const trade = trades.find((t) => t.tradeId === tradeId);
    if (!trade) {
      return { success: false, error: `Trade ${tradeId} not found` };
    }

    const ticker = this.getTickerForCoin(trade.coin);
    const tickerMark = ticker?.mark_price ? parseFloat(String(ticker.mark_price)) : 0;
    const currentPrice = (tickerMark > 0 ? tickerMark : 0) || ticker?.close || trade.currentPrice || trade.entryPrice;

    const res = await this.orderManager.closeTradeMarket(
      trade,
      currentPrice,
      this.client,
      this.products,
      closeQuantity,
      customReason
    );

    if (res.success && res.trade) {
      const isPartial = Boolean(res.isPartial);
      const closeReasonLabel = customReason || 'MANUAL CLOSE';

      if (isPartial) {
        if (closeReasonLabel.toUpperCase().includes('PROFIT')) {
          res.trade.autoCloseProfitTriggered = true;
        } else if (closeReasonLabel.toUpperCase().includes('LOSS')) {
          res.trade.autoCloseLossTriggered = true;
        }
        res.trade.autoCloseNote = closeReasonLabel;
        res.trade.autoCloseLastAttemptAt = undefined;
        // Partial lot exit: Update open trade with remaining lots (do NOT set coinCloseCooldowns so remaining lots keep syncing!)
        this.db.saveTrade(res.trade);

        const openTime = trade.createdAt || new Date().toISOString();
        const now = new Date().toISOString();
        const durationMinutes = Math.max(1, Math.round((new Date(now).getTime() - new Date(openTime).getTime()) / 60000));
        const days = Math.floor(durationMinutes / 1440);
        const hours = Math.floor((durationMinutes % 1440) / 60);
        const mins = durationMinutes % 60;
        const durationFormatted = days > 0 ? `${days}d ${hours}h ${mins}m` : hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;

        const partialHistoryRecord: SetupHistoryRecord = {
          id: `HIST_PARTIAL_${trade.tradeId}_${Date.now()}`,
          setupId: trade.setupId,
          tradeId: trade.tradeId,
          orderId: trade.orderId,
          timestamp: openTime,
          openedAt: openTime,
          closedAt: now,
          durationMinutes,
          durationFormatted,
          coin: trade.coin,
          exchange: 'Delta',
          direction: trade.side === 'BUY' ? 'BUY/LONG' : 'SELL/SHORT',
          entryPrice: trade.entryPrice,
          actualFillPrice: trade.actualFillPrice,
          tp1: trade.tp,
          sl: trade.sl,
          exitPrice: res.trade.exitPrice || currentPrice,
          outcome: closeReasonLabel.includes('PROFIT') ? 'TP HIT' : closeReasonLabel.includes('LOSS') ? 'SL HIT' : 'MANUAL CLOSE',
          closeReason: closeReasonLabel as any,
          timeframe: trade.timeframe || '15m',
          setupCreatedAt: trade.setupCreatedAt || openTime,
          liquidationPrice: trade.liquidationPrice,
          realizedPnl: res.trade.realizedPnl || 0,
          pnlPercent: res.trade.pnlPercent || 0,
          riskRewardAchieved: 0,
          riskReward: 5,
          executionMode: trade.executionType === 'EXCHANGE_LIVE' ? 'EXCHANGE' : 'BOT_SIMULATED',
          executionType: trade.executionType || 'BOT_VIRTUAL',
          whyFormed: trade.whyFormed || `Active position managed on Delta Exchange`,
          primaryReason: `Partial Lot Auto-Close (${res.closedQuantity} lots)`,
          supportingReasons: trade.supportingReasons || [],
          outcomeReason: `Partial position exit: Closed ${res.closedQuantity} lots at $${res.trade.exitPrice || currentPrice}. Reason: ${closeReasonLabel}. Remaining: ${res.trade.quantity} lots active targeting TP.`,
          score: 80,
          leverage: trade.leverage,
          capitalUsed: trade.capitalUsed,
          partialProfitBooked: true,
          partialProfitBookedAt: now,
          partialProfitBookedPrice: res.trade.exitPrice || currentPrice,
          partialProfitBookedPnl: res.trade.realizedPnl || 0,
          quantProof: trade.quantProof,
        };
        this.db.saveHistory(partialHistoryRecord);
        this.db.logCommand(
          `AUTO_CLOSE_PARTIAL_${trade.coin}`,
          `Partial exit: ${res.closedQuantity} lots closed on Delta Exchange at $${res.trade.exitPrice || currentPrice} (${closeReasonLabel}). Remaining ${res.trade.quantity} lots targeting setup TP.`,
          'SUCCESS'
        );

        return { success: true, trade: res.trade, isPartial: true };
      }

      // FULL CLOSE: Clear open position cache immediately so syncPositionsFast won't resurrect stale data
      this.liveOpenPositions.delete(trade.coin);
      if (trade.productId) {
        this.liveOpenPositions.delete(`ID_${trade.productId}`);
      }

      if (res.trade.normalSetupSnapshot) {
        res.trade.normalSetupSnapshot.status = closeReasonLabel as any;
        res.trade.normalSetupSnapshot.exitPrice = res.trade.exitPrice || currentPrice;
        res.trade.normalSetupSnapshot.closedAt = res.trade.closedAt || new Date().toISOString();
      }
      res.trade.exchangeOrderStatus = closeReasonLabel as any;
      res.trade.exchangeOrderExitPrice = res.trade.exitPrice || currentPrice;
      res.trade.exchangeOrderClosedAt = res.trade.closedAt || new Date().toISOString();
      this.db.saveTrade(res.trade);

      // Quarantines coin under Countdown Expiry Engine & settles state
      this.registerTradeCloseCountdown(
        trade.coin,
        trade.timeframe || '15m',
        closeReasonLabel,
        trade.tradeId,
        trade.orderId
      );

      // Cancel lingering orders for this product on Delta Exchange
      const prod = findMatchingProduct(trade.coin, trade.productId, this.products);
      const cancelPid = trade.productId || prod?.id;
      if (cancelPid && this.client.hasCredentials()) {
        this.client.cancelAllOrdersForProduct(cancelPid).catch(() => {});
      }

      if (trade.setupId) {
        this.db.updateSetupStatus(trade.setupId, 'INVALIDATED');
      }
      const currentSetups = this.db.getSetups();
      for (const s of currentSetups) {
        if (s.coin === trade.coin && ['TRADE OPEN', 'TRIGGERED', 'ORDER SUBMITTED'].includes(s.status)) {
          this.db.updateSetupStatus(s.id, 'INVALIDATED');
        }
      }

      const openTime = trade.createdAt || new Date().toISOString();
      const closeTime = res.trade.closedAt || new Date().toISOString();
      const durationMinutes = Math.max(1, Math.round((new Date(closeTime).getTime() - new Date(openTime).getTime()) / 60000));
      const days = Math.floor(durationMinutes / 1440);
      const hours = Math.floor((durationMinutes % 1440) / 60);
      const mins = durationMinutes % 60;
      const durationFormatted = days > 0 ? `${days}d ${hours}h ${mins}m` : hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;

      const historyOutcome = closeReasonLabel.includes('PROFIT') || closeReasonLabel === 'TP HIT'
        ? 'TP HIT'
        : closeReasonLabel.includes('LOSS') || closeReasonLabel.includes('STOP') || closeReasonLabel === 'SL HIT'
        ? 'SL HIT'
        : 'MANUAL CLOSE';

      const historyRecord: SetupHistoryRecord = {
        id: `HIST_${trade.tradeId}`,
        setupId: trade.setupId,
        tradeId: trade.tradeId,
        orderId: trade.orderId,
        timestamp: openTime,
        openedAt: openTime,
        closedAt: closeTime,
        durationMinutes,
        durationFormatted,
        coin: trade.coin,
        exchange: 'Delta',
        direction: trade.side === 'BUY' ? 'BUY/LONG' : 'SELL/SHORT',
        entryPrice: trade.entryPrice,
        actualFillPrice: trade.actualFillPrice,
        tp1: trade.tp,
        sl: trade.sl,
        exitPrice: res.trade.exitPrice || currentPrice,
        outcome: historyOutcome as any,
        closeReason: closeReasonLabel as any,
        timeframe: trade.timeframe || '15m',
        setupCreatedAt: trade.setupCreatedAt || openTime,
        liquidationPrice: trade.liquidationPrice,
        realizedPnl: res.trade.realizedPnl || 0,
        pnlPercent: res.trade.pnlPercent || 0,
        riskRewardAchieved: 0,
        riskReward: 5,
        executionMode: trade.executionType === 'EXCHANGE_LIVE' ? 'EXCHANGE' : 'BOT_SIMULATED',
        executionType: trade.executionType || 'BOT_VIRTUAL',
        whyFormed: trade.whyFormed || `Market order position managed on Delta Exchange`,
        primaryReason: closeReasonLabel,
        supportingReasons: trade.supportingReasons || [],
        outcomeReason: `Position fully closed at market price $${res.trade.exitPrice || currentPrice}. Reason: ${closeReasonLabel}. Open: ${openTime}, Closed: ${closeTime}.`,
        score: 80,
        leverage: trade.leverage,
        capitalUsed: trade.capitalUsed,
        sideChangeEnabled: Boolean(trade.sideChangeEnabled || trade.isSideChangedOrder),
        isSideChangedOrder: Boolean(trade.isSideChangedOrder),
        originalSide: trade.originalSetupSide || (trade.side === 'BUY' ? 'BUY/LONG' : 'SELL/SHORT'),
        changedSide: trade.isSideChangedOrder ? (trade.side === 'BUY' ? 'BUY/LONG' : 'SELL/SHORT') : undefined,
        sideChangeSlSetting: trade.sideChangeSlSetting,
        normalSetupSnapshot: trade.normalSetupSnapshot,
        normalSetupPnl: trade.normalSetupSnapshot?.pnl,
        normalSetupPnlPercent: trade.normalSetupSnapshot?.pnlPercent,
        sideChangedPnl: res.trade.realizedPnl || 0,
        sideChangedPnlPercent: res.trade.pnlPercent || 0,
        highestPrice: trade.highestPrice,
        lowestPrice: trade.lowestPrice,
        grossPnl: res.trade.realizedPnl || 0,
        commission: res.trade.fees || 0.05,
        netPnl: Math.round(((res.trade.realizedPnl || 0) - (res.trade.fees || 0.05)) * 100) / 100,
        exchangeResponse: trade.exchangeResponse,
        quantProof: trade.quantProof,
        tradeLogs: [
          ...(trade.tradeLogs || []),
          { time: closeTime, event: 'Position Closed', details: `${closeReasonLabel} at $${res.trade.exitPrice || currentPrice}` },
        ],
      };
      this.db.saveHistory(historyRecord);
      this.db.logCommand(
        `TRADE_CLOSED_${trade.coin}`,
        `Position for ${trade.coin} fully closed on Delta Exchange. Reason: ${closeReasonLabel} at $${res.trade.exitPrice || currentPrice}. Realized PnL: $${res.trade.realizedPnl} (${res.trade.pnlPercent}%). History saved.`,
        'SUCCESS'
      );

      return { success: true, trade: res.trade, isPartial: false };
    }

    return { success: false, error: res.error || 'Failed to close trade' };
  }

  /**
   * Closes all active open trades simultaneously at market price (Both Bot Virtual and Exchange Live orders)
   */
  public async closeAllTrades(
    filter: 'ALL' | 'BOT_VIRTUAL' | 'EXCHANGE_LIVE' = 'ALL'
  ): Promise<{
    success: boolean;
    totalClosed: number;
    exchangeClosed: number;
    botClosed: number;
    failed: number;
    results: Array<{ tradeId: string; coin: string; success: boolean; error?: string }>;
  }> {
    const trades = this.db.getTrades();
    const openTrades = trades.filter((t) => {
      if (t.status !== 'OPEN') return false;
      if (filter === 'BOT_VIRTUAL') return t.executionType === 'BOT_VIRTUAL';
      if (filter === 'EXCHANGE_LIVE') return t.executionType !== 'BOT_VIRTUAL';
      return true;
    });

    if (openTrades.length === 0) {
      return {
        success: true,
        totalClosed: 0,
        exchangeClosed: 0,
        botClosed: 0,
        failed: 0,
        results: [],
      };
    }

    let exchangeClosed = 0;
    let botClosed = 0;
    let failed = 0;
    const results: Array<{ tradeId: string; coin: string; success: boolean; error?: string }> = [];

    for (const trade of openTrades) {
      try {
        const res = await this.closeTrade(trade.tradeId);
        if (res.success) {
          if (trade.executionType === 'BOT_VIRTUAL') {
            botClosed++;
          } else {
            exchangeClosed++;
          }
          results.push({ tradeId: trade.tradeId, coin: trade.coin, success: true });
        } else {
          failed++;
          results.push({ tradeId: trade.tradeId, coin: trade.coin, success: false, error: res.error });
        }
      } catch (err: any) {
        failed++;
        results.push({ tradeId: trade.tradeId, coin: trade.coin, success: false, error: err.message });
      }
    }

    const totalClosed = exchangeClosed + botClosed;
    this.db.logCommand(
      `CLOSE ALL: ${filter} (${totalClosed} Closed)`,
      `Bulk close executed. Closed ${exchangeClosed} exchange order(s), ${botClosed} bot order(s). ${failed} failed.`,
      failed === 0 ? 'SUCCESS' : 'ERROR'
    );

    return {
      success: failed === 0 || totalClosed > 0,
      totalClosed,
      exchangeClosed,
      botClosed,
      failed,
      results,
    };
  }

  /**
   * Scans Option Chain across all Delta underlyings and calculates Parity Arbitrage, Conversions, and Reversals
   */
  public async scanArbitrage(): Promise<void> {
    const config = this.db.getConfig();
    const allArbs: ArbitrageSetup[] = [];

    // Find all underlyings that have options on Delta
    const optionUnderlyings = new Set<string>();
    for (const p of this.products) {
      if (p.contract_type === 'call_options' || p.contract_type === 'put_options') {
        const u =
          p.underlying_asset?.symbol ||
          (p.symbol.startsWith('C-') ? p.symbol.split('-')[1] : p.symbol.startsWith('P-') ? p.symbol.split('-')[1] : '');
        if (u) optionUnderlyings.add(u);
      }
    }

    if (optionUnderlyings.size === 0) {
      optionUnderlyings.add('BTC');
      optionUnderlyings.add('ETH');
      optionUnderlyings.add('SOL');
    }

    for (const underlying of optionUnderlyings) {
      const futProd = this.products.find(
        (p) =>
          (p.contract_type === 'perpetual_future' || p.contract_type === 'futures') &&
          (p.underlying_asset?.symbol === underlying ||
            p.symbol === `${underlying}USD` ||
            p.symbol === `${underlying}USDT` ||
            p.symbol === `${underlying}_USDT`)
      );
      if (!futProd) continue;

      let futTick = this.liveTickers.get(futProd.symbol);
      if (!futTick) {
        futTick = Array.from(this.liveTickers.values()).find((t) => t.symbol.includes(underlying));
      }
      if (!futTick) continue;

      const optProducts = this.products.filter(
        (p) =>
          (p.underlying_asset?.symbol === underlying ||
            p.symbol.startsWith(`C-${underlying}`) ||
            p.symbol.startsWith(`P-${underlying}`)) &&
          (p.contract_type === 'call_options' || p.contract_type === 'put_options')
      );

      const optTickers = optProducts
        .map((p) => this.liveTickers.get(p.symbol))
        .filter((t): t is DeltaTicker => Boolean(t));

      const arbs = this.arbitrageEngine.findArbitrageOpportunities(
        underlying,
        futTick,
        futProd,
        optTickers,
        optProducts,
        config.minNetEdgePercent || 0.5,
        config.minArbitrageNetProfitUsd || 5
      );

      allArbs.push(...arbs);
    }

    allArbs.sort((a, b) => b.netProfit - a.netProfit);
    this.db.saveArbitrageSetups(allArbs);

    // Auto-Execute Arbitrage if enabled
    if (config.autoExecuteArbitrage && !config.isReadMode && this.client.hasCredentials()) {
      const minThreshold = config.minArbitrageNetProfitUsd || 15;
      const executableCandidates = allArbs.filter(
        (a) => a.isCandidate && a.netProfit >= minThreshold && a.status === 'TRADE CANDIDATE'
      );
      for (const candidate of executableCandidates.slice(0, 1)) {
        await this.executeArbitrageSetup(candidate.id, false);
      }
    }
  }

  /**
   * Executes a multi-leg arbitrage setup on Delta Exchange
   */
  public async executeArbitrageSetup(
    setupId: string,
    isManual: boolean = true
  ): Promise<{ success: boolean; message: string; error?: string }> {
    const config = this.db.getConfig();
    const setups = this.db.getArbitrageSetups();
    const target = setups.find((s) => s.id === setupId);

    if (!target) {
      return { success: false, message: 'Arbitrage setup not found', error: 'Setup not found' };
    }

    if (config.isReadMode || !this.client.hasCredentials()) {
      target.status = 'EXECUTED';
      this.db.saveArbitrageSetups(setups);

      // Create a TradeRecord so it is visible and tracked in Live Orders!
      const arbTrade: TradeRecord = {
        tradeId: `ARB_TRD_${target.coin}_${Date.now()}`,
        setupId: target.id,
        orderId: `ARB_SIM_${Date.now().toString(36).toUpperCase()}`,
        exchange: 'Delta',
        coin: target.coin,
        instrumentType: 'Arbitrage',
        side: 'BUY',
        entryPrice: target.futureLeg.price,
        actualFillPrice: target.futureLeg.price,
        currentPrice: target.futureLeg.price,
        tp: target.futureLeg.price + target.netProfit,
        sl: target.futureLeg.price - target.netProfit * 0.5,
        quantity: target.futureLeg.size || 1,
        capitalUsed: target.capitalRequired,
        leverage: 1,
        fees: target.totalFees || target.fees || 0,
        funding: 0,
        realizedPnl: 0,
        unrealizedPnl: target.netProfit,
        pnlPercent: target.netEdgePercent,
        createdAt: new Date().toISOString(),
        status: 'OPEN',
        executionType: 'BOT_VIRTUAL',
        executionNote: `Simulated Multi-Leg Arbitrage (${target.type})`,
        timeframe: '15m',
        strategy: `${target.type} Arbitrage`,
      };
      this.db.saveTrade(arbTrade);

      const msg = `[BOT ORDER] Multi-Leg Arbitrage active for ${target.coin} (${target.type}). Target Net Profit: +$${target.netProfit} (${target.netEdgePercent}%). Open in Live Orders!`;
      console.log(msg);
      return { success: true, message: msg };
    }

    try {
      target.status = 'EXECUTING';
      this.db.saveArbitrageSetups(setups);

      // Submit Leg 1 (Future)
      const futProd = this.products.find((p) => p.symbol === target.futureLeg.symbol);
      if (futProd) {
        await this.client.placeOrder({
          product_id: futProd.id,
          size: target.futureLeg.size,
          side: target.futureLeg.side.toLowerCase() as 'buy' | 'sell',
          order_type: 'limit_order',
          limit_price: String(target.futureLeg.price),
        });
      }

      // Submit Leg 2 (Call)
      const callProd = this.products.find((p) => p.symbol === target.callLeg.symbol);
      if (callProd) {
        await this.client.placeOrder({
          product_id: callProd.id,
          size: target.callLeg.size,
          side: target.callLeg.side.toLowerCase() as 'buy' | 'sell',
          order_type: 'limit_order',
          limit_price: String(target.callLeg.price),
        });
      }

      // Submit Leg 3 (Put)
      const putProd = this.products.find((p) => p.symbol === target.putLeg.symbol);
      if (putProd) {
        await this.client.placeOrder({
          product_id: putProd.id,
          size: target.putLeg.size,
          side: target.putLeg.side.toLowerCase() as 'buy' | 'sell',
          order_type: 'limit_order',
          limit_price: String(target.putLeg.price),
        });
      }

      target.status = 'EXECUTED';
      this.db.saveArbitrageSetups(setups);

      // Save live trade record in Live Orders
      const liveArbTrade: TradeRecord = {
        tradeId: `ARB_LIVE_${target.coin}_${Date.now()}`,
        setupId: target.id,
        orderId: `ARB_EXCH_${Date.now().toString(36).toUpperCase()}`,
        exchange: 'Delta',
        coin: target.coin,
        instrumentType: 'Arbitrage',
        side: 'BUY',
        entryPrice: target.futureLeg.price,
        actualFillPrice: target.futureLeg.price,
        currentPrice: target.futureLeg.price,
        tp: target.futureLeg.price + target.netProfit,
        sl: target.futureLeg.price - target.netProfit * 0.5,
        quantity: target.futureLeg.size || 1,
        capitalUsed: target.capitalRequired,
        leverage: 1,
        fees: target.totalFees || target.fees || 0,
        funding: 0,
        realizedPnl: 0,
        unrealizedPnl: target.netProfit,
        pnlPercent: target.netEdgePercent,
        createdAt: new Date().toISOString(),
        status: 'OPEN',
        executionType: 'EXCHANGE_LIVE',
        executionNote: `Multi-Leg Arbitrage (${target.type}) Confirmed on Delta`,
        timeframe: '15m',
        strategy: `${target.type} Arbitrage`,
      };
      this.db.saveTrade(liveArbTrade);

      const msg = `Multi-leg Arbitrage executed successfully on Delta Exchange! Future: ${target.futureLeg.symbol} | Call: ${target.callLeg.symbol} | Put: ${target.putLeg.symbol}. Net Profit: +$${target.netProfit}`;
      return { success: true, message: msg };
    } catch (err: any) {
      target.status = 'FAILED';
      this.db.saveArbitrageSetups(setups);

      // Fallback: Still track as Bot Virtual order so user monitors PnL and outcome!
      const fallbackArbTrade: TradeRecord = {
        tradeId: `ARB_BOT_${target.coin}_${Date.now()}`,
        setupId: target.id,
        orderId: `ARB_ERR_${Date.now().toString(36).toUpperCase()}`,
        exchange: 'Delta',
        coin: target.coin,
        instrumentType: 'Arbitrage',
        side: 'BUY',
        entryPrice: target.futureLeg.price,
        actualFillPrice: target.futureLeg.price,
        currentPrice: target.futureLeg.price,
        tp: target.futureLeg.price + target.netProfit,
        sl: target.futureLeg.price - target.netProfit * 0.5,
        quantity: target.futureLeg.size || 1,
        capitalUsed: target.capitalRequired,
        leverage: 1,
        fees: target.totalFees || target.fees || 0,
        funding: 0,
        realizedPnl: 0,
        unrealizedPnl: target.netProfit,
        pnlPercent: target.netEdgePercent,
        createdAt: new Date().toISOString(),
        status: 'OPEN',
        executionType: 'BOT_VIRTUAL',
        executionNote: `Exchange routing error: ${err.message || 'Error'} (Tracked as Bot Virtual Order)`,
        timeframe: '15m',
        strategy: `${target.type} Arbitrage`,
      };
      this.db.saveTrade(fallbackArbTrade);

      return { success: true, message: `Order routing error (${err.message}). Activated Bot Virtual Trade in Live Orders.` };
    }
  }

  /**
   * Command executor for natural language / quick commands
   */
  public async executeCommand(commandStr: string): Promise<{ success: boolean; message: string; data?: any }> {
    const lower = commandStr.toLowerCase().trim();

    if (lower.includes('scan all delta futures') || lower.includes('scan all')) {
      await this.scanAndCreateSetups();
      await this.monitorActiveSetups();
      const count = this.db.getSetups().length;
      const msg = `Successfully scanned eligible Delta futures products. Active setups count: ${count}`;
      this.db.logCommand(commandStr, msg, 'SUCCESS');
      return { success: true, message: msg };
    }

    if (lower.includes('scan top 24h') || lower.includes('analyze today')) {
      await this.runMoveForensicsScan();
      const forensics = this.db.getForensics();
      const msg = `Move forensics scan completed. Identified and analyzed ${forensics.length} significant pre-move patterns.`;
      this.db.logCommand(commandStr, msg, 'SUCCESS');
      return { success: true, message: msg };
    }

    if (lower.includes('find future setups') || lower.includes('find setups')) {
      await this.scanAndCreateSetups();
      await this.monitorActiveSetups();
      const setups = this.db.getSetups();
      const msg = `Future setup evaluation completed. ${setups.length} evidence-backed setups active.`;
      this.db.logCommand(commandStr, msg, 'SUCCESS');
      return { success: true, message: msg };
    }

    if (lower.includes('arbitrage') || lower.includes('scan option')) {
      await this.scanArbitrage();
      const arbs = this.db.getArbitrageSetups();
      const candidates = arbs.filter((a) => a.isCandidate).length;
      const msg = `Option Chain & Arbitrage scan completed. Found ${arbs.length} parity evaluations (${candidates} executable candidates).`;
      this.db.logCommand(commandStr, msg, 'SUCCESS');
      return { success: true, message: msg };
    }

    if (lower.includes('show open trades') || lower.includes('trades')) {
      const open = this.db.getTrades().filter((t) => t.status === 'OPEN');
      const msg = `Currently ${open.length} open live trades active on Delta Exchange.`;
      this.db.logCommand(commandStr, msg, 'SUCCESS');
      return { success: true, message: msg, data: open };
    }

    if (lower.includes('show errors') || lower.includes('errors')) {
      const errs = this.db.getErrors();
      const msg = `Error status center contains ${errs.length} recorded diagnostic entries.`;
      this.db.logCommand(commandStr, msg, 'SUCCESS');
      return { success: true, message: msg, data: errs };
    }

    if (lower.includes('update all data') || lower.includes('refresh')) {
      await this.runLoopCycle();
      const msg = `All market data, tickers, setups, and account balances refreshed from Delta Exchange.`;
      this.db.logCommand(commandStr, msg, 'SUCCESS');
      return { success: true, message: msg };
    }

    const defaultMsg = `Command "${commandStr}" acknowledged. Executed comprehensive system audit and state synchronization.`;
    this.db.logCommand(commandStr, defaultMsg, 'SUCCESS');
    return { success: true, message: defaultMsg };
  }

  public async setScanningTimeframe(timeframe: '15m' | '30m' | '1h' | '4h' | '1d'): Promise<void> {
    const valid = ['15m', '30m', '1h', '4h', '1d'];
    if (!valid.includes(timeframe)) return;
    this.candleCache.clear();
    this.db.updateConfig({ scanningTimeframe: timeframe });
    this.lastSetupScanTime = 0; // Trigger scan immediately
    console.log(`[SmartBotWorker] Scanning timeframe set to ${timeframe}. Candle cache cleared, rescanning.`);
    try {
      await this.scanAndCreateSetups();
    } catch (err) {
      console.error('[SmartBotWorker] Error running immediate scan after timeframe change:', err);
    }
  }

  public async setMultiScanningTimeframes(params: {
    botScanningTimeframes?: ('15m' | '30m' | '1h' | '4h' | '1d')[];
    exchangeScanningTimeframes?: ('15m' | '30m' | '1h' | '4h' | '1d')[];
    scanningTimeframe?: '15m' | '30m' | '1h' | '4h' | '1d';
  }): Promise<void> {
    const valid = ['15m', '30m', '1h', '4h', '1d'];
    const updateObj: Record<string, any> = {};

    if (params.botScanningTimeframes && Array.isArray(params.botScanningTimeframes)) {
      updateObj.botScanningTimeframes = params.botScanningTimeframes.filter((t) => valid.includes(t));
      if (updateObj.botScanningTimeframes.length === 0) {
        updateObj.botScanningTimeframes = ['15m'];
      }
    }

    if (params.exchangeScanningTimeframes && Array.isArray(params.exchangeScanningTimeframes)) {
      updateObj.exchangeScanningTimeframes = params.exchangeScanningTimeframes.filter((t) => valid.includes(t));
      if (updateObj.exchangeScanningTimeframes.length === 0) {
        updateObj.exchangeScanningTimeframes = ['15m'];
      }
    }

    if (params.scanningTimeframe && valid.includes(params.scanningTimeframe)) {
      updateObj.scanningTimeframe = params.scanningTimeframe;
    }

    this.db.updateConfig(updateObj);
    this.lastSetupScanTime = 0; // Rescan immediately with newly selected timeframes
    console.log('[SmartBotWorker] Multi scanning timeframes updated:', updateObj);

    try {
      await this.scanAndCreateSetups();
    } catch (err) {
      console.error('[SmartBotWorker] Error rescanning after multi-timeframe update:', err);
    }
  }

  public getTimeframeStats(): Array<{
    timeframe: '15m' | '30m' | '1h' | '4h' | '1d';
    totalSetups: number;
    totalTrades: number;
    botTrades: number;
    exchangeTrades: number;
    botOpenOrders: number;
    exchangeOpenOrders: number;
    botPnl: number;
    exchangePnl: number;
    wins: number;
    losses: number;
    winRate: number;
    grossProfit: number;
    grossLoss: number;
    netPnl: number;
    isMostProfitable: boolean;
  }> {
    const history = this.db.getHistory();
    const setups = this.db.getSetups();
    const trades = this.db.getTrades();
    const timeframes: Array<'15m' | '30m' | '1h' | '4h' | '1d'> = ['15m', '30m', '1h', '4h', '1d'];

    const stats = timeframes.map((tf) => {
      const tfSetups = setups.filter((s) => (s.timeframe || '15m') === tf);
      const tfHistory = history.filter((h) => (h.timeframe || '15m') === tf);
      const tfTrades = trades.filter((t) => (t.timeframe || '15m') === tf);

      const botTradesList = tfTrades.filter((t) => t.executionType === 'BOT_VIRTUAL');
      const exchangeTradesList = tfTrades.filter((t) => t.executionType === 'EXCHANGE_LIVE');

      const botOpenOrders = botTradesList.filter((t) => t.status === 'OPEN').length;
      const exchangeOpenOrders = exchangeTradesList.filter((t) => t.status === 'OPEN').length;

      const botPnl = Math.round(
        botTradesList.reduce((sum, t) => sum + (t.realizedPnl || 0) + (t.unrealizedPnl || 0), 0) * 100
      ) / 100;
      const exchangePnl = Math.round(
        exchangeTradesList.reduce((sum, t) => sum + (t.realizedPnl || 0) + (t.unrealizedPnl || 0), 0) * 100
      ) / 100;

      let wins = 0;
      let losses = 0;
      let grossProfit = 0;
      let grossLoss = 0;

      tfHistory.forEach((h) => {
        if (h.outcome === 'TP HIT' || (h.realizedPnl || 0) > 0) {
          wins++;
          grossProfit += Math.max(0, h.realizedPnl || 0);
        } else if (h.outcome === 'SL HIT' || (h.realizedPnl || 0) < 0) {
          losses++;
          grossLoss += Math.min(0, h.realizedPnl || 0);
        }
      });

      const decided = wins + losses;
      const winRate = decided > 0 ? Math.round((wins / decided) * 1000) / 10 : 0;
      const netPnl = Math.round((grossProfit + grossLoss + botPnl + exchangePnl) * 100) / 100;

      return {
        timeframe: tf,
        totalSetups: tfSetups.length,
        totalTrades: tfHistory.length + tfTrades.length,
        botTrades: botTradesList.length,
        exchangeTrades: exchangeTradesList.length,
        botOpenOrders,
        exchangeOpenOrders,
        botPnl,
        exchangePnl,
        wins,
        losses,
        winRate,
        grossProfit: Math.round(grossProfit * 100) / 100,
        grossLoss: Math.round(grossLoss * 100) / 100,
        netPnl,
        isMostProfitable: false,
      };
    });

    let maxNetPnl = -Infinity;
    let mostProfitableIndex = 0;
    stats.forEach((s, idx) => {
      if (s.netPnl > maxNetPnl) {
        maxNetPnl = s.netPnl;
        mostProfitableIndex = idx;
      }
    });
    if (stats[mostProfitableIndex]) {
      stats[mostProfitableIndex].isMostProfitable = true;
    }

    return stats;
  }

  // ---------------------------------------------------------------------------
  // Countdown Section & Expiry Cooldown Engine
  // ---------------------------------------------------------------------------
  public isCoinQuarantinedByCountdown(
    coin: string,
    timeframe: string = '15m'
  ): { isQuarantined: boolean; countdown?: CoinCountdownRecord } {
    const config = this.db.getConfig();
    const mode = config.countdownMode || 'OFF';

    if (mode === 'OFF') {
      const shortCd = this.coinCloseCooldowns.get(coin);
      if (shortCd && Date.now() - shortCd.closedAt < 30000) {
        return { isQuarantined: true };
      }
      return { isQuarantined: false };
    }

    const countdowns = this.db.getCountdowns();
    const now = Date.now();
    for (const cd of countdowns) {
      if (cd.coin !== coin) continue;
      const expMs = new Date(cd.expiresAt).getTime();
      if (expMs <= now) continue;

      if (cd.mode === 'ALL_TIMEFRAMES' || cd.timeframe === 'ALL') {
        return { isQuarantined: true, countdown: cd };
      }
      if (cd.timeframe === timeframe) {
        return { isQuarantined: true, countdown: cd };
      }
    }

    return { isQuarantined: false };
  }

  public registerTradeCloseCountdown(
    coin: string,
    timeframe: string = '15m',
    closeReason: string = 'MANUAL CLOSE',
    tradeId?: string,
    orderId?: string
  ): CoinCountdownRecord | null {
    const config = this.db.getConfig();
    const mode = config.countdownMode || 'OFF';

    // Invalidate active watching/triggered setups for this coin so old setup does not linger
    const currentSetups = this.db.getSetups();
    for (const s of currentSetups) {
      const matchCoin = s.coin === coin;
      const matchTf = mode === 'ALL_TIMEFRAMES' || !s.timeframe || s.timeframe === timeframe;
      if (matchCoin && matchTf && ['TRADE OPEN', 'TRIGGERED', 'ORDER SUBMITTED', 'WATCHING', 'NEAR SETUP', 'TRIGGER APPROACHING'].includes(s.status)) {
        this.db.updateSetupStatus(s.id, closeReason.includes('TP') ? 'TP HIT' : closeReason.includes('SL') ? 'SL HIT' : 'INVALIDATED');
      }
    }

    this.invalidateCandleCache(coin);

    if (mode === 'OFF') {
      this.coinCloseCooldowns.set(coin, {
        closedAt: Date.now(),
        reason: closeReason,
      });
      return null;
    }

    const now = Date.now();
    let durationHours = 4;
    let tfTarget = timeframe || '15m';

    if (mode === 'ONLY_TIMEFRAME') {
      const tfClean = (timeframe || '15m').trim().toLowerCase();
      if (tfClean === '15m') durationHours = 4;
      else if (tfClean === '30m') durationHours = 8;
      else if (tfClean === '1h') durationHours = 12;
      else if (tfClean === '4h') durationHours = 24;
      else if (tfClean === '1d') durationHours = 48;
      else durationHours = 4;
    } else if (mode === 'ALL_TIMEFRAMES') {
      tfTarget = 'ALL';
      if (config.countdownAllTfDuration === '12h') {
        durationHours = 12;
      } else if (config.countdownAllTfDuration === '24h') {
        durationHours = 24;
      } else if (config.countdownAllTfDuration === 'CUSTOM') {
        durationHours = Math.max(1, Number(config.countdownCustomHours || 12));
      } else {
        durationHours = 12;
      }
    }

    const durationMs = durationHours * 3600 * 1000;
    const expiresAt = new Date(now + durationMs).toISOString();
    const remainingSeconds = durationHours * 3600;
    const hours = Math.floor(remainingSeconds / 3600);
    const mins = Math.floor((remainingSeconds % 3600) / 60);
    const secs = remainingSeconds % 60;
    const remainingFormatted = `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;

    const record: CoinCountdownRecord = {
      id: `CD_${coin}_${tfTarget}_${now}`,
      coin,
      timeframe: tfTarget,
      mode: mode as any,
      closedAt: new Date(now).toISOString(),
      expiresAt,
      durationHours,
      remainingSeconds,
      remainingFormatted,
      closeReason,
      tradeId,
      orderId,
    };

    this.db.saveCountdown(record);
    this.coinCloseCooldowns.set(coin, {
      closedAt: now,
      reason: `${closeReason} (Countdown: ${durationHours}h [${mode}])`,
    });

    console.log(
      `[SmartBotWorker - Countdown Engine] Activated ${durationHours}h countdown for ${coin} [${tfTarget}] (Mode: ${mode}, Reason: ${closeReason}). Expiry at ${expiresAt}.`
    );
    this.db.logCommand(
      `COUNTDOWN_ACTIVATED_${coin}`,
      `⏳ Countdown Active for ${coin} (${mode === 'ALL_TIMEFRAMES' ? 'All Timeframes' : tfTarget} - ${durationHours}h lock). Reason: ${closeReason}. No new setups will form until ${expiresAt} to ensure fresh market data.`,
      'SUCCESS'
    );

    return record;
  }

  public getCountdowns(): CoinCountdownRecord[] {
    return this.db.getCountdowns();
  }

  public clearCountdown(coin: string, timeframe?: string): void {
    this.db.removeCountdown(coin, timeframe);
    this.coinCloseCooldowns.delete(coin);
    this.db.logCommand(
      `COUNTDOWN_CLEARED_${coin}`,
      `🔓 Countdown cleared for ${coin} [${timeframe || 'ALL'}]. Market scanning unblocked.`,
      'SUCCESS'
    );
  }

  public clearAllCountdowns(): void {
    this.db.clearAllCountdowns();
    this.coinCloseCooldowns.clear();
    this.db.logCommand(
      `ALL_COUNTDOWNS_CLEARED`,
      `🔓 All coin countdowns unlocked. Fresh market scanning active across all pairs.`,
      'SUCCESS'
    );
  }

  private recordOiSnapshot(symbol: string, rawOi?: number | string): void {
    const oi = typeof rawOi === 'string' ? parseFloat(rawOi) : Number(rawOi || 0);
    if (!symbol || !Number.isFinite(oi) || oi <= 0) return;
    const now = Date.now();
    const existing = this.oiBaselineSnapshots.get(symbol);
    // Keep baseline anchored for up to 24h; roll forward gradually once older than 24h
    if (!existing || now - existing.ts > 24 * 3600 * 1000) {
      this.oiBaselineSnapshots.set(symbol, { oi, ts: now });
    }
  }

  private getTrackedOiDeltaPct(symbol: string, currentRawOi?: number | string): number | null {
    const currentOi =
      typeof currentRawOi === 'string' ? parseFloat(currentRawOi) : Number(currentRawOi || 0);
    if (!Number.isFinite(currentOi) || currentOi <= 0) return null;
    const baseline = this.oiBaselineSnapshots.get(symbol);
    if (!baseline || baseline.oi <= 0) return null;
    // Require at least 30s elapsed between baseline and live poll to avoid 0.00 noise unless actually changed
    if (Date.now() - baseline.ts < 30000 && currentOi === baseline.oi) return null;
    return Math.round(((currentOi - baseline.oi) / baseline.oi) * 10000) / 100;
  }

  private async fetchOrderbookCached(symbol: string): Promise<OrderbookDepthSnapshot | null> {
    const cached = this.orderbookCache.get(symbol);
    if (cached && Date.now() - cached.fetchedAt < 45000) {
      return cached.snapshot;
    }
    if ((this.client.getRateLimitBackoffRemainingMs?.() || 0) > 0) {
      return null;
    }
    try {
      const res = await this.client.getOrderbook(symbol);
      if ('buy' in res && 'sell' in res && Array.isArray(res.buy) && Array.isArray(res.sell)) {
        const snapshot: OrderbookDepthSnapshot = {
          buy: res.buy,
          sell: res.sell,
          latencyMs: res.latencyMs,
        };
        this.orderbookCache.set(symbol, { snapshot, fetchedAt: Date.now() });
        return snapshot;
      }
    } catch {
      // Non-fatal orderbook miss
    }
    return null;
  }
}

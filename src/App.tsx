import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Server, Copy, Check } from 'lucide-react';
import { Header } from './components/Header.js';
import { NavigationTabs } from './components/NavigationTabs.js';
import { UnconnectedBanner } from './components/UnconnectedBanner.js';
import { StatusDashboard } from './components/StatusDashboard.js';
import { ExchangeSettings } from './components/ExchangeSettings.js';
import { Future24hScanner } from './components/Future24hScanner.js';
import { OptionChainView } from './components/OptionChainView.js';
import { FutureSetupEngineView } from './components/FutureSetupEngineView.js';
import { SetupHistoryView } from './components/SetupHistoryView.js';
import { ArbitrageView } from './components/ArbitrageView.js';
import { BacktestView } from './components/BacktestView.js';
import { LiveOrdersView } from './components/LiveOrdersView.js';
import { ReportsLearningView } from './components/ReportsLearningView.js';
import { ErrorCenterView } from './components/ErrorCenterView.js';
import { SmartCommandCenter } from './components/SmartCommandCenter.js';
import { SetupWizardModal } from './components/SetupWizardModal.js';
import { CountdownSection } from './components/CountdownSection.js';
import { NotificationToasts, type InAppAlert } from './components/NotificationToasts.js';
import { PriceChangeDistributionView } from './components/PriceChangeDistributionView.js';
import { AITradeForensicsModal } from './components/AITradeForensicsModal.js';
import { deltaWsService, type DeltaLiveTickerTick, type DeltaWsStatus } from './services/deltaWebSocket.js';
import { alertService } from './utils/audioAlert.js';
import type {
  BotStatusState,
  ExchangeConfig,
  DeltaTicker,
  DeltaProduct,
  FutureSetup,
  TradeRecord,
  OptionChainItem,
  ArbitrageSetup,
  HistoricalForensicMove,
  BotErrorRecord,
  BacktestParams,
  BacktestResult,
  SetupHistoryRecord,
  SetupTimeframe,
  PriceChangeDistributionState,
  CoinCountdownRecord,
} from './types/index.js';

const INITIAL_STATUS: BotStatusState = {
  isConnected: false,
  connectionState: 'DISCONNECTED',
  botStatus: 'PAUSED',
  lastPingMs: 0,
  dataFreshnessSeconds: 0,
  totalFuturesCoins: 0,
  totalSetups: 0,
  openSetups: 0,
  triggeredSetups: 0,
  openTrades: 0,
  totalOrders: 0,
  tpHitCount: 0,
  slHitCount: 0,
  runningPnl: 0,
  totalCapital: 10000,
  usedCapital: 0,
  availableCapital: 10000,
  reservedMargin: 0,
  realizedPnl: 0,
  unrealizedPnl: 0,
  dailyPnl: 0,
  activeEnvironment: 'production',
  isReadMode: true,
  autoTradeEnabled: false,
};

const INITIAL_CONFIG: ExchangeConfig = {
  apiKey: '',
  apiSecret: '',
  environment: 'production',
  isConnected: false,
  isReadMode: true,
  autoTradeEnabled: false,
  tradingCapital: 10000,
  capitalLimit: 8000,
  maxDailyLoss: 500,
  maxOpenTrades: 3,
  lotSize: 1,
  minExpectedNetProfitPercent: 2.0,
  minNetEdgePercent: 0.8,
  minRiskReward: 1.8,
  leverageMode: 'MANUAL',
  manualLeverage: 10,
  tradingType: 'FUTURES_ONLY',
  alertOnTpHit: true,
  alertOnSlHit: true,
  alertOnTriggerWarnings: true,
  alertOnApiDisconnect: true,
  notifyOnApproaching: true,
  notifyOnTriggered: true,
  enableSoundAlerts: true,
  enableBrowserPush: false,
};

/**
 * Defensively fetches and parses JSON.
 * Guards against non-JSON and HTML responses (e.g., <!doctype html> during server boot or restart),
 * completely preventing "Unexpected token '<'" JSON parse exceptions.
 */
async function fetchSafeJson<T = any>(input: RequestInfo | URL, init?: RequestInit): Promise<T | null> {
  try {
    const res = await fetch(input, init);
    if (!res.ok) return null;
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      return null;
    }
    const text = await res.text();
    if (!text || text.trim().startsWith('<')) {
      return null;
    }
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

function resolveTradeContractValue(trade: TradeRecord, productsList: DeltaProduct[]): number {
  if (trade.contractValue && trade.contractValue > 0) return trade.contractValue;
  const cleanCoin = trade.coin.replace(/[^A-Z0-9]/g, '');
  const matchedProduct = productsList.find(
    (p) =>
      (trade.productId && p.id === trade.productId) ||
      p.symbol === trade.coin ||
      p.symbol?.replace(/[^A-Z0-9]/g, '') === cleanCoin
  );
  const parsedProdCv = matchedProduct?.contract_value
    ? parseFloat(String(matchedProduct.contract_value))
    : 0;
  if (parsedProdCv > 0) return parsedProdCv;
  if (cleanCoin.startsWith('BTC')) return 0.001;
  if (cleanCoin.startsWith('ETH')) return 0.01;
  if (cleanCoin.startsWith('SOL')) return 0.1;
  return 1;
}

function applyLivePriceToTrade(
  t: TradeRecord,
  livePrice: number,
  productsList: DeltaProduct[]
): TradeRecord {
  if (t.status !== 'OPEN' || !livePrice || livePrice <= 0) return t;

  const isBuy = t.side === 'BUY';
  const fillPrice = t.actualFillPrice || t.entryPrice;
  const contractValue = resolveTradeContractValue(t, productsList);
  const isExchangeTrade = t.executionType === 'EXCHANGE_LIVE' || Boolean(t.isExchange);
  const cleanCoin = t.coin.replace(/[^A-Z0-9]/g, '');
  const matchedProduct = productsList.find(
    (p) =>
      (t.productId && p.id === t.productId) ||
      p.symbol === t.coin ||
      p.symbol?.replace(/[^A-Z0-9]/g, '') === cleanCoin
  );
  const isInverse = Boolean(
    matchedProduct?.underlying_asset?.symbol &&
      matchedProduct?.settling_asset?.symbol &&
      matchedProduct.underlying_asset.symbol === matchedProduct.settling_asset.symbol &&
      !['USD', 'USDT', 'INR'].includes(matchedProduct.settling_asset.symbol.toUpperCase())
  );

  const lev = t.leverage || 10;
  const notional = fillPrice * t.quantity * contractValue;
  const marginAllocated =
    t.margin && t.margin > 0
      ? t.margin
      : t.capitalUsed && t.capitalUsed > 0
      ? t.capitalUsed
      : notional > 0
      ? Math.max(0.001, Math.round((notional / lev) * 10000) / 10000)
      : 100;

  let rawUpl = 0;
  if (fillPrice > 0 && livePrice > 0) {
    if (isInverse) {
      const coinPnl = isBuy
        ? t.quantity * contractValue * (1 / fillPrice - 1 / livePrice)
        : t.quantity * contractValue * (1 / livePrice - 1 / fillPrice);
      rawUpl = coinPnl * livePrice;
    } else {
      const diff = isBuy ? livePrice - fillPrice : fillPrice - livePrice;
      rawUpl = diff * t.quantity * contractValue;
    }
  }

  const unrealizedPnl =
    Math.abs(rawUpl) > 0 && Math.abs(rawUpl) < 1
      ? Math.round(rawUpl * 10000) / 10000
      : Math.round(rawUpl * 100) / 100;

  const pnlPercent =
    marginAllocated > 0
      ? Math.round((rawUpl / marginAllocated) * 10000) / 100
      : fillPrice > 0
      ? Math.round((((isBuy ? livePrice - fillPrice : fillPrice - livePrice) / fillPrice) * 100 * lev) * 100) / 100
      : 0;

  let normalSetupSnapshot = t.normalSetupSnapshot;
  if (t.isSideChangedOrder && normalSetupSnapshot && (normalSetupSnapshot.status || 'OPEN') === 'OPEN') {
    const normDirection = normalSetupSnapshot.direction;
    const normIsBuy = normDirection.includes('BUY') || normDirection === 'BUY/LONG';
    const normEntry = normalSetupSnapshot.entry || fillPrice;
    const normDiff = normIsBuy ? livePrice - normEntry : normEntry - livePrice;
    const rawNormPnl = normDiff * t.quantity * contractValue;
    const normPnl =
      Math.abs(rawNormPnl) > 0 && Math.abs(rawNormPnl) < 1
        ? Math.round(rawNormPnl * 10000) / 10000
        : Math.round(rawNormPnl * 100) / 100;
    const normNotional = normEntry * t.quantity * contractValue;
    const normMargin = marginAllocated > 0 ? marginAllocated : normNotional > 0 ? normNotional / lev : 100;
    const normPnlPct = normMargin > 0 ? Math.round((rawNormPnl / normMargin) * 10000) / 100 : 0;

    normalSetupSnapshot = {
      ...normalSetupSnapshot,
      pnl: normPnl,
      pnlPercent: normPnlPct,
    };
  }

  return {
    ...t,
    currentPrice: livePrice,
    unrealizedPnl,
    pnlPercent,
    margin: isExchangeTrade && t.margin ? t.margin : marginAllocated,
    contractValue,
    normalSetupSnapshot,
  };
}

function mergeTradesWithLiveWs(
  incomingTrades: TradeRecord[],
  prevTrades: TradeRecord[],
  productsList: DeltaProduct[]
): TradeRecord[] {
  const prevById = new Map<string, TradeRecord>();
  for (const p of prevTrades) prevById.set(p.tradeId, p);

  const wsByPid = deltaWsService.getAllTicksByProductId();
  const wsBySym = deltaWsService.getAllTicks();

  return incomingTrades.map((inc) => {
    if (inc.status !== 'OPEN') return inc;

    const cleanCoin = inc.coin.replace(/[^A-Z0-9]/g, '');
    let wsTick =
      (inc.productId ? wsByPid.get(inc.productId) : undefined) ||
      wsBySym.get(inc.coin) ||
      wsBySym.get(cleanCoin);
    if (!wsTick) {
      for (const [sym, tk] of wsBySym.entries()) {
        if (sym.replace(/[^A-Z0-9]/g, '') === cleanCoin) {
          wsTick = tk;
          break;
        }
      }
    }

    const wsPrice = wsTick
      ? wsTick.markPrice > 0
        ? wsTick.markPrice
        : wsTick.close > 0
        ? wsTick.close
        : 0
      : 0;

    if (wsPrice > 0) {
      return applyLivePriceToTrade(inc, wsPrice, productsList);
    }

    const prev = prevById.get(inc.tradeId);
    if (prev && prev.status === 'OPEN' && prev.currentPrice > 0 && inc.currentPrice !== prev.currentPrice) {
      return applyLivePriceToTrade(inc, prev.currentPrice, productsList);
    }

    return inc.currentPrice > 0 ? applyLivePriceToTrade(inc, inc.currentPrice, productsList) : inc;
  });
}

export default function App() {
  const [activeTab, setActiveTab] = useState<string>('status');
  const [isWizardOpen, setIsWizardOpen] = useState(false);

  // Core Data States
  const [status, setStatus] = useState<BotStatusState>(INITIAL_STATUS);
  const [config, setConfig] = useState<ExchangeConfig>(INITIAL_CONFIG);
  const [tickers, setTickers] = useState<DeltaTicker[]>([]);
  const [gainers, setGainers] = useState<DeltaTicker[]>([]);
  const [losers, setLosers] = useState<DeltaTicker[]>([]);
  const [products, setProducts] = useState<DeltaProduct[]>([]);
  const [setups, setSetups] = useState<FutureSetup[]>([]);
  const [trades, setTrades] = useState<TradeRecord[]>([]);
  const [optionItems, setOptionItems] = useState<OptionChainItem[]>([]);
  const [optionFuturesPrice, setOptionFuturesPrice] = useState(0);
  const [optionMeta, setOptionMeta] = useState<{
    priceChange24h?: number;
    pcr?: number;
    maxPainStrike?: number;
    totalCallOi?: number;
    totalPutOi?: number;
  }>({});
  const [selectedUnderlying, setSelectedUnderlying] = useState('BTC');
  const [arbitrageSetups, setArbitrageSetups] = useState<ArbitrageSetup[]>([]);
  const [forensics, setForensics] = useState<HistoricalForensicMove[]>([]);
  const [history, setHistory] = useState<SetupHistoryRecord[]>([]);
  const [errors, setErrors] = useState<BotErrorRecord[]>([]);
  const [commandLogs, setCommandLogs] = useState<any[]>([]);
  const [countdowns, setCountdowns] = useState<CoinCountdownRecord[]>([]);
  const [pcdDistribution, setPcdDistribution] = useState<PriceChangeDistributionState | null>(null);
  const [copiedIp, setCopiedIp] = useState(false);
  const [wsStatus, setWsStatus] = useState<DeltaWsStatus>('DISCONNECTED');
  const [wsLatency, setWsLatency] = useState<number>(0);
  const [activeAIForensicsSetup, setActiveAIForensicsSetup] = useState<FutureSetup | null>(null);

  // In-app alert notifications state
  const [activeAlerts, setActiveAlerts] = useState<InAppAlert[]>([]);

  const addAlert = useCallback((alertData: Omit<InAppAlert, 'id' | 'timestamp'>) => {
    const newAlert: InAppAlert = {
      ...alertData,
      id: `ALERT_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      timestamp: new Date().toISOString(),
    };
    setActiveAlerts((prev) => [newAlert, ...prev.slice(0, 4)]);

    // Auto-dismiss in 8 seconds
    setTimeout(() => {
      setActiveAlerts((prev) => prev.filter((a) => a.id !== newAlert.id));
    }, 8000);
  }, []);

  // Strict alert deduplication tracking refs (ensures triggers, TP/SL, errors alert strictly ONCE)
  const prevTradesStatusRef = useRef<Map<string, string>>(new Map());
  const prevApiConnectedRef = useRef<boolean | null>(null);
  const isDisconnectAlertedRef = useRef<boolean>(false);
  const alertedTriggersRef = useRef<Set<string>>(new Set());
  const alertedTradesRef = useRef<Set<string>>(new Set());
  const alertedErrorsRef = useRef<Set<string>>(new Set());
  const isInitialLoadRef = useRef<boolean>(true);
  const productsRef = useRef<DeltaProduct[]>([]);
  useEffect(() => {
    productsRef.current = products;
  }, [products]);

  // State initialization routine: Triggers a full data synchronization (trades, open positions, history)
  // immediately upon detecting a transition from a 'Disconnected' or 'Offline' state back to 'Connected'.
  const initializeAndSyncOnReconnect = useCallback(async () => {
    try {
      console.log('[State Initialization] Transition detected: Offline/Disconnected -> Connected. Starting full data synchronization...');

      // 1. Trigger server-side reconciliation of trades and positions against Delta Exchange
      try {
        await fetch('/api/trades/reconcile', { method: 'POST' });
      } catch (e) {
        console.warn('Reconcile endpoint call completed with notice:', e);
      }

      // 2. Fetch all critical datasets in parallel
      const [statusData, tradesData, historyData, setupsData, errorsData, cmdData] = await Promise.all([
        fetchSafeJson<BotStatusState>('/api/status'),
        fetchSafeJson<{ trades: TradeRecord[] }>('/api/trades'),
        fetchSafeJson<{ history: SetupHistoryRecord[] }>('/api/history'),
        fetchSafeJson<{ setups: FutureSetup[] }>('/api/setups'),
        fetchSafeJson<{ errors: BotErrorRecord[] }>('/api/errors'),
        fetchSafeJson<{ logs: any[] }>('/api/command-logs'),
      ]);

      if (statusData) {
        setStatus(statusData);
      }
      if (tradesData) {
        const incomingTrades: TradeRecord[] = tradesData.trades || [];
        setTrades((prev) => mergeTradesWithLiveWs(incomingTrades, prev, productsRef.current));
        // Seed status map to prevent duplicate alerts
        incomingTrades.forEach((t) => {
          prevTradesStatusRef.current.set(t.tradeId, t.status);
          if (t.status === 'TP HIT' || t.status === 'SL HIT' || t.status === 'CLOSED') {
            alertedTradesRef.current.add(`${t.tradeId}_${t.status}`);
          }
        });
      }
      if (historyData) {
        setHistory(historyData.history || []);
      }
      if (setupsData) {
        setSetups(setupsData.setups || []);
      }
      if (errorsData) {
        setErrors(errorsData.errors || []);
      }
      if (cmdData) {
        setCommandLogs(cmdData.logs || []);
      }

      // 3. User feedback toast for successful full state sync
      if (!config.muteReconnectAlerts) {
        addAlert({
          type: 'CONNECTED',
          title: '🟢 Delta Exchange Reconnected',
          message: 'Connection restored. Full data synchronization completed (trades, positions, and history updated).',
        });
      }

      isDisconnectAlertedRef.current = false;
    } catch (err) {
      console.warn('[State Initialization] Reconnection sync completed with notice:', err);
    }
  }, [addAlert, config.muteReconnectAlerts]);

  // Fetch bot & connection status
  const fetchStatus = useCallback(async () => {
    try {
      const data = await fetchSafeJson<BotStatusState>('/api/status');
      if (!data) return;
      setStatus(data);

      // Transition from Disconnected/Offline -> Connected
      if (prevApiConnectedRef.current === false && data.isConnected) {
        initializeAndSyncOnReconnect();
      }
      // Transition from Connected -> Disconnected
      else if (prevApiConnectedRef.current === true && !data.isConnected) {
        if (!isDisconnectAlertedRef.current && config.alertOnApiDisconnect !== false) {
          isDisconnectAlertedRef.current = true;
          if (config.enableSoundAlerts !== false) alertService.playApiDisconnectAlert();
          addAlert({
            type: 'DISCONNECT',
            title: '⚠️ Delta Exchange Disconnected',
            message: 'API connectivity dropped or heartbeat timed out. Please check exchange settings.',
          });
          if (config.enableBrowserPush) {
            alertService.sendPushNotification(
              '⚠️ Delta API Disconnected',
              'API connectivity dropped or heartbeat timed out. Check exchange settings.'
            );
          }
        }
      } else if (data.isConnected) {
        isDisconnectAlertedRef.current = false;
      }

      prevApiConnectedRef.current = data.isConnected;
    } catch {
      // Ignored
    }
  }, [config.alertOnApiDisconnect, config.enableSoundAlerts, config.enableBrowserPush, addAlert, initializeAndSyncOnReconnect]);

  // Fetch exchange config
  const fetchConfig = useCallback(async () => {
    try {
      const data = await fetchSafeJson<ExchangeConfig>('/api/config');
      if (!data) return;
      setConfig(data);
      if (!data.apiKey && !data.isConnected) {
        setIsWizardOpen(true);
      }
    } catch {
      // Ignored
    }
  }, []);

  // Fetch live market data (Tickers, Setups, Trades, etc.)
  const fetchMarketData = useCallback(async () => {
    try {
      // Tickers
      const tData = await fetchSafeJson<{ tickers: DeltaTicker[]; gainers: DeltaTicker[]; losers: DeltaTicker[] }>('/api/tickers');
      if (tData) {
        setTickers(tData.tickers || []);
        setGainers(tData.gainers || []);
        setLosers(tData.losers || []);
      }

      // Price Change Distribution (PCD) Market Breadth
      const pcdData = await fetchSafeJson<{ success: boolean; distribution: PriceChangeDistributionState }>('/api/price-change-distribution');
      if (pcdData && pcdData.distribution) {
        setPcdDistribution(pcdData.distribution);
      }

      // Products
      const pData = await fetchSafeJson<{ products: DeltaProduct[] }>('/api/products');
      if (pData) {
        setProducts(pData.products || []);
      }

      // Setups: deduplicate by coin and update with live price from Delta Exchange
      const sData = await fetchSafeJson<{ setups: FutureSetup[] }>('/api/setups');
      if (sData) {
        const incoming: FutureSetup[] = sData.setups || [];

        // Check for genuine coin trigger from backend bot (Strictly ONCE per coin/setup)
        incoming.forEach((s) => {
          if (
            (s.status === 'TRIGGERED' || s.hasTriggeredOnce || s.status === 'TRADE OPEN') &&
            config.notifyOnTriggered !== false &&
            !config.muteTriggerAlerts
          ) {
            const triggerKey = `${s.id || s.coin}_${s.entryPrice}_TRIGGERED`;
            if (!isInitialLoadRef.current && !alertedTriggersRef.current.has(triggerKey)) {
              alertedTriggersRef.current.add(triggerKey);
              const isVirtual = s.executionMode === 'BOT_SIMULATED' || s.executionMode !== 'EXCHANGE';
              const sourceLabel: 'EXCHANGE LIVE' | 'BOT VIRTUAL' = isVirtual ? 'BOT VIRTUAL' : 'EXCHANGE LIVE';

              if (config.enableSoundAlerts !== false) alertService.playTriggeredAlert();
              addAlert({
                type: 'TRIGGERED',
                title: `⚡ Entry Triggered: ${s.coin}!`,
                message: `${s.coin} reached entry price $${s.entryPrice} [${s.direction}]. Order executed on ${sourceLabel}!`,
                coin: s.coin,
                source: sourceLabel,
                entryPrice: s.entryPrice,
                direction: s.direction,
              });
              if (config.enableBrowserPush) {
                alertService.sendPushNotification(
                  `⚡ Entry Triggered: ${s.coin} [${sourceLabel}]`,
                  `${s.coin} triggered entry price $${s.entryPrice}! Order placed on ${sourceLabel}.`
                );
              }
            } else if (isInitialLoadRef.current) {
              alertedTriggersRef.current.add(triggerKey);
            }
          }
        });

        setSetups((prev) => {
          // Deduplicate incoming by coin + timeframe so multi-timeframe setups are preserved
          const seenKeys = new Set<string>();
          const dedupedIncoming: FutureSetup[] = [];
          for (const inc of incoming) {
            const tfKey = `${inc.coin}_${inc.timeframe || '15m'}`;
            if (!inc.coin || seenKeys.has(tfKey)) continue;
            seenKeys.add(tfKey);
            dedupedIncoming.push(inc);
          }

          return dedupedIncoming.map((inc) => {
            const existing = prev.find(
              (p) =>
                p.id === inc.id ||
                (p.coin === inc.coin && (p.timeframe || '15m') === (inc.timeframe || '15m'))
            );
            // Always prefer the freshest live price from the incoming Delta Exchange feed or WebSocket
            const livePrice =
              inc.currentPrice && inc.currentPrice > 0
                ? inc.currentPrice
                : existing?.currentPrice && existing.currentPrice > 0
                ? existing.currentPrice
                : inc.entryPrice;

            const lockedPrice = inc.entryPrice ?? inc.triggerPrice;
            const isLong = inc.direction.includes('BUY') || inc.direction.includes('LONG');
            const remainingDistance = isLong
              ? Math.max(0, lockedPrice - livePrice)
              : Math.max(0, livePrice - lockedPrice);
            const distancePercent =
              lockedPrice > 0 ? (Math.abs(lockedPrice - livePrice) / lockedPrice) * 100 : 0;

            return {
              ...inc,
              currentPrice: livePrice,
              distanceToTrigger: Math.round(remainingDistance * 100000) / 100000,
              distanceToTriggerPercent: Math.round(distancePercent * 1000) / 1000,
            };
          });
        });
      }

      // Trades
      const trData = await fetchSafeJson<{ trades: TradeRecord[] }>('/api/trades');
      if (trData) {
        const incomingTrades: TradeRecord[] = trData.trades || [];

        // Check for TP/SL alerts with precise coin name, order source (Bot vs Exchange), and financial details
        // Strictly ONCE per trade lifecycle
        incomingTrades.forEach((t) => {
          const oldStatus = prevTradesStatusRef.current.get(t.tradeId);
          const tradeAlertKey = `${t.tradeId}_${t.status}`;

          if (
            !isInitialLoadRef.current &&
            oldStatus &&
            oldStatus !== t.status &&
            !alertedTradesRef.current.has(tradeAlertKey)
          ) {
            const isVirtual = t.executionType === 'BOT_VIRTUAL' || String(t.orderId || '').startsWith('BOT_VIRTUAL');
            const sourceLabel: 'EXCHANGE LIVE' | 'BOT VIRTUAL' = isVirtual ? 'BOT VIRTUAL' : 'EXCHANGE LIVE';

            if (t.status === 'TP HIT' && config.alertOnTpHit !== false && !config.muteTpHitAlerts) {
              alertedTradesRef.current.add(tradeAlertKey);
              if (config.enableSoundAlerts !== false) alertService.playTpHitAlert();
              addAlert({
                type: 'TP_HIT',
                title: `🎯 1:5 Take-Profit Hit: ${t.coin}!`,
                message: `Target achieved at $${t.exitPrice || t.tp}! Realized Profit: +$${(t.realizedPnl || 0).toFixed(2)} (${t.pnlPercent || 0}%). Routed via ${sourceLabel}.`,
                coin: t.coin,
                source: sourceLabel,
                pnl: t.realizedPnl,
                pnlPercent: t.pnlPercent,
                exitPrice: t.exitPrice || t.tp,
                direction: t.side === 'BUY' ? 'BUY/LONG' : 'SELL/SHORT',
              });
              if (config.enableBrowserPush) {
                alertService.sendPushNotification(
                  `🎯 1:5 TP Hit: ${t.coin}! [${sourceLabel}]`,
                  `Take Profit target hit at $${t.exitPrice || t.tp}! Realized PnL: +$${(t.realizedPnl || 0).toFixed(2)}`
                );
              }
            } else if (t.status === 'SL HIT' && config.alertOnSlHit !== false && !config.muteSlHitAlerts) {
              alertedTradesRef.current.add(tradeAlertKey);
              if (config.enableSoundAlerts !== false) alertService.playSlHitAlert();
              addAlert({
                type: 'SL_HIT',
                title: `🛡️ Stop-Loss Hit: ${t.coin}`,
                message: `Position closed at SL $${t.exitPrice || t.sl}. Risk guard protected capital. Loss: -$${Math.abs(t.realizedPnl || 0).toFixed(2)} (${t.pnlPercent || 0}%). Routed via ${sourceLabel}.`,
                coin: t.coin,
                source: sourceLabel,
                pnl: t.realizedPnl,
                pnlPercent: t.pnlPercent,
                exitPrice: t.exitPrice || t.sl,
                direction: t.side === 'BUY' ? 'BUY/LONG' : 'SELL/SHORT',
              });
              if (config.enableBrowserPush) {
                alertService.sendPushNotification(
                  `🛡️ Stop Loss Hit: ${t.coin} [${sourceLabel}]`,
                  `Position closed at SL $${t.exitPrice || t.sl}. Risk guard protected capital.`
                );
              }
            }
          } else if (
            isInitialLoadRef.current &&
            (t.status === 'TP HIT' || t.status === 'SL HIT' || t.status === 'CLOSED')
          ) {
            alertedTradesRef.current.add(tradeAlertKey);
          }

          prevTradesStatusRef.current.set(t.tradeId, t.status);
        });

        setTrades((prev) => mergeTradesWithLiveWs(incomingTrades, prev, productsRef.current));
      }

      // Option Chain
      const optData = await fetchSafeJson<{
        items: OptionChainItem[];
        futuresPrice: number;
        priceChange24h?: number;
        pcr?: number;
        maxPainStrike?: number;
        totalCallOi?: number;
        totalPutOi?: number;
      }>(`/api/option-chain?underlying=${selectedUnderlying}`);
      if (optData) {
        setOptionItems(optData.items || []);
        setOptionFuturesPrice(optData.futuresPrice || 0);
        setOptionMeta({
          priceChange24h: optData.priceChange24h,
          pcr: optData.pcr,
          maxPainStrike: optData.maxPainStrike,
          totalCallOi: optData.totalCallOi,
          totalPutOi: optData.totalPutOi,
        });
      }

      // Arbitrage
      const arbData = await fetchSafeJson<{ setups: ArbitrageSetup[] }>('/api/arbitrage');
      if (arbData) {
        setArbitrageSetups(arbData.setups || []);
      }

      // Forensics
      const fData = await fetchSafeJson<{ forensics: HistoricalForensicMove[] }>('/api/forensics');
      if (fData) {
        setForensics(fData.forensics || []);
      }

      // Trade & Setup History
      const hData = await fetchSafeJson<{ history: SetupHistoryRecord[] }>('/api/history');
      if (hData) {
        setHistory(hData.history || []);
      }

      // Errors: Alert strictly ONCE per unique error ID with synchronized sound
      const errData = await fetchSafeJson<{ errors: BotErrorRecord[] }>('/api/errors');
      if (errData) {
        const incomingErrors: BotErrorRecord[] = errData.errors || [];
        incomingErrors.forEach((err) => {
          if (
            !isInitialLoadRef.current &&
            (err.severity === 'ERROR' || err.severity === 'CRITICAL') &&
            !alertedErrorsRef.current.has(err.errorId)
          ) {
            alertedErrorsRef.current.add(err.errorId);
            if (config.alertOnApiDisconnect !== false && config.enableSoundAlerts !== false) {
              alertService.playApiDisconnectAlert();
            }
            addAlert({
              type: 'ERROR',
              title: `⚠️ Bot Error: ${err.module || 'Exchange API'}`,
              message: err.errorMessage || err.systemMessage || 'An unexpected error occurred.',
              coin: err.coin,
            });
          } else if (isInitialLoadRef.current) {
            alertedErrorsRef.current.add(err.errorId);
          }
        });
        setErrors(incomingErrors);
      }

      // Mark initial load complete so only subsequent events trigger notifications
      isInitialLoadRef.current = false;

      // Command Logs
      const cmdData = await fetchSafeJson<{ logs: any[] }>('/api/command-logs');
      if (cmdData) {
        setCommandLogs(cmdData.logs || []);
      }

      // Countdowns & Cooldown Expiry Engine
      const cdData = await fetchSafeJson<{ countdowns: CoinCountdownRecord[] }>('/api/countdowns');
      if (cdData && Array.isArray(cdData.countdowns)) {
        setCountdowns(cdData.countdowns);
      }
    } catch {
      // Ignored - safely prevents console error spam during restarts
    }
  }, [selectedUnderlying, config.alertOnApiDisconnect, config.alertOnSlHit, config.alertOnTpHit, config.enableBrowserPush, config.enableSoundAlerts, config.muteReconnectAlerts, config.muteSlHitAlerts, config.muteTpHitAlerts, config.muteTriggerAlerts, config.notifyOnTriggered, addAlert]);

  // Initial load
  useEffect(() => {
    fetchConfig();
    fetchStatus();
    fetchMarketData();
  }, [fetchConfig, fetchStatus, fetchMarketData]);

  // Periodic continuous polling
  useEffect(() => {
    const statusInterval = setInterval(fetchStatus, 3000);
    const dataInterval = setInterval(fetchMarketData, 4000);
    return () => {
      clearInterval(statusInterval);
      clearInterval(dataInterval);
    };
  }, [fetchStatus, fetchMarketData]);

  // Pending ticks map for frame-aligned micro-batching
  const pendingTicksRef = useRef<Map<string, DeltaLiveTickerTick>>(new Map());
  const tickAnimationRef = useRef<number | null>(null);

  // Dedicated WebSocket listener for Delta Exchange market data
  // Directly maps price state updates to unique instrument ID (productId) & symbol,
  // micro-batching via requestAnimationFrame to eliminate latency and state-tree re-rendering.
  useEffect(() => {
    deltaWsService.setEnvironment(config.environment || 'production');
    deltaWsService.connect();

    const unsubStatus = deltaWsService.subscribeToStatus((s, lat) => {
      setWsStatus(s);
      setWsLatency(lat);
    });

    const unsubTicks = deltaWsService.subscribeToTicks((tick: DeltaLiveTickerTick) => {
      // Mark price represents the continuous, real-time live valuation on Delta Exchange
      const livePrice = tick.markPrice > 0 ? tick.markPrice : (tick.close > 0 ? tick.close : 0);
      if (!livePrice || livePrice <= 0) return;

      // Index incoming tick by unique instrument key
      const key = tick.productId ? `pid_${tick.productId}` : `sym_${tick.symbol}`;
      pendingTicksRef.current.set(key, tick);

      // Micro-batch via requestAnimationFrame to prevent re-rendering the entire state tree on every packet
      if (tickAnimationRef.current === null) {
        tickAnimationRef.current = requestAnimationFrame(() => {
          tickAnimationRef.current = null;
          const ticks: DeltaLiveTickerTick[] = Array.from(pendingTicksRef.current.values());
          pendingTicksRef.current.clear();
          if (ticks.length === 0) return;

          // Direct O(1) maps by productId and symbol
          const ticksByProductId = new Map<number, DeltaLiveTickerTick>();
          const ticksBySymbol = new Map<string, DeltaLiveTickerTick>();
          for (const t of ticks) {
            if (t.productId) ticksByProductId.set(t.productId, t);
            if (t.symbol) {
              ticksBySymbol.set(t.symbol, t);
              ticksBySymbol.set(t.symbol.replace(/[^A-Z0-9]/g, ''), t);
            }
          }

          // 1. Direct instrument ID map update for setups
          setSetups((prevSetups) => {
            let changed = false;
            const updated = prevSetups.map((s) => {
              const matchedTick =
                (s.productId ? ticksByProductId.get(s.productId) : undefined) ||
                ticksBySymbol.get(s.coin) ||
                ticksBySymbol.get(s.coin.replace(/[^A-Z0-9]/g, ''));
              if (!matchedTick) return s;

              const tickLivePrice =
                matchedTick.markPrice > 0
                  ? matchedTick.markPrice
                  : matchedTick.close > 0
                  ? matchedTick.close
                  : 0;
              if (!tickLivePrice || tickLivePrice <= 0 || s.currentPrice === tickLivePrice) return s;

              changed = true;
              const lockedPrice = s.entryPrice ?? s.triggerPrice;
              const isLong = s.direction.includes('BUY') || s.direction.includes('LONG');

              const remainingDistance = isLong
                ? Math.max(0, lockedPrice - tickLivePrice)
                : Math.max(0, tickLivePrice - lockedPrice);

              const distancePercent =
                lockedPrice > 0 ? (Math.abs(lockedPrice - tickLivePrice) / lockedPrice) * 100 : 0;
              const roundedDistancePercent = Math.round(distancePercent * 1000) / 1000;

              let newStatus = s.status;
              if (['WATCHING', 'NEAR SETUP', 'TRIGGER APPROACHING'].includes(s.status)) {
                if (roundedDistancePercent <= 0.35) {
                  newStatus = 'TRIGGER APPROACHING';
                } else if (roundedDistancePercent <= 1.5) {
                  newStatus = 'NEAR SETUP';
                } else {
                  newStatus = 'WATCHING';
                }
              }

              return {
                ...s,
                currentPrice: tickLivePrice,
                distanceToTrigger: Math.round(remainingDistance * 10000) / 10000,
                distanceToTriggerPercent: roundedDistancePercent,
                status: newStatus,
              };
            });

            return changed ? updated : prevSetups;
          });

          // 2. Direct instrument ID map update for tickers in Future24hScanner
          setTickers((prev) => {
            let tickerChanged = false;
            const copy = prev.map((t) => {
              const matchedTick =
                (t.product_id ? ticksByProductId.get(t.product_id) : undefined) ||
                ticksBySymbol.get(t.symbol) ||
                ticksBySymbol.get(t.symbol.replace(/[^A-Z0-9]/g, ''));
              if (!matchedTick) return t;
              if (t.mark_price === matchedTick.markPrice && t.close === matchedTick.close) return t;

              tickerChanged = true;
              return {
                ...t,
                close: matchedTick.close,
                mark_price: matchedTick.markPrice,
                price_change_percent_24h: matchedTick.change24h,
                high: matchedTick.high || t.high,
                low: matchedTick.low || t.low,
                turnover: matchedTick.turnoverUsd || t.turnover,
              };
            });
            return tickerChanged ? copy : prev;
          });

          // 3. Direct real-time WebSocket sync for Live Orders & Positions (millisecond precision)
          setTrades((prevTrades) => {
            let tradesChanged = false;
            const currentProducts = productsRef.current;
            const updated = prevTrades.map((t) => {
              if (t.status !== 'OPEN') return t;

              const cleanCoin = t.coin.replace(/[^A-Z0-9]/g, '');
              const matchedTick =
                (t.productId ? ticksByProductId.get(t.productId) : undefined) ||
                ticksBySymbol.get(t.coin) ||
                ticksBySymbol.get(cleanCoin) ||
                ticksBySymbol.get(`C-${t.coin}`) ||
                ticksBySymbol.get(`${t.coin}USD`) ||
                ticksBySymbol.get(`${t.coin}USDT`);

              if (!matchedTick) return t;

              const tickLivePrice =
                matchedTick.markPrice > 0
                  ? matchedTick.markPrice
                  : matchedTick.close > 0
                  ? matchedTick.close
                  : 0;

              if (!tickLivePrice || tickLivePrice <= 0) return t;

              const nextTrade = applyLivePriceToTrade(t, tickLivePrice, currentProducts);
              const snapChanged =
                nextTrade.normalSetupSnapshot?.pnl !== t.normalSetupSnapshot?.pnl ||
                nextTrade.normalSetupSnapshot?.pnlPercent !== t.normalSetupSnapshot?.pnlPercent;
              if (
                nextTrade.currentPrice === t.currentPrice &&
                nextTrade.unrealizedPnl === t.unrealizedPnl &&
                nextTrade.pnlPercent === t.pnlPercent &&
                !snapChanged
              ) {
                return t;
              }

              tradesChanged = true;
              return nextTrade;
            });

            return tradesChanged ? updated : prevTrades;
          });

          // 4. Update livePrice in history records matching incoming symbol
          setHistory((prevHistory) => {
            let histChanged = false;
            const updated = prevHistory.map((h) => {
              const matchedTick =
                ticksBySymbol.get(h.coin) ||
                ticksBySymbol.get(h.coin.replace(/[^A-Z0-9]/g, ''));
              if (!matchedTick) return h;

              const tickLivePrice =
                matchedTick.markPrice > 0
                  ? matchedTick.markPrice
                  : matchedTick.close > 0
                  ? matchedTick.close
                  : 0;

              if (!tickLivePrice || tickLivePrice <= 0 || h.livePrice === tickLivePrice) return h;

              histChanged = true;
              return {
                ...h,
                livePrice: tickLivePrice,
              };
            });

            return histChanged ? updated : prevHistory;
          });
        });
      }
    });

    return () => {
      unsubStatus();
      unsubTicks();
      if (tickAnimationRef.current !== null) {
        cancelAnimationFrame(tickAnimationRef.current);
        tickAnimationRef.current = null;
      }
    };
  }, [config.environment]);

  // Handle configuration updates with strict backend persistence confirmation
  const handleSaveConfig = async (
    updated: Partial<ExchangeConfig>
  ): Promise<{ success: boolean; error?: string; config?: ExchangeConfig; pcdDistribution?: PriceChangeDistributionState }> => {
    try {
      const res = await fetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updated),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        if (data.config) setConfig(data.config);
        if (data.pcdDistribution) setPcdDistribution(data.pcdDistribution);
        await fetchStatus();
        await fetchMarketData();
        return { success: true, config: data.config, pcdDistribution: data.pcdDistribution };
      }
      return { success: false, error: data?.error || `Server rejected settings (${res.status})` };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Network error while saving settings' };
    }
  };

  // Immediate PCD Settings Apply + Fresh Recalculation + Setup Re-scan
  const handleApplyPcdSettings = async (
    updates: Partial<ExchangeConfig> & { forceRefresh?: boolean }
  ): Promise<{ success: boolean; error?: string; distribution?: PriceChangeDistributionState }> => {
    try {
      const res = await fetch('/api/pcd/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updates),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        if (data.config) setConfig(data.config);
        if (data.distribution) setPcdDistribution(data.distribution);
        if (Array.isArray(data.setups)) setSetups(data.setups);
        await fetchStatus();
        return { success: true, distribution: data.distribution };
      }
      return { success: false, error: data?.error || `Failed to apply PCD settings (${res.status})` };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Network error applying PCD settings' };
    }
  };

  // Test connection to Delta
  const handleTestConnection = async (creds?: {
    apiKey: string;
    apiSecret: string;
    environment: string;
  }) => {
    const res = await fetch('/api/test-connection', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(creds || {}),
    });
    const data = await res.json();
    await fetchConfig();
    await fetchStatus();
    if (data.success) {
      fetchMarketData();
    }
    return data;
  };

  // Disconnect
  const handleDisconnect = async () => {
    await fetch('/api/disconnect', { method: 'POST' });
    await fetchConfig();
    await fetchStatus();
  };

  // Delete credentials
  const handleDeleteCredentials = async () => {
    await fetch('/api/delete-credentials', { method: 'POST' });
    await fetchConfig();
    await fetchStatus();
  };

  // Bot Action (start, pause, resume, halt)
  const handleToggleBot = async (action: 'start' | 'pause' | 'resume' | 'halt') => {
    const res = await fetch('/api/bot/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action }),
    });
    if (res.ok) {
      const data = await res.json();
      setStatus(data.status);
    }
  };

  // Execute setup trade manually
  const handleExecuteSetup = async (setupId: string, executionPreference?: 'EXCHANGE' | 'BOT') => {
    const res = await fetch('/api/setups/execute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ setupId, executionPreference }),
    });
    const data = await res.json();
    if (!data.success && data.error) {
      addAlert({
        title: 'Execution Blocked',
        message: data.error,
        type: 'ERROR',
      });
    } else {
      addAlert({
        title: executionPreference === 'BOT' ? 'Bot Virtual Order Triggered' : 'Exchange Order Triggered',
        message: `Order for setup ${setupId} processed successfully.`,
        type: 'SUCCESS',
      });
    }
    await fetchMarketData();
    await fetchStatus();
  };

  const handleClearCountdown = async (coin: string, timeframe?: string) => {
    try {
      const res = await fetch('/api/countdowns/clear', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ coin, timeframe }),
      });
      if (res.ok) {
        const data = await res.json();
        setCountdowns(data.countdowns || []);
        addAlert({
          type: 'INFO',
          title: 'Countdown Unlocked',
          message: `Quarantine removed for ${coin} [${timeframe || 'ALL'}]. Market scanning active.`,
        });
      }
    } catch (e: any) {
      console.warn('Error clearing countdown:', e);
    }
  };

  const handleClearAllCountdowns = async () => {
    try {
      const res = await fetch('/api/countdowns/clear-all', {
        method: 'POST',
      });
      if (res.ok) {
        setCountdowns([]);
        addAlert({
          type: 'INFO',
          title: 'All Countdowns Cleared',
          message: 'All coin countdowns have been unlocked successfully.',
        });
      }
    } catch (e: any) {
      console.warn('Error clearing all countdowns:', e);
    }
  };

  // Change bot scanning timeframe (15m, 30m, 1h, 4h, 1d) and trigger dynamic scan
  const handleTimeframeChange = async (newTimeframe: SetupTimeframe) => {
    try {
      const res = await fetch('/api/timeframe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ timeframe: newTimeframe }),
      });
      if (res.ok) {
        const data = await res.json();
        if (data.setups) {
          setSetups(data.setups);
        }
        await fetchConfig();
        await fetchStatus();
        await fetchMarketData();
      }
    } catch (err) {
      console.error('Error changing scanning timeframe:', err);
    }
  };

  // Multi-timeframe configuration handler for Bot and Exchange
  const handleMultiTimeframeChange = async (params: {
    botScanningTimeframes?: SetupTimeframe[];
    exchangeScanningTimeframes?: SetupTimeframe[];
    scanningTimeframe?: SetupTimeframe;
  }) => {
    try {
      const res = await fetch('/api/timeframe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
      });
      if (res.ok) {
        const data = await res.json();
        if (data.setups) {
          setSetups(data.setups);
        }
        await fetchConfig();
        await fetchStatus();
        await fetchMarketData();
      }
    } catch (err) {
      console.error('Error updating multi-timeframes:', err);
    }
  };

  // Update TP/SL on live order
  const handleUpdateTpSl = async (tradeId: string, newTp?: number, newSl?: number) => {
    const res = await fetch('/api/trades/update-tpsl', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tradeId, tp: newTp, sl: newSl }),
    });
    const data = await res.json();
    if (data.success) {
      await fetchMarketData();
      return { success: true };
    }
    return { success: false, error: data.error };
  };

  // Close live order immediately at market price on Delta Exchange (Full position or partial lot)
  const handleCloseTrade = async (tradeId: string, closeQuantity?: number, reason?: string) => {
    try {
      const res = await fetch('/api/trades/close', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tradeId, closeQuantity, reason }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        await fetchMarketData();
        await fetchStatus();
        return { success: true, isPartial: data.isPartial, trade: data.trade };
      }
      return { success: false, error: data.error || 'Failed to close order' };
    } catch (err: any) {
      return { success: false, error: err.message || 'Network error while closing trade' };
    }
  };

  // Bulk close all open orders at market price (Both Exchange Live and Bot orders)
  const handleCloseAllTrades = async (filter?: 'ALL' | 'BOT_VIRTUAL' | 'EXCHANGE_LIVE') => {
    try {
      const res = await fetch('/api/trades/close-all', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filter: filter || 'ALL' }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        await fetchMarketData();
        await fetchStatus();
        return {
          success: true,
          totalClosed: data.totalClosed,
          exchangeClosed: data.exchangeClosed,
          botClosed: data.botClosed,
          failed: data.failed,
        };
      }
      return { success: false, error: data.error || 'Failed to close orders' };
    } catch (err: any) {
      return { success: false, error: err.message || 'Network error during bulk close' };
    }
  };

  // Update Auto Close Order on Exchange Settings
  const handleUpdateAutoCloseSettings = async (newSettings: {
    enabled?: boolean;
    profitPnlPercent?: number | null;
    lossPnlPercent?: number | null;
    lotMode?: 'ALL' | 'CUSTOM';
    lotSize?: number;
  }) => {
    try {
      const res = await fetch('/api/trades/auto-close-settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(newSettings),
      });
      const data = await res.json();
      if (res.ok && data.success && data.config) {
        setConfig(data.config);
        if (Array.isArray(data.trades)) {
          setTrades(data.trades);
        }
        await fetchStatus();
        addAlert({
          type: 'TRIGGER',
          title: 'Auto Close Settings Updated',
          message: data.config.autoCloseOnExchangeEnabled
            ? `Active on Exchange: TP +${data.config.autoCloseProfitPnlPercent ?? 'OFF'}%, SL -${data.config.autoCloseLossPnlPercent ?? 'OFF'}% (${data.config.autoCloseLotMode === 'ALL' ? 'All Lots' : `${data.config.autoCloseLotSize} Lots`})`
            : 'Auto Close on Delta Exchange is currently DISABLED (Normal Mode)',
        });
        return { success: true };
      }
      return { success: false, error: data.error || 'Failed to update auto close settings' };
    } catch (err: any) {
      return { success: false, error: err.message || 'Network error' };
    }
  };

  // Manual Live Sync with Delta Exchange (positions, fills, PnL, open TP/SL brackets)
  const handleSyncTrades = async () => {
    try {
      const res = await fetch('/api/trades/sync', { method: 'POST' });
      const data = await res.json();
      if (Array.isArray(data.trades)) {
        setTrades(data.trades);
      }
      if (data.status) {
        setStatus(data.status);
      }
      if (res.ok && data.success) {
        await fetchMarketData();
        return { success: true };
      }
      return { success: false, error: data.error || 'Live sync failed' };
    } catch (err: any) {
      return { success: false, error: err.message || 'Network error during live sync' };
    }
  };

  // Run Backtest
  const handleRunBacktest = async (params: BacktestParams): Promise<BacktestResult> => {
    const res = await fetch('/api/backtest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
    return res.json();
  };

  // Clear errors
  const handleClearErrors = async () => {
    await fetch('/api/errors/clear', { method: 'POST' });
    setErrors([]);
  };

  // Clear trade & setup history (1-click clears both History and Status Dashboard execution records)
  const handleClearHistory = async () => {
    try {
      const res = await fetch('/api/history/clear', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ includeOpen: false }),
      });
      if (res.ok) {
        const data = await res.json();
        setHistory(data.history || []);
        if (data.trades) {
          setTrades(data.trades);
        } else {
          await fetchMarketData();
        }
        await fetchStatus();
      }
    } catch (e) {
      console.error('Failed to clear history:', e);
    }
  };

  // 1-Click Clear Trades (Filtered by date or closed only)
  const handleClearTrades = async (options?: { date?: string; status?: 'ALL' | 'CLOSED_ONLY' }) => {
    try {
      const res = await fetch('/api/trades/clear', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(options || {}),
      });
      const data = await res.json();
      if (res.ok) {
        setTrades(data.trades || []);
        return { success: true, removed: data.removed };
      }
      return { success: false, error: data.error || 'Failed to clear trades' };
    } catch (e: any) {
      return { success: false, error: e.message || 'Error clearing trades' };
    }
  };

  // 1-Click Clear Day Records (Removes trades and history for that date)
  const handleClearDay = async (date: string) => {
    try {
      const res = await fetch('/api/trades/clear-day', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date }),
      });
      const data = await res.json();
      if (res.ok) {
        setTrades(data.trades || []);
        if (data.history) setHistory(data.history);
        return { success: true, removedTrades: data.removedTrades, removedHistory: data.removedHistory };
      }
      return { success: false, error: data.error || 'Failed to clear day records' };
    } catch (e: any) {
      return { success: false, error: e.message || 'Error clearing day records' };
    }
  };

  // 1-Click Clear All Trades & Day History
  const handleClearAllTrades = async (options?: { onlyClosed?: boolean }) => {
    try {
      const res = await fetch('/api/trades/clear-all', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(options || {}),
      });
      const data = await res.json();
      if (res.ok) {
        setTrades(data.trades || []);
        if (data.history) setHistory(data.history);
        return { success: true, removedTrades: data.removedTrades, removedHistory: data.removedHistory };
      }
      return { success: false, error: data.error || 'Failed to clear all orders' };
    } catch (e: any) {
      return { success: false, error: e.message || 'Error clearing all orders' };
    }
  };

  // Execute command
  const handleExecuteCommand = async (cmd: string) => {
    const res = await fetch('/api/command', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: cmd }),
    });
    const data = await res.json();
    await fetchMarketData();
    return data;
  };

  return (
    <div className="min-h-screen bg-[#080b11] text-zinc-100 flex flex-col font-sans selection:bg-emerald-500 selection:text-black">
      {/* Dynamic Floating In-App Alerts (Triggered, TP/SL Hits, Disconnect, Errors) */}
      <NotificationToasts
        alerts={activeAlerts}
        onDismiss={(id) => setActiveAlerts((prev) => prev.filter((a) => a.id !== id))}
        onClearAll={() => setActiveAlerts([])}
        config={config}
        onUpdateConfig={handleSaveConfig}
      />

      {/* 1. Global Navigation Header */}
      <Header
        status={status}
        config={config}
        onOpenSettings={() => setActiveTab('settings')}
        onOpenCommandCenter={() => setActiveTab('command')}
        onToggleBot={handleToggleBot}
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        wsStatus={wsStatus}
        wsLatency={wsLatency}
      />

      {/* 2. Navigation Tabs Bar */}
      <NavigationTabs
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        errorCount={errors.length}
        historyCount={history.length}
        openSetupsCount={setups.filter((s) => ['WATCHING', 'NEAR SETUP', 'TRIGGER APPROACHING'].includes(s.status)).length}
        openOrdersCount={trades.filter((t) => t.status === 'OPEN').length}
        countdownCount={countdowns.length}
      />

      {/* 3. Main Workspace Content */}
      <main className="flex-1 max-w-7xl w-full mx-auto p-4 sm:p-6">
        {/* Market Data Live / Account Connection Notice Bar */}
        {!status.isConnected && activeTab !== 'settings' && (
          <div className="mb-5 bg-gradient-to-r from-[#101622] via-[#121c2e] to-[#101622] border border-blue-500/30 rounded-xl p-3.5 sm:p-4 flex flex-col md:flex-row items-start md:items-center justify-between gap-3 shadow-lg font-mono text-xs">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
                <span className="font-bold text-zinc-100 text-xs sm:text-sm">
                  DELTA MARKET DATA LIVE — ACCOUNT NOT CONNECTED
                </span>
                <span className="px-2 py-0.5 rounded bg-amber-950/80 text-amber-300 border border-amber-500/50 text-[10px] font-bold">
                  PAPER TRADING MODE
                </span>
              </div>
              <p className="text-zinc-400 text-[11px]">
                Real-time Delta tickers, perpetual contracts, option chains, setups, arbitrage & backtest are live. Connect API keys in Settings to execute live orders with real capital.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-1.5 px-2.5 py-1 rounded bg-[#090d14] border border-blue-500/30 text-[11px] text-zinc-300">
                <Server className="w-3.5 h-3.5 text-blue-400" />
                <span className="text-zinc-400">Whitelist IP:</span>
                <code className="text-emerald-400 font-bold">{config.serverIp || 'Detecting IP...'}</code>
                <button
                  type="button"
                  disabled={!config.serverIp}
                  onClick={() => {
                    if (!config.serverIp) return;
                    navigator.clipboard.writeText(config.serverIp);
                    setCopiedIp(true);
                    setTimeout(() => setCopiedIp(false), 2000);
                  }}
                  className="ml-1 text-zinc-400 hover:text-white disabled:opacity-40"
                  title="Copy Server IP"
                >
                  {copiedIp ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                </button>
              </div>

              <button
                onClick={() => setActiveTab('settings')}
                className="px-3 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-black font-bold text-xs transition shadow-md shadow-emerald-500/20"
              >
                Connect Delta API
              </button>
            </div>
          </div>
        )}

        {/* Tab Views */}
        {activeTab === 'status' && (
          <StatusDashboard
            status={status}
            trades={trades}
            setups={setups}
            history={history}
            onNavigateTab={(tab) => setActiveTab(tab)}
          />
        )}

        {activeTab === 'settings' && (
          <ExchangeSettings
            config={config}
            onSaveConfig={handleSaveConfig}
            onApplyPcdSettings={handleApplyPcdSettings}
            onTestConnection={handleTestConnection}
            onDisconnect={handleDisconnect}
            onDeleteCredentials={handleDeleteCredentials}
          />
        )}

        {activeTab === 'countdown' && (
          <CountdownSection
            config={config}
            countdowns={countdowns}
            onUpdateConfig={handleSaveConfig}
            onClearCountdown={handleClearCountdown}
            onClearAllCountdowns={handleClearAllCountdowns}
          />
        )}

        {activeTab === 'scanner' && (
          <Future24hScanner
            tickers={tickers}
            gainers={gainers}
            losers={losers}
            products={products}
            isWsConnected={wsStatus === 'CONNECTED'}
            onTriggerForensics={(sym) => {
              handleExecuteCommand(`Analyze mover ${sym}`);
              setActiveTab('reports');
            }}
            onSelectCoinForSetup={(sym) => {
              setActiveTab('setups');
            }}
          />
        )}

        {activeTab === 'distribution' && (
          <PriceChangeDistributionView
            distribution={pcdDistribution}
            config={config}
            onRefresh={async () => {
              await handleApplyPcdSettings({ forceRefresh: true });
            }}
            onApplyPcdSettings={handleApplyPcdSettings}
            onNavigateToSettings={() => setActiveTab('settings')}
          />
        )}

        {activeTab === 'optionChain' && (
          <OptionChainView
            items={optionItems}
            futuresPrice={optionFuturesPrice}
            underlying={selectedUnderlying}
            onUnderlyingChange={(u) => setSelectedUnderlying(u)}
            priceChange24h={optionMeta.priceChange24h}
            pcr={optionMeta.pcr}
            maxPainStrike={optionMeta.maxPainStrike}
            totalCallOi={optionMeta.totalCallOi}
            totalPutOi={optionMeta.totalPutOi}
          />
        )}

        {activeTab === 'setups' && (
          <FutureSetupEngineView
            setups={setups}
            trades={trades}
            history={history}
            config={config}
            currentTimeframe={config.scanningTimeframe || '15m'}
            onTimeframeChange={handleTimeframeChange}
            onMultiTimeframeChange={handleMultiTimeframeChange}
            onExecuteSetup={handleExecuteSetup}
            onClearHistory={handleClearHistory}
            onInspectForensics={(sym) => {
              const foundSetup = setups.find((s) => s.coin === sym);
              if (foundSetup) {
                setActiveAIForensicsSetup(foundSetup);
                return;
              }
              const foundTrade = trades.find((t) => t.coin === sym);
              if (foundTrade) {
                setActiveAIForensicsSetup({
                  id: foundTrade.setupId || `S_${foundTrade.coin}_ai`,
                  coin: foundTrade.coin,
                  exchange: 'Delta',
                  instrumentType: 'Future',
                  direction: foundTrade.side === 'BUY' ? 'BUY/LONG' : 'SELL/SHORT',
                  currentPrice: foundTrade.currentPrice,
                  triggerPrice: foundTrade.entryPrice,
                  entryPrice: foundTrade.entryPrice,
                  tp1: foundTrade.tp,
                  sl: foundTrade.sl,
                  distanceToTrigger: 0,
                  distanceToTriggerPercent: 0,
                  expectedMovePercent: Math.abs(((foundTrade.tp - foundTrade.entryPrice) / foundTrade.entryPrice) * 100),
                  riskPercent: Math.abs(((foundTrade.entryPrice - foundTrade.sl) / foundTrade.entryPrice) * 100),
                  rewardPercent: Math.abs(((foundTrade.tp - foundTrade.entryPrice) / foundTrade.entryPrice) * 100),
                  riskReward: 5,
                  score: 88,
                  historicalProbability: 82,
                  sampleSize: 30,
                  confidence: 85,
                  reason: foundTrade.whyFormed || foundTrade.primaryReason || 'PCD Momentum Breakout',
                  whyFormed: foundTrade.whyFormed || 'Dynamic institutional breakout scan on Delta Exchange.',
                  primaryReason: foundTrade.primaryReason || `${foundTrade.coin} 1:5 asymmetric momentum trigger`,
                  supportingReasons: foundTrade.supportingReasons || ['PCD Breadth Checked', 'EMA Trend Alignment'],
                  historicalEvidence: 'High confluence institutional volume expansion',
                  indicatorConfirmations: {
                    trend: 'Bullish Continuation',
                    rsi: 58.4,
                    macd: 'Positive Momentum',
                    adx: 32,
                    volumeProfile: 'Institutional Surge',
                    volatility: 'Normal ATR',
                    pattern: 'Breakout & Retest',
                    marketStructure: 'Higher Lows',
                  },
                  status: 'TRADE OPEN',
                  createdAt: foundTrade.createdAt,
                  productId: 1,
                  timeframe: foundTrade.timeframe || '15m',
                  pcdReason: foundTrade.pcdReason || 'PCD Breadth & Trend Clearance',
                  marketBreadthAtEntry: foundTrade.marketBreadthAtEntry || 'Broad Market Aligned',
                  pcdVerdict: foundTrade.pcdReason?.toLowerCase().includes('outlier') ? 'PCD OUTLIER EXEMPTION' : 'PCD APPROVED',
                });
                return;
              }
              const foundHist = history.find((h) => h.coin === sym);
              if (foundHist) {
                setActiveAIForensicsSetup({
                  id: foundHist.id || `S_${foundHist.coin}_hist`,
                  coin: foundHist.coin,
                  exchange: 'Delta',
                  instrumentType: 'Future',
                  direction: foundHist.direction,
                  currentPrice: foundHist.livePrice || foundHist.entryPrice,
                  triggerPrice: foundHist.entryPrice,
                  entryPrice: foundHist.entryPrice,
                  tp1: foundHist.tp1,
                  sl: foundHist.sl,
                  distanceToTrigger: 0,
                  distanceToTriggerPercent: 0,
                  expectedMovePercent: Math.abs(((foundHist.tp1 - foundHist.entryPrice) / foundHist.entryPrice) * 100),
                  riskPercent: Math.abs(((foundHist.entryPrice - foundHist.sl) / foundHist.entryPrice) * 100),
                  rewardPercent: Math.abs(((foundHist.tp1 - foundHist.entryPrice) / foundHist.entryPrice) * 100),
                  riskReward: foundHist.riskRewardAchieved || foundHist.riskReward || 5,
                  score: foundHist.score || 85,
                  historicalProbability: 80,
                  sampleSize: 25,
                  confidence: 85,
                  reason: foundHist.whyFormed || foundHist.primaryReason || 'PCD Confluence',
                  whyFormed: foundHist.whyFormed || 'Historical trade setup with 1:5 asymmetric target.',
                  primaryReason: foundHist.primaryReason || `${foundHist.coin} Breakout`,
                  supportingReasons: foundHist.supportingReasons || ['PCD Breadth Passed'],
                  historicalEvidence: 'Institutional Volume Accumulation',
                  indicatorConfirmations: {
                    trend: 'Trend Continuation',
                    rsi: 55,
                    macd: 'Positive',
                    adx: 30,
                    volumeProfile: 'Accumulation Node',
                    volatility: 'Normal ATR',
                    pattern: 'Breakout',
                    marketStructure: 'Aligned',
                  },
                  status: 'TRADE OPEN',
                  createdAt: foundHist.openedAt || foundHist.timestamp || new Date().toISOString(),
                  productId: 1,
                  timeframe: foundHist.timeframe || '15m',
                  pcdReason: foundHist.pcdReason || 'PCD Breadth & Trend Clearance',
                  marketBreadthAtEntry: foundHist.marketBreadthAtEntry || 'Broad Market Aligned',
                  pcdVerdict: foundHist.pcdStatus || 'PCD APPROVED',
                });
              }
            }}
          />
        )}

        {activeTab === 'history' && (
          <SetupHistoryView
            history={history}
            onClearHistory={handleClearHistory}
            onOpenAIForensics={(hItem) => {
              setActiveAIForensicsSetup({
                id: hItem.id || `S_${hItem.coin}_hist`,
                coin: hItem.coin,
                exchange: 'Delta',
                instrumentType: 'Future',
                direction: hItem.direction,
                currentPrice: hItem.livePrice || hItem.entryPrice,
                triggerPrice: hItem.entryPrice,
                entryPrice: hItem.entryPrice,
                tp1: hItem.tp1,
                sl: hItem.sl,
                distanceToTrigger: 0,
                distanceToTriggerPercent: 0,
                expectedMovePercent: Math.abs(((hItem.tp1 - hItem.entryPrice) / hItem.entryPrice) * 100),
                riskPercent: Math.abs(((hItem.entryPrice - hItem.sl) / hItem.entryPrice) * 100),
                rewardPercent: Math.abs(((hItem.tp1 - hItem.entryPrice) / hItem.entryPrice) * 100),
                riskReward: hItem.riskRewardAchieved || hItem.riskReward || 5,
                score: hItem.score || 85,
                historicalProbability: 80,
                sampleSize: 25,
                confidence: 85,
                reason: hItem.whyFormed || hItem.primaryReason || 'PCD Confluence',
                whyFormed: hItem.whyFormed || 'Historical trade setup with 1:5 asymmetric target.',
                primaryReason: hItem.primaryReason || `${hItem.coin} Breakout`,
                supportingReasons: hItem.supportingReasons || ['PCD Breadth Passed'],
                historicalEvidence: 'Institutional Volume Accumulation',
                indicatorConfirmations: {
                  trend: 'Trend Continuation',
                  rsi: 55,
                  macd: 'Positive',
                  adx: 30,
                  volumeProfile: 'Accumulation Node',
                  volatility: 'Normal ATR',
                  pattern: 'Breakout',
                  marketStructure: 'Aligned',
                },
                status: 'TRADE OPEN',
                createdAt: hItem.openedAt || hItem.timestamp || new Date().toISOString(),
                productId: 1,
                timeframe: hItem.timeframe || '15m',
                pcdReason: hItem.pcdReason || 'PCD Breadth & Trend Clearance',
                marketBreadthAtEntry: hItem.marketBreadthAtEntry || 'Broad Market Aligned',
                pcdVerdict: hItem.pcdStatus || 'PCD APPROVED',
              });
            }}
          />
        )}

        {activeTab === 'arbitrage' && (
          <ArbitrageView
            setups={arbitrageSetups}
            onRefreshArbitrage={() => fetchMarketData()}
            config={config}
            onUpdateConfig={handleSaveConfig}
            onExecuteArbitrage={async (setupId) => {
              try {
                const res = await fetch('/api/arbitrage/execute', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ setupId }),
                });
                const data = await res.json().catch(() => ({}));
                await fetchMarketData();
                await fetchStatus();
                return {
                  success: Boolean(res.ok && data.success),
                  message: data.message || data.error || 'Arbitrage request processed',
                };
              } catch (err: any) {
                return { success: false, message: err?.message || 'Network error executing arbitrage' };
              }
            }}
          />
        )}

        {activeTab === 'backtest' && (
          <BacktestView onRunBacktest={handleRunBacktest} />
        )}

        {activeTab === 'orders' && (
          <LiveOrdersView
            trades={trades}
            config={config}
            onUpdateTpSl={handleUpdateTpSl}
            onCloseTrade={handleCloseTrade}
            onCloseAllTrades={handleCloseAllTrades}
            onClearTrades={handleClearTrades}
            onClearDay={handleClearDay}
            onClearAllTrades={handleClearAllTrades}
            onUpdateAutoCloseSettings={handleUpdateAutoCloseSettings}
            onSyncTrades={handleSyncTrades}
          />
        )}

        {activeTab === 'reports' && (
          <ReportsLearningView
            forensics={forensics}
            history={history}
            trades={trades}
            config={config}
            currentTimeframe={config.scanningTimeframe || '15m'}
            onTimeframeChange={handleTimeframeChange}
            totalTrades={trades.length + history.length}
            winRate={
              history.length > 0
                ? Math.round((history.filter((h) => h.outcome === 'TP HIT').length / history.length) * 100)
                : status.tpHitCount + status.slHitCount > 0
                ? Math.round((status.tpHitCount / (status.tpHitCount + status.slHitCount)) * 100)
                : 0
            }
            onClearHistory={handleClearHistory}
            onTriggerScan={() => handleExecuteCommand('scan top 24h')}
          />
        )}

        {activeTab === 'errors' && (
          <ErrorCenterView errors={errors} onClearErrors={handleClearErrors} />
        )}

        {activeTab === 'command' && (
          <SmartCommandCenter
            onExecuteCommand={handleExecuteCommand}
            logs={commandLogs}
          />
        )}
      </main>

      {/* First-Run Setup Wizard Modal */}
      <SetupWizardModal
        config={config}
        isOpen={isWizardOpen && !status.isConnected}
        onClose={() => setIsWizardOpen(false)}
        onComplete={async (updates) => {
          await handleSaveConfig(updates);
          await handleTestConnection();
        }}
        onTestConnection={handleTestConnection}
      />

      {/* Global AI Quant Forensics Explainer Modal */}
      <AITradeForensicsModal
        setup={activeAIForensicsSetup}
        isOpen={Boolean(activeAIForensicsSetup)}
        onClose={() => setActiveAIForensicsSetup(null)}
        onExecute={handleExecuteSetup}
      />
    </div>
  );
}

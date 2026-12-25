import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateEMA,
  calculateRSI,
  computeAllIndicators,
} from '../backend/analysis/indicators.js';
import { RiskManager } from '../backend/risk/riskManager.js';
import { MoveForensicsEngine } from '../backend/analysis/forensics.js';
import { DeltaExchangeClient } from '../backend/exchange/deltaClient.js';

test('1. Indicators Engine: EMA and RSI calculations', () => {
  const prices = [100, 102, 101, 105, 107, 106, 108, 110, 112, 111, 115, 118, 120, 122, 125, 124, 128, 130];
  const ema9 = calculateEMA(prices, 9);
  assert.equal(ema9.length, prices.length);
  assert.ok(ema9[ema9.length - 1] > 115, 'EMA should reflect upward trend');

  const rsi = calculateRSI(prices, 14);
  assert.equal(rsi.length, prices.length);
  assert.ok(rsi[rsi.length - 1] > 50, 'RSI should be bullish (>50) for rising series');
});

test('2. Indicators Engine: Confluence suite on sample candle sequence', () => {
  const candles = [];
  let basePrice = 50000;
  for (let i = 0; i < 40; i++) {
    const change = (Math.sin(i / 3) + 0.2) * 200;
    basePrice += change;
    candles.push({
      time: 1700000000 + i * 900,
      open: basePrice - 50,
      high: basePrice + 120,
      low: basePrice - 80,
      close: basePrice,
      volume: 100 + i * 5,
    });
  }

  const indicators = computeAllIndicators(candles);
  assert.ok(indicators.rsi > 0 && indicators.rsi < 100, 'RSI must be bounded between 0 and 100');
  assert.ok(indicators.atr > 0, 'ATR must be positive');
  assert.ok(indicators.bollingerBands.upper > indicators.bollingerBands.lower, 'BB Upper > Lower');
  assert.ok(indicators.structure.trendType, 'Market structure must identify trend');
});

test('3. Move Forensics Engine: Analyzes pre-move conditions without look-ahead bias', () => {
  const forensics = new MoveForensicsEngine();
  const candles = [];
  let price = 100;
  for (let i = 0; i < 40; i++) {
    price += (i > 32 ? 5 : 0.2);
    candles.push({
      time: 1700000000 + i * 900,
      open: price - 0.5,
      high: price + 1,
      low: price - 0.5,
      close: price,
      volume: 50 + (i > 32 ? 300 : 10),
    });
  }

  const result = forensics.analyzeMove('TEST_COIN', candles, 8.5);
  assert.ok(result, 'Forensic analysis must succeed');
  assert.equal(result.isSignificantMove, true);
  assert.equal(result.forensicRecord.symbol, 'TEST_COIN');
  assert.ok(result.forensicRecord.preMoveRsi > 0, 'Pre-move RSI recorded');
});

test('4. Risk Manager: Blocks orders when limits are violated', () => {
  const risk = new RiskManager();
  const mockConfig: any = {
    apiKey: 'test',
    apiSecret: 'test',
    environment: 'production',
    isConnected: true,
    isReadMode: true,
    autoTradeEnabled: false,
    tradingCapital: 5000,
    capitalLimit: 4000,
    maxDailyLoss: 200,
    maxOpenTrades: 2,
    lotSize: 1,
    minExpectedNetProfitPercent: 2.0,
    minNetEdgePercent: 0.8,
    minRiskReward: 2.0,
    leverageMode: 'AUTOMATIC',
    manualLeverage: 10,
    tradingType: 'FUTURES_ONLY',
  };

  const mockSetup: any = {
    id: 'SETUP_TEST',
    coin: 'BTCUSD',
    exchange: 'Delta',
    instrumentType: 'Future',
    direction: 'BUY/LONG',
    currentPrice: 60000,
    triggerPrice: 60100,
    entryPrice: 60100,
    tp1: 62000,
    sl: 59500,
    distanceToTrigger: 100,
    distanceToTriggerPercent: 0.16,
    expectedMovePercent: 3.16,
    riskPercent: 1.0,
    rewardPercent: 3.16,
    riskReward: 3.16,
    score: 85,
    historicalProbability: 68,
    sampleSize: 12,
    confidence: 75,
    reason: 'EMA breakout',
    historicalEvidence: 'Matched 12 historical events',
    indicatorConfirmations: {
      trend: 'UPTREND',
      rsi: 58,
      macd: 'positive',
      adx: 28,
      volumeProfile: 'High RVOL',
      volatility: 'Expanding',
      pattern: 'Bullish Engulfing',
      marketStructure: 'BOS_BULL',
    },
    status: 'WATCHING',
    createdAt: new Date().toISOString(),
    productId: 1,
    timeframe: '15m',
  };

  // Case 1: Max daily loss reached
  const resLoss = risk.validateTrade(mockSetup, mockConfig, [], 250, 5000);
  assert.equal(resLoss.allowed, false, 'Must block when daily loss >= maxDailyLoss');
  assert.ok(resLoss.blockReason?.includes('MAX DAILY LOSS REACHED'));

  // Case 2: Max open trades reached
  const activeTrades: any[] = [
    { status: 'OPEN', capitalUsed: 500 },
    { status: 'OPEN', capitalUsed: 500 },
  ];
  const resTrades = risk.validateTrade(mockSetup, mockConfig, activeTrades, 0, 5000);
  assert.equal(resTrades.allowed, false, 'Must block when open trades >= maxOpenTrades');

  // Case 3: Clean state passes
  const resValid = risk.validateTrade(mockSetup, mockConfig, [], 0, 5000);
  assert.equal(resValid.allowed, true, 'Must allow trade when risk checks pass');
  assert.ok(resValid.calculatedLeverage >= 1, 'Calculated leverage must be >= 1');
});

test('5. Delta Exchange Client: Instantiation and credential masking', () => {
  const client = new DeltaExchangeClient({
    apiKey: 'test_key_123',
    apiSecret: 'test_secret_456',
    environment: 'production',
  });

  assert.equal(client.hasCredentials(), true);
  assert.equal(client.getEnvironment(), 'production');
});

test('6. Order Manager: Partial lot closing and Auto Close calculations', async () => {
  const { OrderManager } = await import('../backend/orders/orderManager.js');
  const orderManager = new OrderManager();
  const mockClient: any = {
    hasCredentials: () => false,
    placeOrder: async () => ({ success: true }),
    cancelAllOrdersForProduct: async () => ({ success: true }),
  };

  const trade: any = {
    tradeId: 'TEST_TRD_1',
    coin: 'BTCUSD',
    side: 'BUY',
    entryPrice: 50000,
    actualFillPrice: 50000,
    currentPrice: 55000,
    quantity: 10,
    leverage: 10,
    status: 'OPEN',
    realizedPnl: 0,
  };

  // Test partial close of 3 lots at $55000 (+10% price move * 10x leverage = 100% PnL)
  const partialRes = await orderManager.closeTradeMarket(trade, 55000, mockClient, [], 3, 'AUTO CLOSE: Profit Target (+100%)');
  assert.equal(partialRes.success, true);
  assert.equal(partialRes.isPartial, true);
  assert.equal(partialRes.closedQuantity, 3);
  assert.equal(partialRes.trade.quantity, 7, 'Remaining quantity should be 7');
  assert.equal(partialRes.trade.status, 'OPEN', 'Status should remain OPEN for remaining lots');
  assert.ok(partialRes.trade.realizedPnl > 0, 'Realized PnL should be booked for closed lots');

  // Test full close of remaining lots
  const fullRes = await orderManager.closeTradeMarket(partialRes.trade, 56000, mockClient, [], undefined, 'AUTO CLOSE: Profit Target');
  assert.equal(fullRes.success, true);
  assert.equal(fullRes.isPartial, false);
  assert.equal(fullRes.trade.status, 'CLOSED', 'Trade status should become CLOSED');
});

test('7. Countdown Section & Side Change Verification', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { BotDatabase } = await import('../backend/database/db.js');
  const { SmartBotWorker } = await import('../backend/bot/botWorker.js');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-bot-test7-'));
  try {
    const db = new BotDatabase(tmpDir);
    const worker = new SmartBotWorker(db);

    // 1. Verify Only Timeframe Countdown sets 4h for 15m
    db.updateConfig({ countdownMode: 'ONLY_TIMEFRAME' });
    const cdRecord = worker.registerTradeCloseCountdown('ETHUSD', '15m', 'TP HIT', 'TRD_TEST_1');
    assert.ok(cdRecord, 'Countdown record must be created');
    assert.equal(cdRecord.durationHours, 4, '15m timeframe should trigger 4h countdown');
    assert.equal(cdRecord.timeframe, '15m');

    const q15 = worker.isCoinQuarantinedByCountdown('ETHUSD', '15m');
    assert.equal(q15.isQuarantined, true, 'ETHUSD 15m must be quarantined');

    const q1h = worker.isCoinQuarantinedByCountdown('ETHUSD', '1h');
    assert.equal(q1h.isQuarantined, false, 'ETHUSD 1h should NOT be quarantined in ONLY_TIMEFRAME mode');

    // 2. Verify All Timeframes Countdown locks entire coin
    db.updateConfig({ countdownMode: 'ALL_TIMEFRAMES', countdownAllTfDuration: '12h' });
    const allCdRecord = worker.registerTradeCloseCountdown('SOLUSD', '15m', 'SL HIT', 'TRD_TEST_2');
    assert.ok(allCdRecord);
    assert.equal(allCdRecord.durationHours, 12);
    assert.equal(allCdRecord.timeframe, 'ALL');

    const qSol15 = worker.isCoinQuarantinedByCountdown('SOLUSD', '15m');
    const qSol4h = worker.isCoinQuarantinedByCountdown('SOLUSD', '4h');
    assert.equal(qSol15.isQuarantined, true, 'SOLUSD 15m must be quarantined in ALL_TIMEFRAMES');
    assert.equal(qSol4h.isQuarantined, true, 'SOLUSD 4h must be quarantined in ALL_TIMEFRAMES');

    // 3. Clear countdown
    worker.clearCountdown('ETHUSD', '15m');
    const qCleared = worker.isCoinQuarantinedByCountdown('ETHUSD', '15m');
    assert.equal(qCleared.isQuarantined, false, 'Cleared coin must no longer be quarantined');

    worker.clearAllCountdowns();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('8. Side Change Isolation & Candle Cache Invalidation Verification', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { BotDatabase } = await import('../backend/database/db.js');
  const { SmartBotWorker } = await import('../backend/bot/botWorker.js');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-bot-test8-'));
  try {
    const db = new BotDatabase(tmpDir);
    const worker = new SmartBotWorker(db);

    // 1. Verify candle cache invalidation
    worker.invalidateCandleCache('BTCUSD');
    const cache = worker.getCandleCache();
    assert.equal(cache.has('BTCUSD_15'), false, 'Candle cache for BTCUSD must be cleared');

    // 2. Verify normal trade is preserved when sideChange is toggled in config
    const normalTrade = {
      tradeId: 'TEST_NORMAL_TRD',
      setupId: 'TEST_NORMAL_SETUP',
      orderId: 'TEST_NORMAL_ORD',
      exchange: 'Delta' as const,
      coin: 'BTCUSD',
      instrumentType: 'Future' as const,
      side: 'BUY' as const,
      entryPrice: 60000,
      actualFillPrice: 60000,
      currentPrice: 61000,
      tp: 63000,
      sl: 59000,
      quantity: 1,
      capitalUsed: 6000,
      leverage: 10,
      fees: 0,
      funding: 0,
      realizedPnl: 0,
      unrealizedPnl: 1000,
      pnlPercent: 16.67,
      createdAt: new Date().toISOString(),
      status: 'OPEN' as const,
      executionType: 'BOT_VIRTUAL' as const,
      isSideChangedOrder: false,
      sideChangeEnabled: false,
    };

    db.saveTrade(normalTrade);
    db.updateConfig({ sideChangeEnabled: true });

    const fetched = db.getTrades().find((t) => t.tradeId === 'TEST_NORMAL_TRD');
    assert.ok(fetched);
    assert.equal(fetched.isSideChangedOrder, false, 'Pre-existing normal trade must remain isSideChangedOrder: false');
    assert.equal(fetched.sideChangeEnabled, false, 'Pre-existing normal trade must remain sideChangeEnabled: false');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('9. Auto Close Order on Exchange: Live Exchange PnL matching & Auto Close execution', async () => {
  const { SmartBotWorker } = await import('../backend/bot/botWorker.js');

  // 1. Verify Delta Exchange ROE % matches exact terminal calculation: (unrealized_pnl / margin) * 100
  const sampleExchangePos = {
    product_id: 139,
    product_symbol: 'BTCUSD',
    size: '10',
    entry_price: '90000.0',
    mark_price: '91080.0',
    margin: '100.0',
    unrealized_pnl: '120.0', // $120 profit on $100 margin
    realized_pnl: '0.0',
    roe: '1.20',
    leverage: '10',
  };

  const pnlCalc = SmartBotWorker.calculateExchangePnl(sampleExchangePos);
  assert.equal(pnlCalc.unrealizedPnl, 120);
  assert.equal(pnlCalc.pnlPercent, 120, 'Live ROE % should match +120% exactly');

  // Test loss position
  const lossExchangePos = {
    product_id: 139,
    product_symbol: 'BTCUSD',
    size: '10',
    entry_price: '90000.0',
    mark_price: '89550.0',
    margin: '100.0',
    unrealized_pnl: '-50.0', // -$50 loss on $100 margin
    realized_pnl: '0.0',
    roe: '-0.50',
    leverage: '10',
  };

  const lossCalc = SmartBotWorker.calculateExchangePnl(lossExchangePos);
  assert.equal(lossCalc.unrealizedPnl, -50);
  assert.equal(lossCalc.pnlPercent, -50, 'Live ROE % should match -50% loss threshold exactly');
});

test('10. PCD Engine: Filters out Options (C-/P-) and MOVE contracts, keeping only live Delta Futures', async () => {
  const { PriceChangeDistributionEngine } = await import('../backend/analysis/priceChangeDistribution.js');
  const pcd = new PriceChangeDistributionEngine();

  const mixedTickers: any[] = [
    { symbol: 'BTCUSD', contract_type: 'perpetual_future', trading_status: 'operational', close: 90000, turnover: 5000000, price_change_percent_24h: 3.2 },
    { symbol: 'ETHUSD', contract_type: 'perpetual_future', trading_status: 'operational', close: 3200, turnover: 2000000, price_change_percent_24h: 2.1 },
    { symbol: 'C-BTC-95000-271226', contract_type: 'call_options', trading_status: 'operational', close: 500, turnover: 100000, price_change_percent_24h: 45.0 },
    { symbol: 'P-ETH-3000-271226', contract_type: 'put_options', trading_status: 'operational', close: 120, turnover: 80000, price_change_percent_24h: -30.0 },
    { symbol: 'MV-BTC-90000-271226', contract_type: 'move_options', trading_status: 'operational', close: 300, turnover: 50000, price_change_percent_24h: 12.0 },
    { symbol: 'OLDUSD', contract_type: 'perpetual_future', trading_status: 'settled', close: 10, turnover: 0, price_change_percent_24h: 0 },
  ];

  const dist = pcd.computeDistribution(mixedTickers);
  assert.equal(dist.totalCoins, 2, 'PCD must only count the 2 operational Futures contracts');
  const allBucketCoins = dist.buckets.flatMap((b) => b.coins.map((c) => c.symbol));
  assert.ok(allBucketCoins.includes('BTCUSD'));
  assert.ok(allBucketCoins.includes('ETHUSD'));
  assert.equal(allBucketCoins.some((s) => s.startsWith('C-') || s.startsWith('P-') || s.startsWith('MV-')), false, 'Options and MOVE contracts must be excluded');
});

test('11. Side Change Order Placement Isolation: Setup stays original while Bot Virtual (Read-Only) & Live orders invert side into Part 2', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { BotDatabase } = await import('../backend/database/db.js');
  const { SmartBotWorker } = await import('../backend/bot/botWorker.js');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-bot-test-'));
  try {
    const db = new BotDatabase(tmpDir);
    db.updateConfig({
      sideChangeEnabled: true,
      sideChangeSlMode: 'SL',
      isReadMode: true,
      autoTradeEnabled: false,
      maxOpenTrades: 3,
      maxDailyLoss: 500,
    });
    const worker = new SmartBotWorker(db);

    const setup: any = {
      id: 'SETUP_SIDE_ISO_1',
      coin: 'SOLUSD',
      exchange: 'Delta',
      instrumentType: 'Future',
      productId: 999,
      direction: 'BUY/LONG',
      status: 'TRIGGERED',
      currentPrice: 150,
      triggerPrice: 150,
      entryPrice: 150,
      tp1: 156,
      tp2: 162,
      tp3: 168,
      sl: 147,
      distanceToTrigger: 0,
      distanceToTriggerPercent: 0,
      expectedMovePercent: 8,
      riskPercent: 2,
      rewardPercent: 8,
      riskReward: 4,
      score: 90,
      historicalProbability: 70,
      sampleSize: 15,
      confidence: 88,
      reason: 'Breakout test',
      historicalEvidence: 'Test',
      indicatorConfirmations: {
        trend: 'UPTREND',
        rsi: 56,
        macd: '0.5',
        adx: 28,
        volumeProfile: '1.8x',
        volatility: 'Expanding',
        pattern: 'Bullish',
        marketStructure: 'BOS_BULL',
      },
      createdAt: new Date().toISOString(),
      timeframe: '1h',
    };

    const res = await worker.executeSetupTrade(setup, true);
    assert.equal(res.success, true);

    // 1. Setup itself MUST stay BUY/LONG
    const savedSetup = db.getSetups().find((s) => s.id === 'SETUP_SIDE_ISO_1');
    assert.equal(savedSetup?.direction, 'BUY/LONG', 'Setup direction must remain original even when Side Change is ON');

    // 2. Placed Bot Virtual order (in Read-Only / Auto-Trade OFF mode) MUST invert side & route to Part 2: Side Change
    const botTrade = db.getTrades().find((t) => t.setupId === 'SETUP_SIDE_ISO_1');
    assert.ok(botTrade, 'Bot Virtual trade should be opened in Read-Only mode');
    assert.equal(botTrade.executionType, 'BOT_VIRTUAL');
    assert.equal(botTrade.side, 'SELL', 'Side Change ON must invert BUY setup into SELL order');
    assert.equal(botTrade.tp, 147, 'Direct SL mode sets TP to original SL (147)');
    assert.equal(botTrade.sl, 156, 'Direct SL mode sets SL to original TP1 (156)');
    assert.equal(botTrade.isSideChangedOrder, true, 'Side-changed order must set isSideChangedOrder=true for Part 2');
    assert.equal(botTrade.sideChangeEnabled, true, 'Side-changed order must set sideChangeEnabled=true for Part 2');
    assert.equal(botTrade.originalSetupSide, 'BUY/LONG');
    assert.ok(botTrade.normalSetupSnapshot, 'Normal setup benchmark snapshot must be recorded');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('12. FutureSetupEngine: Overextension guard blocks chasing >14% stretched pumps', async () => {
  const { FutureSetupEngine } = await import('../backend/strategies/futureSetupEngine.js');
  const engine = new FutureSetupEngine();

  const candles = [];
  let price = 10;
  for (let i = 0; i < 45; i++) {
    price *= 1.012; // relentless parabolic pump -> high RSI & stretched well above EMA20
    candles.push({
      time: 1700000000000 + i * 3600000,
      open: price * 0.995,
      high: price * 1.005,
      low: price * 0.992,
      close: price,
      volume: 1000 + i * 100,
    });
  }

  const product: any = {
    id: 101,
    symbol: 'PUMPUSD',
    contract_type: 'perpetual_future',
    tick_size: '0.001',
  };
  const ticker: any = {
    symbol: 'PUMPUSD',
    close: price,
    mark_price: String(price),
    turnover: 5000000,
    price_change_percent_24h: 22.5,
  };

  const setup = engine.evaluateInstrument(product, ticker, candles, [], 2.5, [], 1.5, 85, '1h');
  assert.equal(setup, null, 'Overextended >14% parabolic pump must be rejected instead of top-chasing');
});

test('13. Live Exchange PnL Matching: Computes accurate unrealized PnL and ROE % when /v2/positions/margined omits mark_price, unrealized_pnl, and leverage', async () => {
  const { SmartBotWorker } = await import('../backend/bot/botWorker.js');

  // BTCUSD: 100 contracts, contract_value=0.001 (0.1 BTC), entry=90000, mark=90900 (+1%), margin=900 (10x implied)
  // Expected: unrealizedPnl = +900 * 100 * 0.001 = $90, ROE % = (90 / 900) * 100 = +10%
  const btcPos = {
    product_id: 27,
    product_symbol: 'BTCUSD',
    size: '100',
    entry_price: '90000',
    margin: '900',
    realized_pnl: '0',
  };
  const btcCalc = SmartBotWorker.calculateExchangePnl(btcPos, 10, 90900, 0.001);
  assert.equal(btcCalc.unrealizedPnl, 90);
  assert.equal(btcCalc.pnlPercent, 10);
  assert.equal(btcCalc.leverage, 10);

  // ETHUSD Short: -50 contracts, contract_value=0.01 (0.5 ETH), entry=3000, mark=2850 (+5% drop profit), margin=150 (10x implied)
  // Expected: unrealizedPnl = +150 * 50 * 0.01 = $75, ROE % = (75 / 150) * 100 = +50%
  const ethPos = {
    product_id: 169,
    product_symbol: 'ETHUSD',
    size: '-50',
    entry_price: '3000',
    margin: '150',
    realized_pnl: '0',
  };
  const ethCalc = SmartBotWorker.calculateExchangePnl(ethPos, 10, 2850, 0.01);
  assert.equal(ethCalc.unrealizedPnl, 75);
  assert.equal(ethCalc.pnlPercent, 50);
  assert.equal(ethCalc.leverage, 10);
});

test('14. Order Manager Live Market Close: Sends reduce_only close and safely reconciles already-closed exchange positions', async () => {
  const { OrderManager } = await import('../backend/orders/orderManager.js');
  const orderManager = new OrderManager();

  // Case A: Open long BTCUSD position on Delta -> cancels conflicting orders, sends reduce_only market sell, verifies zeroed post-close position, uses fill price & contractValue
  const placedPayloads: any[] = [];
  let canceledPid: number | undefined;
  let livePosSize = 100;
  const mockLiveClient: any = {
    hasCredentials: () => true,
    getPositions: async () => ({
      positions:
        livePosSize !== 0
          ? [{ product_id: 27, product_symbol: 'BTCUSD', size: String(livePosSize), entry_price: '90000', margin: '900' }]
          : [],
    }),
    cancelAllOrdersForProduct: async (pid: number) => {
      canceledPid = pid;
      return { success: true };
    },
    placeOrder: async (payload: any) => {
      placedPayloads.push(payload);
      livePosSize = Math.max(0, livePosSize - Number(payload.size || 0));
      return {
        order: {
          id: 999001,
          average_fill_price: '91000',
          paid_commission: '4.55',
        },
      };
    },
    getFills: async () => ({ fills: [] }),
  };

  const openLiveTrade: any = {
    tradeId: 'TRD_BTCUSD_LIVE1',
    orderId: 'ORD_1001',
    productId: 27,
    contractValue: 0.001,
    isExchange: true,
    executionType: 'EXCHANGE_LIVE',
    coin: 'BTCUSD',
    side: 'BUY',
    entryPrice: 90000,
    actualFillPrice: 90000,
    currentPrice: 90950,
    tp: 95000,
    sl: 88000,
    quantity: 100,
    margin: 900,
    capitalUsed: 900,
    leverage: 10,
    fees: 4.5,
    realizedPnl: 0,
    status: 'OPEN',
  };

  const closeRes = await orderManager.closeTradeMarket(openLiveTrade, 90950, mockLiveClient, [], undefined, 'AUTO CLOSE: Profit');
  assert.equal(closeRes.success, true);
  assert.equal(canceledPid, 27);
  assert.equal(placedPayloads.length, 1);
  assert.equal(placedPayloads[0].reduce_only, true, 'Market close MUST set reduce_only: true');
  assert.equal(placedPayloads[0].side, 'sell');
  assert.equal(closeRes.trade.exitPrice, 91000);
  // 1000 * 100 * 0.001 = $100 realized PnL
  assert.equal(closeRes.trade.realizedPnl, 100);
  assert.equal(closeRes.trade.status, 'CLOSED');

  // Case B: Position already closed on Delta -> does NOT place reverse order, reconciles via getFills
  const ghostOrders: any[] = [];
  const mockAlreadyClosedClient: any = {
    hasCredentials: () => true,
    getPositions: async () => ({ positions: [] }),
    cancelAllOrdersForProduct: async () => ({ success: true }),
    placeOrder: async (payload: any) => {
      ghostOrders.push(payload);
      return { order: {} };
    },
    getFills: async () => ({
      fills: [{ price: '91200', commission: '4.56' }],
    }),
  };

  const ghostRes = await orderManager.closeTradeMarket(openLiveTrade, 90950, mockAlreadyClosedClient, []);
  assert.equal(ghostRes.success, true);
  assert.equal(ghostOrders.length, 0, 'Must NOT submit reverse order if Delta already shows size 0');
  assert.equal(ghostRes.trade.exitPrice, 91200);
  assert.equal(ghostRes.trade.realizedPnl, 120);
  assert.equal(ghostRes.trade.status, 'CLOSED');
});

test('15. Order Manager TP/SL Sync: Edits active bracket order on Delta Exchange', async () => {
  const { OrderManager } = await import('../backend/orders/orderManager.js');
  const orderManager = new OrderManager();

  let editedCall: any = null;
  const mockClient: any = {
    hasCredentials: () => true,
    getOrders: async () => ({
      orders: [
        {
          id: 5551,
          product_id: 27,
          bracket_order: true,
          bracket_stop_loss_price: '88000',
          bracket_take_profit_price: '95000',
        },
      ],
    }),
    editBracketOrder: async (orderId: number, productId: number, sl?: string, tp?: string) => {
      editedCall = { orderId, productId, sl, tp };
      return { order: { id: orderId } };
    },
  };

  const trade: any = {
    tradeId: 'TRD_EDIT_1',
    orderId: 'ORD_EDIT_1',
    productId: 27,
    coin: 'BTCUSD',
    side: 'BUY',
    quantity: 10,
    tp: 95000,
    sl: 88000,
    executionType: 'EXCHANGE_LIVE',
    status: 'OPEN',
  };

  const res = await orderManager.updateTradeTpSl(
    trade,
    96000,
    89500,
    mockClient,
    [{ id: 27, symbol: 'BTCUSD', tick_size: '0.5' } as any]
  );

  assert.equal(res.success, true);
  assert.deepEqual(editedCall, {
    orderId: 5551,
    productId: 27,
    sl: '89500.0',
    tp: '96000.0',
  });
});

test('16. SmartBotWorker Auto Close: Works cleanly on BOT_VIRTUAL (Read-Only) orders and enforces fresh-sync checks on EXCHANGE_LIVE CUSTOM lots', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { BotDatabase } = await import('../backend/database/db.js');
  const { SmartBotWorker } = await import('../backend/bot/botWorker.js');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-bot-test16-'));
  try {
    const db = new BotDatabase(tmpDir);
    db.updateConfig({
      autoCloseOnExchangeEnabled: true,
      autoCloseProfitPnlPercent: 25,
      autoCloseLossPnlPercent: null,
      autoCloseLotMode: 'CUSTOM',
      autoCloseLotSize: 4,
    });

    // A) BOT_VIRTUAL trade above threshold triggers single partial auto-close (4 of 10 -> 6 remaining) without double-closing
    const virtualTrade: any = {
      tradeId: 'TRD_VIRTUAL_AUTOCLOSE',
      setupId: 'SETUP_VIRTUAL_1',
      orderId: 'PAPER_ORD_1',
      productId: 27,
      contractValue: 0.001,
      exchange: 'Delta',
      coin: 'BTCUSD',
      instrumentType: 'Future',
      side: 'BUY',
      entryPrice: 90000,
      actualFillPrice: 90000,
      currentPrice: 92700,
      tp: 99000,
      sl: 88200,
      quantity: 10,
      capitalUsed: 90,
      margin: 90,
      leverage: 10,
      fees: 0,
      funding: 0,
      realizedPnl: 0,
      unrealizedPnl: 27,
      pnlPercent: 30,
      createdAt: new Date().toISOString(),
      status: 'OPEN',
      executionType: 'BOT_VIRTUAL',
    };
    db.saveTrade(virtualTrade);

    const worker = new SmartBotWorker(db);
    (worker as any).liveTickers.set('BTCUSD', {
      symbol: 'BTCUSD',
      mark_price: '92700',
      close: 92700,
    });

    await (worker as any).evaluateAutoCloseNow();
    const afterVirtualFirst = db.getTrades().find((t) => t.tradeId === 'TRD_VIRTUAL_AUTOCLOSE');
    assert.equal(afterVirtualFirst?.status, 'OPEN');
    assert.equal(afterVirtualFirst?.quantity, 6, 'BOT_VIRTUAL trade must trigger 4-lot Auto Close leaving 6 lots open');
    assert.equal(afterVirtualFirst?.autoCloseProfitTriggered, true);

    await (worker as any).evaluateAutoCloseNow();
    const afterVirtualSecond = db.getTrades().find((t) => t.tradeId === 'TRD_VIRTUAL_AUTOCLOSE');
    assert.equal(afterVirtualSecond?.quantity, 6, 'BOT_VIRTUAL remaining 6 lots must not double-close');

    // Clean virtual trade and test EXCHANGE_LIVE strict fresh-sync protection + CUSTOM partial close
    afterVirtualSecond!.status = 'CLOSED';
    db.saveTrade(afterVirtualSecond!);

    const liveTrade: any = {
      ...virtualTrade,
      tradeId: 'TRD_AUTO_LIVE_CUSTOM_1',
      setupId: 'SETUP_LIVE_1',
      orderId: 'ORD_LIVE_1',
      isExchange: true,
      executionType: 'EXCHANGE_LIVE',
      status: 'OPEN',
    };
    db.saveTrade(liveTrade);

    let liveSize = 10;
    const placedCloseOrders: any[] = [];
    const mockClient: any = {
      hasCredentials: () => true,
      getProducts: async () => ({ products: [{ id: 27, symbol: 'BTCUSD', contract_value: '0.001', tick_size: '0.5' }] }),
      getPositions: async () => ({
        positions:
          liveSize !== 0
            ? [{ product_id: 27, product_symbol: 'BTCUSD', size: String(liveSize), entry_price: '90000', mark_price: '92700', margin: '90', unrealized_pnl: '27' }]
            : [],
      }),
      cancelAllOrdersForProduct: async () => ({ success: true }),
      placeOrder: async (payload: any) => {
        placedCloseOrders.push(payload);
        liveSize = Math.max(0, liveSize - Number(payload.size || 0));
        return { order: { id: 88801, average_fill_price: '92700', paid_commission: '0.18' } };
      },
      getFills: async () => ({ fills: [] }),
    };

    (worker as any).client = mockClient;
    (worker as any).products = [{ id: 27, symbol: 'BTCUSD', contract_value: '0.001', tick_size: '0.5' }];
    (worker as any).connectionState = 'CONNECTED';
    (worker as any).lastAuthError = '';
    // Simulate STALE position sync (> 15s old) -> MUST block Auto Close and log autoCloseNote warning
    (worker as any).lastPositionSyncSuccess = true;
    (worker as any).lastPositionSyncTime = Date.now() - 30000;
    (worker as any).liveOpenPositions.set('BTCUSD', {
      product_id: 27,
      product_symbol: 'BTCUSD',
      size: '10',
      entry_price: '90000',
      mark_price: '92700',
      margin: '90',
      unrealized_pnl: '27',
    });

    await (worker as any).monitorActiveTrades();
    const afterStale = db.getTrades().find((t) => t.tradeId === 'TRD_AUTO_LIVE_CUSTOM_1');
    assert.equal(placedCloseOrders.length, 0, 'Stale exchange sync MUST block Auto Close');
    assert.equal(afterStale?.quantity, 10);
    assert.match(String(afterStale?.autoCloseNote || ''), /Blocked/i);

    // Fresh exchange sync -> triggers single 4-lot partial close cleanly
    (worker as any).lastPositionSyncTime = Date.now();
    await (worker as any).monitorActiveTrades();

    const afterFirstLive = db.getTrades().find((t) => t.tradeId === 'TRD_AUTO_LIVE_CUSTOM_1');
    assert.equal(placedCloseOrders.length, 1, 'Fresh verified live position triggers single partial close');
    assert.equal(placedCloseOrders[0].size, 4);
    assert.equal(placedCloseOrders[0].reduce_only, true);
    assert.equal(afterFirstLive?.status, 'OPEN');
    assert.equal(afterFirstLive?.quantity, 6, 'Should close 4 lots leaving 6 remaining');
    assert.equal(afterFirstLive?.autoCloseProfitTriggered, true, 'Single-fire flag must be recorded');

    // Sync cached exchange position size to remaining 6 lots and run cycle 2: MUST NOT double-close
    (worker as any).liveOpenPositions.set('BTCUSD', {
      product_id: 27,
      product_symbol: 'BTCUSD',
      size: '6',
      entry_price: '90000',
      mark_price: '92700',
      margin: '54',
      unrealized_pnl: '16.2',
    });
    (worker as any).lastPositionSyncTime = Date.now();
    await (worker as any).monitorActiveTrades();

    const afterSecondLive = db.getTrades().find((t) => t.tradeId === 'TRD_AUTO_LIVE_CUSTOM_1');
    assert.equal(placedCloseOrders.length, 1, 'Second cycle must NOT double-close remaining 6 lots');
    assert.equal(afterSecondLive?.quantity, 6);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('17. Price Change Distribution: Filters invalid contracts, blocks stale data, enforces Chop & RS/RW exemptions independently', async () => {
  const { PriceChangeDistributionEngine } = await import('../backend/analysis/priceChangeDistribution.js');
  const { BotDatabase } = await import('../backend/database/db.js');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-bot-test17-'));
  try {
    const db = new BotDatabase(tmpDir);
    const config = {
      ...db.getConfig(),
      pcdEnabled: true,
      pcdBreadthFilterEnabled: true,
      pcdChopProtectionEnabled: true,
      pcdAllowOutliersInOppositeMarket: true,
      pcdMinBullishRatioForLongs: 40,
      pcdMaxBearishRatioForShorts: 40,
      pcdConfluenceScoreBonus: 12,
      pcdMinOutlierGainPercent: 6,
    };

    const pcd = new PriceChangeDistributionEngine();

    // Uncalibrated state must block trades
    const uncalibratedCheck = pcd.evaluateBreadthPermission('BUY/LONG', 'BTCUSD', 8.0, config, { rvol: 2.0, turnoverUsd: 500000, higherTimeframeTrend: 'UPTREND', isDataFresh: true });
    assert.equal(uncalibratedCheck.allowed, false);

    // Compute distribution with 7 chop coins + 2 invalid (option + settled) + 1 confirmed RS outlier
    const chopTickers: any[] = [
      { symbol: 'C-BTC-90000-261226', price_change_percent_24h: 25, volume: 100 }, // Option - ignored
      { symbol: 'OLDCOINUSD', price_change_percent_24h: -30, status: 'settled', volume: 100 }, // Settled - ignored
      { symbol: 'COIN1USD', price_change_percent_24h: 0.4, volume: 100000 },
      { symbol: 'COIN2USD', price_change_percent_24h: -0.5, volume: 100000 },
      { symbol: 'COIN3USD', price_change_percent_24h: 0.2, volume: 100000 },
      { symbol: 'COIN4USD', price_change_percent_24h: -0.8, volume: 100000 },
      { symbol: 'COIN5USD', price_change_percent_24h: 1.1, volume: 100000 },
      { symbol: 'COIN6USD', price_change_percent_24h: -1.2, volume: 100000 },
      { symbol: 'COIN7USD', price_change_percent_24h: 0.9, volume: 100000 },
      { symbol: 'SOLUSD', price_change_percent_24h: 7.5, volume: 900000 },
    ];
    const chopState = pcd.computeDistribution(chopTickers, config);
    assert.equal(chopState.totalCoins, 8, 'Options and settled symbols must be excluded');
    assert.equal(chopState.marketRegime, 'NEUTRAL_CHOP');
    assert.equal(chopState.relativeStrengthCoins[0]?.symbol, 'SOLUSD');

    // In chop: non-outlier blocked
    const chopNonOutlier = pcd.evaluateBreadthPermission('BUY/LONG', 'COIN1USD', 0.4, config, { rvol: 2.0, turnoverUsd: 200000, higherTimeframeTrend: 'UPTREND', isDataFresh: true });
    assert.equal(chopNonOutlier.allowed, false);

    // In chop: strong +24h move WITHOUT RVOL or WITH opposing HTF blocked
    const chopNoRvol = pcd.evaluateBreadthPermission('BUY/LONG', 'SOLUSD', 7.5, config, { rvol: 1.1, turnoverUsd: 900000, higherTimeframeTrend: 'UPTREND', isDataFresh: true });
    assert.equal(chopNoRvol.allowed, false);

    const chopHtfConflict = pcd.evaluateBreadthPermission('BUY/LONG', 'SOLUSD', 7.5, config, { rvol: 2.0, turnoverUsd: 900000, higherTimeframeTrend: 'DOWNTREND', isDataFresh: true });
    assert.equal(chopHtfConflict.allowed, false);

    // Confirmed leader with outlier + RVOL >= 1.5 + turnover >= 50k + UPTREND HTF passes
    const chopConfirmed = pcd.evaluateBreadthPermission('BUY/LONG', 'SOLUSD', 7.5, config, { rvol: 2.1, turnoverUsd: 900000, higherTimeframeTrend: 'UPTREND', isDataFresh: true });
    assert.equal(chopConfirmed.allowed, true);
    assert.ok(chopConfirmed.scoreBonus > 0);

    // Explicit stale flag blocks even a confirmed leader
    const staleGate = pcd.evaluateBreadthPermission('BUY/LONG', 'SOLUSD', 7.5, config, { rvol: 2.1, turnoverUsd: 900000, higherTimeframeTrend: 'UPTREND', isDataFresh: false });
    assert.equal(staleGate.allowed, false);

    // Strong Bearish market: blocks ordinary LONG, allows SHORT with bonus, grants RS exemption only to confirmed LONG leader
    const bearishTickers: any[] = [
      { symbol: 'AUSD', price_change_percent_24h: -6.2, volume: 200000 },
      { symbol: 'BUSD', price_change_percent_24h: -4.1, volume: 200000 },
      { symbol: 'CUSD', price_change_percent_24h: -3.5, volume: 200000 },
      { symbol: 'DUSD', price_change_percent_24h: -2.4, volume: 200000 },
      { symbol: 'EUSD', price_change_percent_24h: -7.0, volume: 200000 },
      { symbol: 'RSUSD', price_change_percent_24h: 7.2, volume: 500000 },
    ];
    pcd.computeDistribution(bearishTickers, config);
    const bearishShort = pcd.evaluateBreadthPermission('SELL/SHORT', 'AUSD', -6.2, config, { rvol: 1.6, turnoverUsd: 200000, higherTimeframeTrend: 'DOWNTREND', isDataFresh: true });
    assert.equal(bearishShort.allowed, true);
    assert.equal(bearishShort.scoreBonus, 12);

    const bearishWeakLong = pcd.evaluateBreadthPermission('BUY/LONG', 'FUSD', 3.0, config, { rvol: 2.0, turnoverUsd: 200000, higherTimeframeTrend: 'UPTREND', isDataFresh: true });
    assert.equal(bearishWeakLong.allowed, false);

    const bearishRsLong = pcd.evaluateBreadthPermission('BUY/LONG', 'RSUSD', 7.2, config, { rvol: 2.0, turnoverUsd: 500000, higherTimeframeTrend: 'UPTREND', isDataFresh: true });
    assert.equal(bearishRsLong.allowed, true);
    assert.equal(bearishRsLong.scoreBonus, 18); // 12 * 1.5
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('18. SmartBotWorker Config Sync: Immediate persistence, PCD recompute with new outlier threshold, and scan reset', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { BotDatabase } = await import('../backend/database/db.js');
  const { SmartBotWorker } = await import('../backend/bot/botWorker.js');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-bot-test18-'));
  try {
    const db = new BotDatabase(tmpDir);
    const worker = new SmartBotWorker(db);
    (worker as any).lastSetupScanTime = Date.now();
    (worker as any).liveTickers.set('LEADUSD', { symbol: 'LEADUSD', contract_type: 'perpetual_futures', price_change_percent_24h: 4.5, volume: 250000, close: 10 });
    (worker as any).liveTickers.set('NORMUSD', { symbol: 'NORMUSD', contract_type: 'perpetual_futures', price_change_percent_24h: 1.0, volume: 250000, close: 20 });

    worker.updateCredentialsAndConfig({
      pcdEnabled: true,
      pcdMinOutlierGainPercent: 3.0,
      pcdConfluenceScoreBonus: 15,
    });

    assert.equal(db.getConfig().pcdMinOutlierGainPercent, 3.0);
    assert.equal(db.getConfig().pcdConfluenceScoreBonus, 15);
    assert.equal((worker as any).lastSetupScanTime, 0, 'Scan throttle must reset immediately after PCD config change');

    const pcdState = worker.getPriceChangeDistributionState();
    assert.ok(pcdState.relativeStrengthCoins.some((c) => c.symbol === 'LEADUSD'), 'New 3% outlier threshold must recompute RS leaders immediately');

    // Re-raise threshold to 6% -> LEADUSD (+4.5%) immediately drops from RS leaders
    await worker.refreshPcdAndScan(false);
    worker.updateCredentialsAndConfig({ pcdMinOutlierGainPercent: 6.0 });
    const updatedState = worker.getPriceChangeDistributionState();
    assert.equal(updatedState.relativeStrengthCoins.some((c) => c.symbol === 'LEADUSD'), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('19. SmartBotWorker Live Exchange PnL Zero-Handling: Exact zero unrealized_pnl stays accurate without falsy fallback bugs', async () => {
  const { SmartBotWorker } = await import('../backend/bot/botWorker.js');

  const flatPos = {
    product_id: 27,
    product_symbol: 'BTCUSD',
    size: '100',
    entry_price: '90000',
    mark_price: '90000',
    margin: '900',
    unrealized_pnl: '0',
    realized_pnl: '0',
  };
  const zeroCalc = SmartBotWorker.calculateExchangePnl(flatPos, 10, 90000, 0.001);
  assert.equal(zeroCalc.unrealizedPnl, 0);
  assert.equal(zeroCalc.pnlPercent, 0);

  // When mark_price in position was 0/omitted & unrealized_pnl is 0, but fresh ticker mark moved to 90450 (+0.5%), compute fresh ROE (+5%)
  const omittedMarkPos = {
    product_id: 27,
    product_symbol: 'BTCUSD',
    size: '100',
    entry_price: '90000',
    margin: '900',
    unrealized_pnl: '0',
  };
  const liveMovedCalc = SmartBotWorker.calculateExchangePnl(omittedMarkPos, 10, 90450, 0.001);
  assert.equal(liveMovedCalc.unrealizedPnl, 45);
  assert.equal(liveMovedCalc.pnlPercent, 5);
});

test('20. Indicators Supertrend: Stateful band carry-forward maintains trend on shallow pullbacks and flips on decisive breakdown', async () => {
  const { calculateSupertrend } = await import('../backend/analysis/indicators.js');

  const uptrendCandles = Array.from({ length: 25 }, (_, i) => {
    const close = 100 + i * 2;
    return {
      time: 1700000000 + i * 900,
      open: close - 1,
      high: close + 1.5,
      low: close - 1.5,
      close,
      volume: 1000,
    };
  });
  const stUp = calculateSupertrend(uptrendCandles, 10, 3);
  assert.equal(stUp.direction, 'BULLISH');
  assert.ok(stUp.value < uptrendCandles[uptrendCandles.length - 1].close);

  // Add shallow pullback (should remain BULLISH because finalLowerBand only steps up/holds)
  const shallowPullback = [
    ...uptrendCandles,
    { time: 1700000000 + 25 * 900, open: 148, high: 149, low: 144, close: 145, volume: 1200 },
  ];
  const stPullback = calculateSupertrend(shallowPullback, 10, 3);
  assert.equal(stPullback.direction, 'BULLISH');

  // Add sharp breakdown well below trailing band -> MUST flip BEARISH
  const breakdown = [
    ...shallowPullback,
    { time: 1700000000 + 26 * 900, open: 145, high: 146, low: 120, close: 121, volume: 4000 },
  ];
  const stDown = calculateSupertrend(breakdown, 10, 3);
  assert.equal(stDown.direction, 'BEARISH');
});

test('21. Continuous Live PnL Precision: Micro-margin positions retain sub-cent USD PnL and exact non-zero ROE%', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { BotDatabase } = await import('../backend/database/db.js');
  const { SmartBotWorker } = await import('../backend/bot/botWorker.js');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-bot-test21-'));
  try {
    const db = new BotDatabase(tmpDir);
    const worker = new SmartBotWorker(db);

    // Seed ticker where 1-lot LABUSD dropped ~0.88% on 20x leverage -> raw PnL = -$0.0020 on $0.01 margin (-20% ROE)
    (worker as any).liveTickers.set('LABUSD', {
      symbol: 'LABUSD',
      product_id: 133427,
      close: 0.02284,
      mark_price: '0.02284',
      price_change_percent_24h: -1.5,
    });

    db.saveTrade({
      tradeId: 'BOT_TRD_MICRO_1',
      setupId: 'SETUP_MICRO_1',
      orderId: 'BOT_ORD_MICRO_1',
      exchange: 'Delta',
      coin: 'LABUSD',
      productId: 133427,
      contractValue: 10,
      isExchange: false,
      instrumentType: 'Future',
      side: 'BUY',
      entryPrice: 0.02304,
      actualFillPrice: 0.02304,
      currentPrice: 0.02304,
      tp: 0.025,
      sl: 0.021,
      quantity: 1,
      capitalUsed: 0.01,
      margin: 0.01,
      leverage: 20,
      fees: 0.05,
      funding: 0,
      realizedPnl: 0,
      unrealizedPnl: 0,
      pnlPercent: 0,
      createdAt: new Date().toISOString(),
      status: 'OPEN',
      executionType: 'BOT_VIRTUAL',
    });

    worker.refreshOpenTradesLivePnl();
    const updated = db.getTrades().find((t) => t.tradeId === 'BOT_TRD_MICRO_1');
    assert.ok(updated);
    assert.equal(updated.unrealizedPnl, -0.002, 'Sub-cent unrealized PnL must preserve 4-decimal precision instead of rounding to 0');
    assert.equal(updated.pnlPercent, -20, 'Micro-position ROE% must use unrounded PnL (-0.002 / 0.01 * 100 = -20%)');

    // Verify stale Exchange position with unrealized_pnl='0' but moved mark_price recomputes continuously
    const staleExchangePos = {
      product_id: 133427,
      product_symbol: 'LABUSD',
      size: '1',
      entry_price: '0.02304',
      mark_price: '0.02284',
      margin: '0.01',
      unrealized_pnl: '0',
      leverage: '20',
    };
    const calc = SmartBotWorker.calculateExchangePnl(staleExchangePos, 20, 0.02284, 10);
    assert.equal(calc.unrealizedPnl, -0.002);
    assert.equal(calc.pnlPercent, -20);

    // Small tick update (<0.25% move, e.g., 0.02280) must ALSO update live ROE% immediately
    const calcSmallTick = SmartBotWorker.calculateExchangePnl(staleExchangePos, 20, 0.02280, 10);
    assert.equal(calcSmallTick.unrealizedPnl, -0.0024);
    assert.equal(calcSmallTick.pnlPercent, -24);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('22. QuantEngine Math Core: Kalman Filter, GARCH(1,1), Hurst, Entropy, L2 OFI, Volume Profile, Bayesian & Fractional Kelly', async () => {
  const {
    calculateTimeSeriesMomentum,
    calculateKalmanFilter,
    calculateGarch11,
    calculateHurstExponent,
    calculateShannonEntropy,
    computeL2OrderFlowImbalance,
    computeVolumeProfile,
    computeBayesianWinProb,
    calculateFractionalKelly,
  } = await import('../backend/analysis/quantEngine.js');

  const uptrendCandles = Array.from({ length: 60 }, (_, i) => {
    const close = 100 * Math.pow(1.006, i) + (i % 3 === 0 ? 0.2 : -0.1);
    return {
      time: 1700000000000 + i * 900000,
      open: close * 0.996,
      high: close * 1.004,
      low: close * 0.994,
      close,
      volume: 1000 + i * 25,
    };
  });
  const closes = uptrendCandles.map((c) => c.close);

  const mom = calculateTimeSeriesMomentum(closes, 20);
  assert.ok(mom.momentumZ > 0.5, 'Persistent uptrend should yield positive volatility-adjusted momentum Z');
  assert.ok(mom.returnPct > 5);

  const kalman = calculateKalmanFilter(closes);
  assert.ok(kalman.fairPrice > 100);
  assert.ok(kalman.slopePct > 0, 'Kalman slope must be positive on uptrend');

  const garch = calculateGarch11(closes);
  assert.ok(garch.conditionalVolPct > 0 && garch.longRunVolPct > 0);

  const hurst = calculateHurstExponent(closes);
  assert.ok(hurst >= 0.15 && hurst <= 0.95);

  const entropy = calculateShannonEntropy(closes, 10);
  assert.ok(entropy >= 0 && entropy <= 1);

  const l2 = computeL2OrderFlowImbalance({
    buy: [
      { price: 100, size: 80 },
      { price: 99.5, size: 60 },
    ],
    sell: [
      { price: 100.1, size: 20 },
      { price: 100.5, size: 20 },
    ],
  });
  assert.equal(l2.available, true);
  assert.ok(l2.ofi > 0.5, 'Dominant bid depth must yield positive L2 OFI');
  assert.ok(l2.spreadPct > 0 && l2.spreadPct < 0.2);

  const vp = computeVolumeProfile(uptrendCandles, 20, 0.1);
  assert.ok(vp.valPrice <= vp.pocPrice && vp.pocPrice <= vp.vahPrice, 'Volume Profile VAL <= POC <= VAH invariant must hold');
  assert.ok(vp.bins.some((b) => b.isPOC), 'Volume Profile must tag a POC bin');

  const bayes = computeBayesianWinProb(54, [0.35, 0.28, 0.30]);
  assert.ok(bayes.posteriorPct > 65 && bayes.posteriorPct <= 88);

  const kelly = calculateFractionalKelly(62, 2.0);
  assert.ok(kelly > 0 && kelly <= 12, '1/4 Kelly fraction must stay bounded safely in (0%, 12%]');
});

test('23. Adaptive 6-Engine FutureSetupEngine: Selects Mean Reversion in Sideways Stretch, Momentum in Trend, and Rejects Random Chop', async () => {
  const { FutureSetupEngine } = await import('../backend/strategies/futureSetupEngine.js');
  const engine = new FutureSetupEngine();

  // Case A: Sideways mean-reverting range ending in a sharp oversold dip + bullish pin absorption bounce
  const sidewaysCandles = [];
  for (let i = 0; i < 49; i++) {
    const base = 100 + Math.sin(i * 0.9) * 2.2;
    sidewaysCandles.push({
      time: 1700000000000 + i * 900000,
      open: base - 0.3,
      high: base + 1.1,
      low: base - 1.1,
      close: base + (i % 2 === 0 ? 0.3 : -0.3),
      volume: 1500,
    });
  }
  // Sharp oversold flush that dips below range low then reclaims with absorption wick
  sidewaysCandles.push({
    time: 1700000000000 + 49 * 900000,
    open: 97.6,
    high: 98.2,
    low: 94.8,
    close: 97.7,
    volume: 3600,
  });

  const mrProd: any = { id: 201, symbol: 'RANGEUSD', contract_type: 'perpetual_future', tick_size: '0.01' };
  const mrTicker: any = {
    symbol: 'RANGEUSD',
    close: 97.7,
    mark_price: '97.7',
    turnover: 2500000,
    price_change_percent_24h: -2.1,
    funding_rate: -0.0005,
    open_interest: 50000,
  };
  const mrSetup = engine.evaluateInstrument(mrProd, mrTicker, sidewaysCandles, [], 2.0, [], 1.0, 75, '15m', undefined, undefined, {
    btcTrend: 'SIDEWAYS',
    ethTrend: 'SIDEWAYS',
    btcChange24h: 0.2,
    ethChange24h: 0.1,
    oiChangePct: 4.5,
    orderbook: {
      buy: [{ price: 97.68, size: 500 }, { price: 97.60, size: 400 }],
      sell: [{ price: 97.72, size: 150 }, { price: 97.80, size: 150 }],
    },
  });
  assert.ok(mrSetup, 'Stretched sideways dip with absorption + positive L2 OFI should produce a setup');
  assert.equal(mrSetup.direction, 'BUY/LONG');
  assert.ok(
    mrSetup.strategy === 'MEAN_REVERSION_VWAP' || mrSetup.strategy === 'LIQUIDITY_SWEEP_ABSORPTION',
    `Expected Mean Reversion or Liquidity Sweep strategy, got ${mrSetup.strategy}`
  );
  assert.ok(mrSetup.quantProof, 'quantProof mathematical audit must be attached');
  assert.equal(mrSetup.quantProof.dataSources.l2OrderbookLive, true);
  assert.equal(mrSetup.quantProof.dataSources.oiSnapshotTracked, true);

  // Case B: Noisy low-volume directionless chop inside neutral Z-Score band -> MUST be rejected
  const chopCandles = Array.from({ length: 45 }, (_, i) => {
    const mid = 50 + ((i % 2 === 0 ? 1 : -1) * 0.25);
    return {
      time: 1700000000000 + i * 900000,
      open: mid,
      high: mid + 0.3,
      low: mid - 0.3,
      close: mid + (i % 3 === 0 ? 0.05 : -0.05),
      volume: 400,
    };
  });
  const chopSetup = engine.evaluateInstrument(
    { id: 202, symbol: 'CHOPUSD', contract_type: 'perpetual_future', tick_size: '0.01' } as any,
    { symbol: 'CHOPUSD', close: 50, turnover: 500000, price_change_percent_24h: 0.1 } as any,
    chopCandles,
    [],
    2.5,
    [],
    1.5,
    85,
    '15m'
  );
  assert.equal(chopSetup, null, 'Low-conviction random chop must be rejected with null');
});

test('24. BacktestEngine Quant Metrics: Outputs Sharpe Ratio, Sortino Ratio, 500-Run Monte Carlo, and Strategy/Regime Breakdowns', async () => {
  const { BacktestEngine } = await import('../backend/backtest/backtestEngine.js');
  const bt = new BacktestEngine();

  // Construct 140 bars with clear clean swing waves so signals trigger and resolve cleanly
  const candles = [];
  let p = 100;
  for (let i = 0; i < 140; i++) {
    const wave = i < 45 ? 0.9 : i < 65 ? -0.4 : i < 110 ? 1.1 : -0.5;
    p = Math.max(40, p * (1 + wave / 100));
    candles.push({
      time: 1700000000000 + i * 900000,
      open: p * 0.996,
      high: p * 1.012,
      low: p * 0.99,
      close: p,
      volume: i > 35 && i % 5 === 0 ? 5000 : 1800,
    });
  }

  const result = bt.runBacktest(
    {
      symbol: 'ETHUSD',
      initialCapital: 10000,
      riskRewardMin: 2.0,
      useSmartBotScanData: false,
    },
    { ETHUSD: candles, BTCUSD: candles },
    []
  );

  assert.equal(typeof result.sharpeRatio, 'number');
  assert.equal(typeof result.sortinoRatio, 'number');
  assert.ok(result.monteCarlo, 'Monte Carlo stress metrics object must be present');
  assert.ok(result.byStrategy && typeof result.byStrategy === 'object');
  assert.ok(result.byRegime && typeof result.byRegime === 'object');
});

test('25. QuantProof Persistence Lifecycle: Preserved from Setup -> TradeRecord -> SetupHistoryRecord on close', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { BotDatabase } = await import('../backend/database/db.js');
  const { SmartBotWorker } = await import('../backend/bot/botWorker.js');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-bot-test25-'));
  try {
    const db = new BotDatabase(tmpDir);
    const worker = new SmartBotWorker(db);
    worker.updateCredentialsAndConfig({ isReadMode: true, autoTradeEnabled: false, sideChangeEnabled: false });

    const sampleProof: any = {
      selectedStrategy: 'TIME_SERIES_MOMENTUM',
      strategyLabel: 'Time-Series Momentum & Trend Continuation',
      marketRegime: 'STRONG_BULL',
      engineScores: { trend: 86, preMove: 78, orderFlow: 82, liquidity: 74, statistical: 80, risk: 84, composite: 88 },
      formulas: {
        momentumZ: 1.92,
        momentumReturnPct: 7.4,
        kalmanFairPrice: 101.2,
        kalmanSlopePct: 0.28,
        rsi: 58.4,
        adx: 29.1,
        donchianHigh: 103.5,
        donchianLow: 96.2,
        relativeStrengthVsBtc: 1.06,
        volatilityRatio: 1.18,
        garchVolatilityPct: 1.45,
        bbWidthPct: 4.8,
        shannonEntropy: 0.72,
        hurstExponent: 0.61,
        zScoreMeanReversion: 0.85,
        vwapPrice: 100.4,
        vwapDeviationPct: 1.1,
        pocPrice: 99.8,
        valPrice: 98.1,
        vahPrice: 102.4,
        fib618Level: 99.1,
        wyckoffEvent: 'NONE',
        smcSignal: 'NONE',
        l2Ofi: 0.34,
        l2SpreadPct: 0.04,
        bidDepthUsd: 420000,
        askDepthUsd: 205000,
        candleCvdSlope: 0.25,
        candleBuySellRatio: 1.42,
        absorptionDetected: false,
        oiChangePct: 3.1,
        oiRegimeLabel: 'New Longs Entering (+3.1% OI)',
        fundingRatePct: 0.01,
        bayesianPriorPct: 58,
        bayesianWinProbPct: 68.4,
        netExpectancyR: 0.52,
        profitFactorHist: 1.95,
        roundTripCostPct: 0.18,
        netEdgeAfterCostsPct: 1.04,
        kellyQuarterPct: 5.5,
        evtTailRiskPct: 2.1,
        atrTrailingStop: 98.5,
      },
      passedGates: ['Walk-Forward Expectancy +0.52R', 'Live L2 OFI +34.0%'],
      rejectedAlternatives: ['Mean Reversion skipped: Hurst 0.61'],
      dataSources: {
        l2OrderbookLive: true,
        oiSnapshotTracked: true,
        cvdSource: 'LIVE_L2_AND_CANDLE_HYBRID',
        btcRelativeStrengthLive: true,
        htfCandlesVerified: true,
      },
    };

    const setup: any = {
      id: 'SETUP_QUANT_PROOF_1',
      coin: 'SOLUSD',
      exchange: 'Delta',
      instrumentType: 'Future',
      direction: 'BUY/LONG',
      currentPrice: 101.5,
      triggerPrice: 102,
      entryPrice: 102,
      tp1: 106,
      tp2: 110,
      sl: 100,
      distanceToTrigger: 0.5,
      distanceToTriggerPercent: 0.49,
      expectedMovePercent: 7.8,
      riskPercent: 1.96,
      rewardPercent: 7.84,
      riskReward: 4,
      score: 88,
      historicalProbability: 68,
      sampleSize: 12,
      confidence: 86,
      reason: 'Quant Proof Test',
      historicalEvidence: 'Positive Expectancy',
      indicatorConfirmations: {
        trend: 'STRONG_BULL',
        rsi: 58.4,
        macd: '1.92',
        adx: 29.1,
        volumeProfile: 'POC 99.8',
        volatility: 'GARCH 1.45%',
        pattern: 'Bullish',
        marketStructure: 'BOS_BULL',
      },
      status: 'TRIGGERED',
      createdAt: new Date().toISOString(),
      timeframe: '1h',
      strategy: 'TIME_SERIES_MOMENTUM',
      quantProof: sampleProof,
    };

    (worker as any).liveTickers.set('SOLUSD', { symbol: 'SOLUSD', close: 102.1, mark_price: '102.1' });
    const execRes = await worker.executeSetupTrade(setup, true);
    assert.equal(execRes.success, true);

    const openTrade = db.getTrades().find((t) => t.setupId === 'SETUP_QUANT_PROOF_1');
    assert.ok(openTrade?.quantProof, 'quantProof must copy onto opened TradeRecord');
    assert.equal(openTrade.quantProof.formulas.bayesianWinProbPct, 68.4);

    const closeRes = await worker.closeTrade(openTrade.tradeId, undefined, 'MANUAL CLOSE');
    assert.equal(closeRes.success, true);

    const hist = db.getHistory().find((h) => h.tradeId === openTrade.tradeId);
    assert.ok(hist?.quantProof, 'quantProof must persist onto closed SetupHistoryRecord');
    assert.equal(hist.quantProof.selectedStrategy, 'TIME_SERIES_MOMENTUM');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('26. Live Delta Sync Recovery: Clears stale Auto Close Blocked note on recovery, survives transient blip within 15s, and matches positions without product_symbol', async () => {
  const { SmartBotWorker } = await import('../backend/bot/botWorker.js');
  const { BotDatabase } = await import('../backend/database/db.js');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-sync-recovery-test-'));
  try {
    const db = new BotDatabase(tmpDir);
    db.updateConfig({
      apiKey: 'test-key',
      apiSecret: 'test-secret',
      isConnected: true,
      isReadMode: false,
      autoTradeEnabled: true,
      autoCloseOnExchangeEnabled: true,
      autoCloseProfitPnlPercent: 50,
      autoCloseLossPnlPercent: 30,
      autoCloseLotMode: 'ALL',
    });

    const trade: any = {
      tradeId: 'TRD_TSMBUSD_LIVE_1',
      setupId: 'SETUP_TSMBUSD_1',
      orderId: 'DELTA_POS_9988',
      productId: 9988,
      contractValue: 1,
      exchange: 'Delta',
      coin: 'TSMBUSD',
      instrumentType: 'Future',
      side: 'BUY',
      entryPrice: 1.0,
      actualFillPrice: 1.0,
      currentPrice: 1.04,
      tp: 1.25,
      sl: 0.90,
      quantity: 1,
      capitalUsed: 0.2,
      margin: 0.2,
      leverage: 10,
      fees: 0,
      funding: 0,
      realizedPnl: 0,
      unrealizedPnl: 0.04,
      pnlPercent: 20,
      createdAt: new Date().toISOString(),
      status: 'OPEN',
      executionType: 'EXCHANGE_LIVE',
      isExchange: true,
    };
    db.saveTrade(trade);

    const worker = new SmartBotWorker(db);
    let currentMark = 1.04;
    let currentUpl = 0.04; // 20% ROE (below 50% target)
    let failPositions = false;
    let posSize = 1;
    const closeOrders: any[] = [];

    (worker as any).products = [
      { id: 9988, symbol: 'TSMBUSD', contract_value: '1', tick_size: '0.001' },
    ];
    (worker as any).client = {
      hasCredentials: () => true,
      getProducts: async () => ({
        products: [{ id: 9988, symbol: 'TSMBUSD', contract_value: '1', tick_size: '0.001' }],
      }),
      getPositions: async () => {
        if (failPositions) {
          return { isError: true, httpStatus: 429, message: 'Rate limit notice' };
        }
        // Intentionally omit product_symbol to test product_id fallback resolution!
        return {
          positions:
            posSize !== 0
              ? [
                  {
                    product_id: 9988,
                    size: String(posSize),
                    entry_price: '1.0',
                    mark_price: String(currentMark),
                    margin: '0.2',
                    unrealized_pnl: String(currentUpl),
                  },
                ]
              : [],
        };
      },
      cancelAllOrdersForProduct: async () => ({ success: true }),
      placeOrder: async (payload: any) => {
        closeOrders.push(payload);
        posSize = 0;
        return { order: { id: 777001, average_fill_price: String(currentMark), paid_commission: '0.01' } };
      },
      getFills: async () => ({ fills: [] }),
    };

    // 1. Simulate prior stale warning from earlier stall (>15s old)
    (worker as any).connectionState = 'CONNECTED';
    (worker as any).lastAuthError = '';
    (worker as any).lastPositionSyncSuccess = true;
    (worker as any).lastPositionSyncTime = Date.now() - 20000;
    (worker as any).liveOpenPositions.set('TSMBUSD', {
      product_id: 9988,
      product_symbol: 'TSMBUSD',
      size: '1',
      entry_price: '1.0',
      mark_price: '1.04',
      margin: '0.2',
      unrealized_pnl: '0.04',
    });

    await (worker as any).monitorActiveTrades();
    const afterStale = db.getTrades().find((t) => t.tradeId === 'TRD_TSMBUSD_LIVE_1');
    assert.match(String(afterStale?.autoCloseNote || ''), /Auto Close Blocked/i);

    // 2. Live sync recovers via evaluateAutoCloseNow() (even with product_symbol omitted in API response!)
    await worker.evaluateAutoCloseNow();
    const afterRecover = db.getTrades().find((t) => t.tradeId === 'TRD_TSMBUSD_LIVE_1');
    assert.equal(afterRecover?.autoCloseNote, undefined, 'Stale Auto Close Blocked warning MUST clear once fresh sync recovers');
    assert.equal(afterRecover?.status, 'OPEN');

    // 3. Single transient 429 blip 1s after a good sync must NOT flip sync invalid inside 15s grace window
    failPositions = true;
    await worker.syncPositionsFast();
    assert.equal((worker as any).lastPositionSyncSuccess, true, 'Single transient poll failure inside 15s must not break fresh sync');

    // 4. Live sync succeeds when PnL crosses +57.83% (>= +50% target) -> MUST Auto Close automatically
    failPositions = false;
    currentMark = 1.11566;
    currentUpl = 0.11566; // +57.83% ROE
    await worker.evaluateAutoCloseNow();

    const afterAutoClose = db.getTrades().find((t) => t.tradeId === 'TRD_TSMBUSD_LIVE_1');
    assert.equal(closeOrders.length, 1, 'Recovered live position exceeding +50% profit MUST Auto Close cleanly');
    assert.equal(closeOrders[0].product_id, 9988);
    assert.equal(closeOrders[0].reduce_only, true);
    assert.equal(afterAutoClose?.status, 'CLOSED');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('27. Full Delta Futures Universe Discovery: Scans all 260+ coins beyond 110 cap, rotates round-robin without starvation, and discovers newly listed coins', async () => {
  const { SmartBotWorker } = await import('../backend/bot/botWorker.js');
  const { BotDatabase } = await import('../backend/database/db.js');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-full-universe-test-'));
  try {
    const db = new BotDatabase(tmpDir);
    db.updateConfig({
      scanningTimeframe: '1h',
      botScanningTimeframes: ['1h'],
      exchangeScanningTimeframes: ['1h'],
      pcdEnabled: false,
    });

    // Generate 260 active Delta Futures coins (far exceeding old 110 cap)
    const products: any[] = [];
    const tickers = new Map<string, any>();
    for (let i = 1; i <= 260; i++) {
      const sym = i === 1 ? 'BTCUSD' : i === 2 ? 'ETHUSD' : `ALT${String(i).padStart(3, '0')}USD`;
      products.push({
        id: 1000 + i,
        symbol: sym,
        description: `${sym} Perpetual`,
        contract_type: 'perpetual_futures',
        trading_status: 'operational',
        tick_size: '0.01',
        contract_value: '1',
      });
      tickers.set(sym, {
        symbol: sym,
        product_id: 1000 + i,
        contract_type: 'perpetual_futures',
        close: 100 + i * 0.1,
        mark_price: String(100 + i * 0.1),
        open: 99 + i * 0.1,
        high: 102 + i * 0.1,
        low: 98 + i * 0.1,
        volume: 10000 - i * 10,
        turnover: 1_000_000 - i * 2500, // Coins #200-#260 have >$350k down to $350k, strictly below top-110
        price_change_percent_24h: i === 255 ? 6.5 : 0.8,
        bid: 99.95 + i * 0.1,
        ask: 100.05 + i * 0.1,
        open_interest: '50000',
      });
    }

    const baseNowSec = Math.floor(Date.now() / 1000);
    const makeCandles = (len = 80, stepMs = 3600000) =>
      Array.from({ length: len }, (_, k) => {
        const px = 100 * Math.pow(1.003, k);
        return {
          time: (baseNowSec - (len - k) * (stepMs / 1000)) * 1000,
          open: px * 0.997,
          high: px * 1.004,
          low: px * 0.995,
          close: px,
          volume: 1500 + k * 20,
        };
      });

    const scannedSymbols = new Set<string>();
    let includeNewListing = false;

    const worker = new SmartBotWorker(db);
    (worker as any).products = [...products];
    (worker as any).lastProductsRefreshTime = Date.now();
    (worker as any).liveTickers = tickers;
    (worker as any).client = {
      hasCredentials: () => false,
      getProducts: async () => ({
        products: includeNewListing
          ? [
              ...products,
              {
                id: 9999,
                symbol: 'NEWCOIN2027USD',
                description: 'Newly Listed Perpetual',
                contract_type: 'perpetual_futures',
                trading_status: 'operational',
                tick_size: '0.01',
                contract_value: '1',
              },
            ]
          : products,
      }),
      getCandles: async (symbol: string, resolution: string) => {
        if (resolution === '60') {
          scannedSymbols.add(symbol);
        }
        return {
          candles: makeCandles(80, resolution === '240' ? 14400000 : 3600000),
        };
      },
      getOrderbook: async () => ({ buy: [], sell: [] }),
    };

    // Run 4 round-robin scan cycles -> must rotate through ALL 260 coins without stopping at 45 or 110
    for (let cycle = 0; cycle < 4; cycle++) {
      await worker.scanAndCreateSetups();
    }

    assert.ok(
      scannedSymbols.size >= 250,
      `Expected nearly all 260 Delta Futures coins to be scanned across cycles, got ${scannedSymbols.size}`
    );
    assert.ok(
      scannedSymbols.has('ALT255USD'),
      'Coin #255 (well past old 110 cap) MUST be scanned'
    );
    assert.ok(
      scannedSymbols.has('ALT260USD'),
      'Coin #260 (tail of universe) MUST be scanned'
    );

    // Simulate a brand-new coin getting listed on Delta Exchange after bot startup
    includeNewListing = true;
    tickers.set('NEWCOIN2027USD', {
      symbol: 'NEWCOIN2027USD',
      product_id: 9999,
      contract_type: 'perpetual_futures',
      close: 50,
      mark_price: '50',
      open: 47,
      high: 51,
      low: 46.5,
      volume: 40000,
      turnover: 2000000,
      price_change_percent_24h: 6.38,
      bid: 49.98,
      ask: 50.02,
      open_interest: '120000',
    });
    // Expire product cache (>10 minutes) so periodic product discovery runs automatically
    (worker as any).lastProductsRefreshTime = Date.now() - 11 * 60 * 1000;
    await worker.scanAndCreateSetups();

    assert.ok(
      worker.getProducts().some((p) => p.symbol === 'NEWCOIN2027USD'),
      'Periodic product refresh MUST discover newly listed future coin NEWCOIN2027USD'
    );
    assert.ok(
      scannedSymbols.has('NEWCOIN2027USD'),
      'Newly listed coin NEWCOIN2027USD MUST be scanned immediately once discovered'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('28. Permanent Live Mode & Auto Trade: Transient connection glitches and restarts NEVER auto-disable Live Mode or Auto Trade', async () => {
  const { SmartBotWorker } = await import('../backend/bot/botWorker.js');
  const { BotDatabase } = await import('../backend/database/db.js');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-permanent-live-test-'));
  try {
    const db = new BotDatabase(tmpDir);
    db.updateConfig({
      apiKey: 'demo_key_123',
      apiSecret: 'demo_secret_456',
      isConnected: true,
      isReadMode: false,
      autoTradeEnabled: true,
    });

    const worker = new SmartBotWorker(db);
    (worker as any).botStatus = 'PAUSED';
    (worker as any).connectionState = 'CONNECTED';
    (worker as any).lastAuthCheckTime = 0;
    (worker as any).client = {
      hasCredentials: () => true,
      getProducts: async () => ({ products: [] }),
      getTickers: async () => ({ tickers: [] }),
      getBalances: async () => ({ balances: [] }),
      getPositions: async () => ({ positions: [] }),
      getRateLimitBackoffRemainingMs: () => 0,
      testConnection: async () => ({
        success: false,
        error: 'Request timeout after 12000ms (HTTP 504)',
      }),
    };

    // Simulate 1st, 2nd, and 3rd transient timeout failures
    for (let i = 0; i < 3; i++) {
      (worker as any).lastAuthCheckTime = 0;
      await (worker as any).runLoopCycle();
      const cfgAfter = db.getConfig();
      assert.equal(cfgAfter.isReadMode, false, `Attempt ${i + 1}: isReadMode MUST stay false (Live Order Mode)`);
      assert.equal(cfgAfter.autoTradeEnabled, true, `Attempt ${i + 1}: autoTradeEnabled MUST stay true`);
    }

    // Reload BotDatabase from disk with isConnected=false and valid credentials -> MUST preserve Live Mode & Auto Trade
    const dbReloaded = new BotDatabase(tmpDir);
    const reloadedCfg = dbReloaded.getConfig();
    assert.equal(reloadedCfg.isReadMode, false, 'Reload with credentials MUST preserve Live Order Mode');
    assert.equal(reloadedCfg.autoTradeEnabled, true, 'Reload with credentials MUST preserve Auto Trade ON');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('29. Strict Exchange-TF Isolation & Domain-Isolated Risk Slots: BOT_VIRTUAL trades never block EXCHANGE_LIVE trades and non-selected TFs never place live orders', async () => {
  const { SmartBotWorker } = await import('../backend/bot/botWorker.js');
  const { BotDatabase } = await import('../backend/database/db.js');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-tf-isolation-test-'));
  try {
    const db = new BotDatabase(tmpDir);
    db.updateConfig({
      apiKey: 'live_key',
      apiSecret: 'live_secret',
      isConnected: true,
      isReadMode: false,
      autoTradeEnabled: true,
      maxOpenTrades: 2,
      maxDailyLoss: 50,
      tradingCapital: 20,
      manualLeverage: 10,
      leverageMode: 'MANUAL',
      botScanningTimeframes: ['15m', '30m', '1h', '4h', '1d'],
      exchangeScanningTimeframes: ['30m', '1h'],
    });

    // Fill maxOpenTrades (2/2) with BOT_VIRTUAL trades + -$100 simulated loss
    for (const [idx, coin] of ['VIRT1USD', 'VIRT2USD'].entries()) {
      db.saveTrade({
        tradeId: `TRD_VIRT_${idx}`,
        setupId: `SUP_VIRT_${idx}`,
        coin,
        side: 'BUY',
        entryPrice: 100,
        quantity: 1,
        leverage: 10,
        capitalUsed: 10,
        sl: 95,
        tp: 115,
        status: 'OPEN',
        executionType: 'BOT_VIRTUAL',
        isExchange: false,
        realizedPnl: -60,
        unrealizedPnl: 0,
        entryTime: new Date().toISOString(),
        timeframe: '15m',
      } as any);
    }

    const placedLiveOrders: any[] = [];
    const worker = new SmartBotWorker(db);
    (worker as any).connectionState = 'CONNECTED';
    (worker as any).cachedAvailableBalance = 500;
    (worker as any).products = [
      { id: 101, symbol: 'SOLUSD', tick_size: '0.01', contract_value: '1', max_leverage_notional: '100000' },
      { id: 102, symbol: 'ADAUSD', tick_size: '0.0001', contract_value: '1', max_leverage_notional: '100000' },
    ];
    (worker as any).liveTickers.set('SOLUSD', { symbol: 'SOLUSD', product_id: 101, close: 150, mark_price: '150' });
    (worker as any).liveTickers.set('ADAUSD', { symbol: 'ADAUSD', product_id: 102, close: 0.5, mark_price: '0.5' });
    (worker as any).client = {
      hasCredentials: () => true,
      getRateLimitBackoffRemainingMs: () => 0,
      setLeverage: async () => ({ success: true }),
      placeOrder: async (payload: any) => {
        placedLiveOrders.push(payload);
        return { order: { id: 888001, average_fill_price: String(payload.limit_price || 150), paid_commission: '0.01' } };
      },
      placeBracketOrder: async () => ({ success: true }),
      getPositions: async () => ({ positions: [] }),
      getOrders: async () => ({ orders: [] }),
    };

    // 1. Autonomous 15m setup (NOT in exchangeScanningTimeframes ['30m','1h']) MUST NOT place a live exchange order
    const setup15m: any = {
      id: 'SUP_ADA_15M',
      coin: 'ADAUSD',
      productId: 102,
      timeframe: '15m',
      direction: 'BUY/LONG',
      entryPrice: 0.5,
      triggerPrice: 0.5,
      currentPrice: 0.5,
      sl: 0.48,
      tp1: 0.54,
      tp2: 0.58,
      riskReward: 4,
      score: 92,
      status: 'TRIGGERED',
      createdAt: new Date().toISOString(),
    };
    await worker.executeSetupTrade(setup15m, false);
    assert.equal(placedLiveOrders.length, 0, '15m setup outside exchangeScanningTimeframes MUST NEVER place a live Delta order');

    // 2. Autonomous 1h setup (IN exchangeScanningTimeframes ['30m','1h']) MUST execute LIVE despite 2 open BOT_VIRTUAL trades & -$120 virtual loss
    const setup1h: any = {
      id: 'SUP_SOL_1H',
      coin: 'SOLUSD',
      productId: 101,
      timeframe: '1h',
      direction: 'BUY/LONG',
      entryPrice: 150,
      triggerPrice: 150,
      currentPrice: 150,
      sl: 145,
      tp1: 160,
      tp2: 170,
      riskReward: 4,
      score: 94,
      status: 'TRIGGERED',
      createdAt: new Date().toISOString(),
    };
    const res1h = await worker.executeSetupTrade(setup1h, false);
    assert.equal(res1h.success, true, `1h live setup should succeed despite BOT_VIRTUAL slots/losses: ${res1h.error || ''}`);
    assert.equal(placedLiveOrders.length, 1, '1h setup inside exchangeScanningTimeframes MUST place a live order on Delta Exchange');
    assert.equal(placedLiveOrders[0].product_id, 101);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('30. Rate-Limit Backoff Protection: HTTP 429 pauses background candle bursts so position sync stays fresh (<15s)', async () => {
  const { SmartBotWorker } = await import('../backend/bot/botWorker.js');
  const { BotDatabase } = await import('../backend/database/db.js');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-backoff-test-'));
  try {
    const db = new BotDatabase(tmpDir);
    db.updateConfig({
      scanningTimeframe: '1h',
      botScanningTimeframes: ['1h'],
      exchangeScanningTimeframes: ['1h'],
    });
    const worker = new SmartBotWorker(db);
    (worker as any).products = [
      { id: 1, symbol: 'BTCUSD', contract_type: 'perpetual_futures', trading_status: 'operational', tick_size: '0.5', contract_value: '0.001' },
    ];
    (worker as any).lastProductsRefreshTime = Date.now();
    (worker as any).liveTickers.set('BTCUSD', {
      symbol: 'BTCUSD',
      product_id: 1,
      contract_type: 'perpetual_futures',
      close: 90000,
      mark_price: '90000',
      volume: 1000,
      turnover: 90000000,
    });

    let candleCalls = 0;
    (worker as any).client = {
      hasCredentials: () => true,
      getRateLimitBackoffRemainingMs: () => 12000,
      getProducts: async () => ({ products: [] }),
      getCandles: async () => {
        candleCalls++;
        return { candles: [] };
      },
    };

    await worker.scanAndCreateSetups();
    assert.equal(candleCalls, 0, 'scanAndCreateSetups MUST pause candle bursts while HTTP 429 backoff is active');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('31. BABABUSD Auto Close Self-Heal & Lock Decoupling: Slow getOrders never stalls fast position sync and live retry recomputes fresh PnL to Auto Close immediately', async () => {
  const { SmartBotWorker } = await import('../backend/bot/botWorker.js');
  const { BotDatabase } = await import('../backend/database/db.js');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-bababusd-autoclose-test-'));
  try {
    const db = new BotDatabase(tmpDir);
    db.updateConfig({
      apiKey: 'live_key',
      apiSecret: 'live_secret',
      isConnected: true,
      isReadMode: false,
      autoTradeEnabled: true,
      autoCloseOnExchangeEnabled: true,
      autoCloseProfitPnlPercent: 50,
      autoCloseLossPnlPercent: 40,
      autoCloseLotMode: 'ALL',
    });

    db.saveTrade({
      tradeId: 'TRD_BABABUSD_1',
      setupId: 'SUP_BABABUSD_1',
      coin: 'BABABUSD',
      productId: 5511,
      side: 'BUY',
      entryPrice: 100,
      actualFillPrice: 100,
      currentPrice: 100,
      quantity: 1,
      leverage: 10,
      margin: 10,
      capitalUsed: 10,
      sl: 90,
      tp: 130,
      unrealizedPnl: 0,
      pnlPercent: 0,
      status: 'OPEN',
      executionType: 'EXCHANGE_LIVE',
      isExchange: true,
      entryTime: new Date().toISOString(),
      timeframe: '1h',
    } as any);

    let posCalls = 0;
    let releaseSlowOrders: (() => void) | null = null;
    const slowOrdersPromise = new Promise<void>((resolve) => {
      releaseSlowOrders = resolve;
    });
    const closedOrders: any[] = [];

    const worker = new SmartBotWorker(db);
    (worker as any).isRunning = true;
    (worker as any).connectionState = 'CONNECTED';
    (worker as any).lastAuthError = '';
    (worker as any).products = [
      { id: 5511, symbol: 'BABABUSD', tick_size: '0.01', contract_value: '1' },
    ];
    (worker as any).client = {
      hasCredentials: () => true,
      getRateLimitBackoffRemainingMs: () => 0,
      getPositions: async () => {
        posCalls++;
        return {
          positions: [
            {
              product_id: 5511,
              product_symbol: 'BABABUSD',
              size: '1',
              entry_price: '100',
              mark_price: '105.5',
              margin: '10',
              unrealized_pnl: '5.5', // +55% ROE (>= +50% target)
            },
          ],
        };
      },
      getOrders: async () => {
        await slowOrdersPromise;
        return { orders: [] };
      },
      getFills: async () => ({ fills: [] }),
      cancelAllOrdersForProduct: async () => ({ success: true }),
      placeOrder: async (payload: any) => {
        closedOrders.push(payload);
        return { order: { id: 99001, average_fill_price: '105.5', paid_commission: '0.01' } };
      },
    };

    // 1. Even while /v2/orders hangs, syncPositionsFast() MUST resolve fast and release its lock
    await Promise.race([
      worker.syncPositionsFast(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('syncPositionsFast blocked on slow getOrders!')), 1000)),
    ]);
    assert.equal(posCalls, 1);
    assert.equal((worker as any).inFlightPositionSync, null, 'inFlightPositionSync MUST be released immediately');

    // 2. Simulate stale timestamp (>15s old) while bot is running -> monitorActiveTrades MUST self-heal, recompute +55% PnL, and Auto Close!
    (worker as any).lastPositionSyncTime = Date.now() - 20000;
    (worker as any).lastAutoCloseRetrySyncAt = 0;
    await (worker as any).monitorActiveTrades();

    assert.equal(closedOrders.length, 1, 'Self-healed BABABUSD position hitting +55% ROE MUST Auto Close immediately');
    assert.equal(db.getTrades().find((t) => t.tradeId === 'TRD_BABABUSD_1')?.status, 'CLOSED');
    assert.ok(posCalls >= 2, `Expected at least 2 position sync calls (initial + self-heal retry), got ${posCalls}`);

    releaseSlowOrders?.();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('32. Updated Expiry Windows (15m=3h, 30m=6h, 1h=13h, 4h=50h) & 2x Setup Re-Verification Reject vs Keep Toggle', async () => {
  const { FutureSetupEngine } = await import('../backend/strategies/futureSetupEngine.js');
  const { SmartBotWorker } = await import('../backend/bot/botWorker.js');
  const { BotDatabase } = await import('../backend/database/db.js');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');

  // 1. Verify exact expiryMs values across 15m, 30m, 1h, 4h
  const engineSrc = fs.readFileSync(path.join(process.cwd(), 'backend/strategies/futureSetupEngine.ts'), 'utf8');
  assert.match(engineSrc, /'15m':[\s\S]*?expiryMs:\s*3\s*\*\s*3600\s*\*\s*1000/);
  assert.match(engineSrc, /'30m':[\s\S]*?expiryMs:\s*6\s*\*\s*3600\s*\*\s*1000/);
  assert.match(engineSrc, /'1h':[\s\S]*?expiryMs:\s*13\s*\*\s*3600\s*\*\s*1000/);
  assert.match(engineSrc, /'4h':[\s\S]*?expiryMs:\s*50\s*\*\s*3600\s*\*\s*1000/);

  // Confirm waiting setup cap was removed from botWorker.ts
  const workerSrc = fs.readFileSync(path.join(process.cwd(), 'backend/bot/botWorker.ts'), 'utf8');
  assert.equal(workerSrc.includes('MAX_WAITING_SETUPS_PER_TF'), false, 'Waiting setup cap must be removed');

  // 2. Test 2x Setup Re-Verification both OFF (Reject & Rescan) and ON (Keep & Order Normally)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-double-verify-test-'));
  try {
    const db = new BotDatabase(tmpDir);
    db.updateConfig({
      doubleVerifyEnabled: true,
      doubleVerifyKeepIfInvalid: false,
      doubleVerifyIntervalMinutes: 1,
      pcdEnabled: false,
    });

    const oldCreatedAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    db.saveSetup({
      id: 'SUP_DV_REJECT',
      coin: 'ETHUSD',
      productId: 2,
      timeframe: '1h',
      direction: 'BUY/LONG',
      entryPrice: 3000,
      triggerPrice: 3000,
      currentPrice: 2990,
      sl: 2900,
      tp1: 3150,
      tp2: 3300,
      riskReward: 3,
      score: 92,
      status: 'WATCHING',
      reVerifyStatus: 'PENDING',
      reVerifyCount: 0,
      createdAt: oldCreatedAt,
      setupExpiration: new Date(Date.now() + 10 * 3600 * 1000).toISOString(),
    } as any);

    // Flat chop candles -> 2nd evaluation returns null (invalid)
    const nowSec = Math.floor(Date.now() / 1000);
    const chopCandles = Array.from({ length: 60 }, (_, i) => ({
      time: (nowSec - (60 - i) * 3600) * 1000,
      open: 3000,
      high: 3002,
      low: 2998,
      close: 3000 + (i % 2 === 0 ? 1 : -1),
      volume: 100,
    }));

    const worker = new SmartBotWorker(db);
    (worker as any).products = [
      { id: 2, symbol: 'ETHUSD', tick_size: '0.5', contract_value: '0.01', trading_status: 'operational' },
    ];
    (worker as any).liveTickers.set('ETHUSD', {
      symbol: 'ETHUSD',
      product_id: 2,
      close: 3000,
      mark_price: '3000',
      volume: 50000,
      turnover: 5000000,
    });
    (worker as any).client = {
      hasCredentials: () => false,
      getRateLimitBackoffRemainingMs: () => 0,
      getCandles: async () => ({ candles: chopCandles }),
      getOrderbook: async () => ({ buy: [], sell: [] }),
    };

    // Pass 1: doubleVerifyKeepIfInvalid = false -> MUST reject & invalidate setup so coin re-scans fresh
    const res1 = await worker.reVerifyPendingSetups();
    assert.equal(res1.checked, 1);
    assert.equal(res1.rejected, 1);
    const afterReject = db.getSetups().find((s) => s.id === 'SUP_DV_REJECT');
    assert.equal(afterReject?.status, 'INVALIDATED');
    assert.equal(afterReject?.reVerifyStatus, 'INVALIDATED');

    // Pass 2: doubleVerifyKeepIfInvalid = true -> MUST NOT reject, keep WATCHING as FAILED_KEPT
    (worker as any).products.push({ id: 3, symbol: 'SOLUSD', tick_size: '0.01', contract_value: '1', trading_status: 'operational' });
    (worker as any).liveTickers.set('SOLUSD', {
      symbol: 'SOLUSD',
      product_id: 3,
      close: 150,
      mark_price: '150',
      volume: 50000,
      turnover: 5000000,
    });
    db.updateConfig({ doubleVerifyKeepIfInvalid: true });
    db.saveSetup({
      id: 'SUP_DV_KEEP',
      coin: 'SOLUSD',
      productId: 3,
      timeframe: '1h',
      direction: 'BUY/LONG',
      entryPrice: 150,
      triggerPrice: 150,
      currentPrice: 149,
      sl: 145,
      tp1: 158,
      tp2: 166,
      riskReward: 3.2,
      score: 92,
      status: 'WATCHING',
      reVerifyStatus: 'PENDING',
      reVerifyCount: 0,
      createdAt: oldCreatedAt,
      setupExpiration: new Date(Date.now() + 10 * 3600 * 1000).toISOString(),
    } as any);

    const res2 = await worker.reVerifyPendingSetups();
    assert.equal(res2.checked, 1);
    assert.equal(res2.kept, 1);
    assert.equal(res2.rejected, 0);
    const afterKeep = db.getSetups().find((s) => s.id === 'SUP_DV_KEEP');
    assert.equal(afterKeep?.status, 'WATCHING', 'Keep toggle ON must NOT reject the setup');
    assert.equal(afterKeep?.reVerifyStatus, 'FAILED_KEPT');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  assert.ok(FutureSetupEngine);
});





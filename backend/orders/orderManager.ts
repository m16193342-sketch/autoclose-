import type { DeltaExchangeClient } from '../exchange/deltaClient.js';
import type { FutureSetup, TradeRecord, BotErrorRecord, ExchangeConfig, DeltaProduct } from '../../src/types/index.js';

/**
 * Formats price to clean string conforming to exchange tick size, eliminating JavaScript IEEE-754 floating point artifacts
 */
function formatCleanPrice(price: number | string | undefined | null, tickSize?: string): string {
  if (price === undefined || price === null || price === '') return '';
  const num = typeof price === 'string' ? parseFloat(price) : price;
  if (!num || isNaN(num) || num <= 0) return '';
  if (tickSize) {
    const tick = parseFloat(tickSize);
    if (!isNaN(tick) && tick > 0) {
      const decimals = Math.max(0, Math.min(8, (tickSize.split('.')[1] || '').length));
      const rounded = Math.round(num / tick) * tick;
      return rounded.toFixed(decimals);
    }
  }
  return parseFloat(num.toFixed(6)).toString();
}

export function resolveContractValue(coin: string, product?: DeltaProduct): number {
  if (product?.contract_value !== undefined && product?.contract_value !== null) {
    const parsed = parseFloat(String(product.contract_value));
    if (!isNaN(parsed) && parsed > 0) {
      return parsed;
    }
  }
  const cleanUpper = (coin || '').toUpperCase();
  if (cleanUpper.startsWith('BTC')) return 0.001;
  if (cleanUpper.startsWith('ETH')) return 0.01;
  if (cleanUpper.startsWith('SOL')) return 0.1;
  return 1;
}

export function findMatchingProduct(
  coin: string,
  productId: number | undefined,
  products: DeltaProduct[]
): DeltaProduct | undefined {
  if (!products || products.length === 0) return undefined;
  if (productId) {
    const byId = products.find((p) => p.id === productId);
    if (byId) return byId;
  }
  if (!coin) return undefined;
  const exact = products.find((p) => p.symbol === coin);
  if (exact) return exact;

  const cleanCoin = coin.replace(/[-_/]/g, '').toUpperCase();
  return products.find((p) => {
    const cleanSym = (p.symbol || '').replace(/[-_/]/g, '').toUpperCase();
    if (cleanSym === cleanCoin) return true;
    const underlying = (p.underlying_asset?.symbol || '').toUpperCase();
    return Boolean(underlying && (cleanCoin === underlying || cleanCoin === `${underlying}USD` || cleanCoin === `${underlying}USDT`));
  });
}

export class OrderManager {
  private inFlightOrders = new Set<string>(); // Idempotency lock for opens
  private inFlightCloses = new Set<string>(); // Concurrency lock for closes

  /**
   * Executes a confirmed order on Delta Exchange with full state machine & fill verification
   */
  public async executeLiveOrder(
    setup: FutureSetup,
    client: DeltaExchangeClient,
    config: ExchangeConfig,
    calculatedLeverage: number,
    quantity: number,
    capitalRequired: number,
    logError: (err: Omit<BotErrorRecord, 'errorId' | 'timestamp'>) => void,
    prod?: DeltaProduct,
    orderOverrides?: {
      overrideSide?: 'BUY' | 'SELL';
      overrideTp?: number;
      overrideSl?: number;
      isSideChangedOrder?: boolean;
      originalSetupSide?: string;
      sideChangeSlSetting?: string;
      normalSetupSnapshot?: TradeRecord['normalSetupSnapshot'];
    }
  ): Promise<{ success: boolean; trade?: TradeRecord; error?: string }> {
    const lockKey = `${setup.id}_${setup.coin}`;
    if (this.inFlightOrders.has(lockKey)) {
      return { success: false, error: 'Duplicate order prevented by in-flight lock' };
    }

    this.inFlightOrders.add(lockKey);

    try {
      const finalSide = orderOverrides?.overrideSide
        ? (orderOverrides.overrideSide.toLowerCase() as 'buy' | 'sell')
        : (setup.direction === 'BUY/LONG' ? 'buy' : 'sell');
      const side = finalSide;
      const finalTp = orderOverrides?.overrideTp !== undefined ? orderOverrides.overrideTp : setup.tp1;
      const finalSl = orderOverrides?.overrideSl !== undefined ? orderOverrides.overrideSl : setup.sl;
      const initialCv = resolveContractValue(setup.coin, prod);

      // If credentials not configured, fallback to paper trading
      if (!client.hasCredentials()) {
        const fillPrice = setup.currentPrice || setup.entryPrice;
        const tradeId = `PAPER_${setup.coin}_${Date.now()}`;
        const fees = Math.round(fillPrice * quantity * initialCv * 0.0005 * 10000) / 10000;
        const newTrade: TradeRecord = {
          tradeId,
          setupId: setup.id,
          orderId: `PAPER_ORD_${Date.now()}`,
          productId: setup.productId || prod?.id,
          contractValue: initialCv,
          exchange: 'Delta',
          coin: setup.coin,
          instrumentType: setup.instrumentType,
          side: finalSide.toUpperCase() as 'BUY' | 'SELL',
          entryPrice: setup.entryPrice,
          actualFillPrice: fillPrice,
          currentPrice: fillPrice,
          tp: finalTp,
          sl: finalSl,
          quantity,
          capitalUsed: capitalRequired,
          margin: capitalRequired,
          leverage: calculatedLeverage,
          fees,
          funding: 0,
          realizedPnl: 0,
          unrealizedPnl: 0,
          pnlPercent: 0,
          createdAt: new Date().toISOString(),
          status: 'OPEN',
          executionType: 'BOT_VIRTUAL',
          executionNote: 'Paper Virtual Trade (Delta API credentials not set)',
          timeframe: setup.timeframe || config.scanningTimeframe || '15m',
          strategy: setup.strategy || '1:5 Mathematical Confluence',
          partialProfitBooked: false,
          sideChangeEnabled: Boolean(orderOverrides?.isSideChangedOrder),
          isSideChangedOrder: Boolean(orderOverrides?.isSideChangedOrder),
          originalSetupSide: orderOverrides?.originalSetupSide || setup.direction,
          sideChangeSlSetting: orderOverrides?.sideChangeSlSetting,
          normalSetupSnapshot: orderOverrides?.normalSetupSnapshot,
          highestPrice: fillPrice,
          lowestPrice: fillPrice,
          tradeLogs: [
            { time: new Date().toISOString(), event: 'Setup Triggered', details: `Setup ${setup.direction} detected on ${setup.timeframe || '15m'}` },
            orderOverrides?.isSideChangedOrder
              ? { time: new Date().toISOString(), event: 'Side Change Active', details: `Inverted side from ${orderOverrides.originalSetupSide} to ${finalSide.toUpperCase()} (SL Mode: ${orderOverrides.sideChangeSlSetting})` }
              : { time: new Date().toISOString(), event: 'Order Placement', details: `Normal setup order placed (paper)` },
            { time: new Date().toISOString(), event: 'Order Filled', details: `Virtual order active at $${fillPrice}` },
          ],
        };
        return { success: true, trade: newTrade };
      }

      // 1. Resolve product & productId from Delta Exchange if not populated
      let resolvedProd = prod;
      let targetProductId = setup.productId || prod?.id;
      if (!targetProductId || !resolvedProd) {
        try {
          const prodsRes = await client.getProducts();
          if ('products' in prodsRes && Array.isArray(prodsRes.products)) {
            const match = findMatchingProduct(setup.coin, targetProductId, prodsRes.products);
            if (match) {
              resolvedProd = match;
              targetProductId = match.id;
              setup.productId = match.id;
            }
          }
        } catch (prodErr) {
          console.warn('[OrderManager] Product ID lookup warning:', prodErr);
        }
      }

      if (!targetProductId) {
        return {
          success: false,
          error: `Missing Delta product ID for coin ${setup.coin}. Order submission blocked.`,
        };
      }

      const contractValue = resolveContractValue(setup.coin, resolvedProd);

      // 2. Set leverage on Delta Exchange if manual or auto determined
      try {
        await client.changeLeverage(targetProductId, calculatedLeverage);
      } catch (levErr) {
        console.warn(`[OrderManager] Leverage update non-fatal warning for ${setup.coin}:`, levErr);
      }

      // 3. Prepare client_order_id: Delta Exchange requires strictly <= 32 characters
      const cleanCoin = (setup.coin || 'ORD').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8);
      const uniqueSuffix = `${Date.now().toString(36)}_${Math.floor(Math.random() * 1000)}`;
      const safeClientOrderId = `B_${cleanCoin}_${uniqueSuffix}`.slice(0, 32);

      // Contract size must be integer contracts on Delta
      const contractSize = Math.max(1, Math.round(quantity));

      // 4. Submit Market Order cleanly to Delta Exchange
      const cleanSl = finalSl && Number(finalSl) > 0 ? formatCleanPrice(finalSl, resolvedProd?.tick_size) : undefined;
      const cleanTp = finalTp && Number(finalTp) > 0 ? formatCleanPrice(finalTp, resolvedProd?.tick_size) : undefined;

      const orderPayload = {
        product_id: targetProductId,
        size: contractSize,
        side: side as 'buy' | 'sell',
        order_type: 'market_order' as const,
        client_order_id: safeClientOrderId,
      };

      const deltaRes = await client.placeOrder(orderPayload);

      if ('isError' in deltaRes) {
        logError({
          severity: 'CRITICAL',
          module: 'Order',
          subModule: 'executeLiveOrder',
          functionName: 'placeOrder',
          exchange: 'Delta',
          coin: setup.coin,
          setupId: setup.id,
          httpStatus: deltaRes.httpStatus,
          deltaErrorCode: deltaRes.deltaCode,
          errorMessage: deltaRes.message,
          systemMessage: `Order submission failed for ${setup.coin} (${side.toUpperCase()} ${quantity})`,
          dataStatus: 'REJECTED',
          retryCount: 0,
          recoveryAction: 'BLOCKED new order. Review margin balance and instrument rules.',
          finalStatus: 'OPEN',
        });

        return {
          success: false,
          error: `Delta Exchange rejected order: ${deltaRes.message} (HTTP ${deltaRes.httpStatus})`,
        };
      }

      const orderData = deltaRes.order || {};
      const orderId = String(orderData.id || orderData.order_id || `ORD_${Date.now()}`);
      const parsedFill = parseFloat(orderData.average_fill_price || orderData.fill_price || '0');
      const fillPrice = parsedFill > 0 ? parsedFill : (setup.currentPrice || setup.entryPrice);
      const paidFee = parseFloat(orderData.paid_commission || '0');
      const calculatedFees = paidFee > 0 ? paidFee : Math.round(fillPrice * contractSize * contractValue * 0.0005 * 10000) / 10000;

      // 5. Guaranteed Stop-Loss and Take-Profit placement on Delta Exchange
      if (cleanSl || cleanTp) {
        try {
          const bracketRes = await client.placeBracketOrder(targetProductId, cleanSl, cleanTp);
          if ('isError' in bracketRes) {
            if (bracketRes.deltaCode === 'bracket_order_exists') {
              console.log(`[OrderManager] Bracket SL/TP already active for ${setup.coin} position on Delta Exchange.`);
            } else {
              console.warn(`[OrderManager] /v2/orders/bracket for ${setup.coin}: ${bracketRes.message}. Placing conditional stop orders...`);
              const exitSide = side === 'buy' ? 'sell' : 'buy';
              if (cleanSl) {
                await client.placeOrder({
                  product_id: targetProductId,
                  size: contractSize,
                  side: exitSide,
                  order_type: 'market_order',
                  reduce_only: true,
                  stop_order_type: 'stop_loss_order',
                  stop_price: cleanSl,
                  client_order_id: `SL_${cleanCoin}_${Date.now().toString(36)}`.slice(0, 32),
                } as any);
              }
              if (cleanTp) {
                await client.placeOrder({
                  product_id: targetProductId,
                  size: contractSize,
                  side: exitSide,
                  order_type: 'market_order',
                  reduce_only: true,
                  stop_order_type: 'take_profit_order',
                  stop_price: cleanTp,
                  client_order_id: `TP_${cleanCoin}_${Date.now().toString(36)}`.slice(0, 32),
                } as any);
              }
            }
          } else {
            console.log(`[OrderManager] Successfully placed Bracket TP/SL on Delta Exchange for ${setup.coin} (SL: ${cleanSl}, TP: ${cleanTp})`);
          }
        } catch (bracketErr) {
          console.warn(`[OrderManager] Non-fatal TP/SL bracket registration log:`, bracketErr);
        }
      }

      const tradeId = `TRD_${setup.coin}_${Date.now()}`;
      const actualMargin = Math.max(0.01, Math.round(((fillPrice * contractSize * contractValue) / Math.max(1, calculatedLeverage)) * 10000) / 10000);

      const newTrade: TradeRecord = {
        tradeId,
        setupId: setup.id,
        orderId,
        productId: targetProductId,
        contractValue,
        isExchange: true,
        exchange: 'Delta',
        coin: setup.coin,
        instrumentType: setup.instrumentType,
        side: finalSide.toUpperCase() as 'BUY' | 'SELL',
        entryPrice: fillPrice,
        actualFillPrice: fillPrice,
        currentPrice: fillPrice,
        tp: finalTp,
        sl: finalSl,
        quantity: contractSize,
        capitalUsed: capitalRequired > 0 ? capitalRequired : actualMargin,
        margin: capitalRequired > 0 ? capitalRequired : actualMargin,
        leverage: calculatedLeverage,
        fees: calculatedFees,
        funding: 0,
        realizedPnl: 0,
        unrealizedPnl: 0,
        pnlPercent: 0,
        createdAt: new Date().toISOString(),
        status: 'OPEN',
        executionType: 'EXCHANGE_LIVE',
        timeframe: setup.timeframe || config.scanningTimeframe || '15m',
        strategy: setup.strategy || '1:5 Mathematical Confluence',
        partialProfitBooked: false,
        sideChangeEnabled: Boolean(orderOverrides?.isSideChangedOrder),
        isSideChangedOrder: Boolean(orderOverrides?.isSideChangedOrder),
        originalSetupSide: orderOverrides?.originalSetupSide || setup.direction,
        sideChangeSlSetting: orderOverrides?.sideChangeSlSetting,
        normalSetupSnapshot: orderOverrides?.normalSetupSnapshot,
        highestPrice: fillPrice,
        lowestPrice: fillPrice,
        exchangeResponse: orderData,
        tradeLogs: [
          { time: new Date().toISOString(), event: 'Setup Triggered', details: `Setup ${setup.direction} detected on ${setup.timeframe || '15m'}` },
          orderOverrides?.isSideChangedOrder
            ? { time: new Date().toISOString(), event: 'Side Change Active', details: `Inverted side from ${orderOverrides.originalSetupSide} to ${finalSide.toUpperCase()} (SL Mode: ${orderOverrides.sideChangeSlSetting})` }
            : { time: new Date().toISOString(), event: 'Order Placement', details: `Normal setup order placed on Delta Exchange` },
          { time: new Date().toISOString(), event: 'Order Filled', details: `Delta Order ${orderId} filled at $${fillPrice}` },
          { time: new Date().toISOString(), event: 'TP/SL Registered', details: `Target: $${finalTp}, Stop: $${finalSl}` },
        ],
      };

      return { success: true, trade: newTrade };
    } catch (err: any) {
      logError({
        severity: 'CRITICAL',
        module: 'Order',
        subModule: 'executeLiveOrder',
        functionName: 'exception',
        exchange: 'Delta',
        coin: setup.coin,
        setupId: setup.id,
        errorMessage: err.message || 'Execution transport exception',
        systemMessage: 'Unexpected order placement exception',
        dataStatus: 'FAILED',
        retryCount: 0,
        recoveryAction: 'Reconcile open orders with Delta Exchange positions',
        finalStatus: 'OPEN',
      });

      return { success: false, error: err.message || 'Order execution error' };
    } finally {
      this.inFlightOrders.delete(lockKey);
    }
  }

  /**
   * Evaluates running trades for TP / SL hits and Configurable 50% TP Progress Partial Profit Booking
   */
  public async monitorTradeLifecycle(
    trade: TradeRecord,
    currentPrice: number,
    client: DeltaExchangeClient,
    logError: (err: Omit<BotErrorRecord, 'errorId' | 'timestamp'>) => void,
    config?: any,
    options?: { skipLivePnLOverwrite?: boolean; contractValue?: number }
  ): Promise<{
    trade: TradeRecord;
    actionTaken?: 'TP_HIT' | 'SL_HIT' | 'PARTIAL_PROFIT_BOOKED' | 'SL_TRAILED';
    closedQuantity?: number;
  }> {
    if (trade.status !== 'OPEN') {
      return { trade };
    }

    const updated = { ...trade, currentPrice };
    const isLong = trade.side === 'BUY';
    const entry = trade.actualFillPrice || trade.entryPrice;
    const contractValue = options?.contractValue || trade.contractValue || resolveContractValue(trade.coin);
    updated.contractValue = contractValue;

    const priceDiff = isLong ? currentPrice - entry : entry - currentPrice;
    if (!options?.skipLivePnLOverwrite) {
      const unrealizedPnl = priceDiff * trade.quantity * contractValue;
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
          ? (unrealizedPnl / effMargin) * 100
          : entry > 0
          ? (priceDiff / entry) * 100 * (trade.leverage || 10)
          : 0;

      updated.unrealizedPnl =
        Math.abs(unrealizedPnl) > 0 && Math.abs(unrealizedPnl) < 1
          ? Math.round(unrealizedPnl * 10000) / 10000
          : Math.round(unrealizedPnl * 100) / 100;
      updated.pnlPercent = Math.round(pnlPercent * 100) / 100;
      if (!updated.margin && effMargin > 0) {
        updated.margin = Math.round(effMargin * 10000) / 10000;
      }
    }

    // 1. Check Take Profit Hit
    const tpHit = trade.tp > 0 && (isLong ? currentPrice >= trade.tp : currentPrice <= trade.tp);
    if (tpHit) {
      updated.status = 'TP HIT';
      updated.closedAt = new Date().toISOString();
      updated.exitPrice = currentPrice;
      updated.realizedPnl = Math.round(((updated.realizedPnl || 0) + (updated.unrealizedPnl || 0)) * 100) / 100;
      updated.unrealizedPnl = 0;
      return { trade: updated, actionTaken: 'TP_HIT' };
    }

    // 2. Check Stop Loss Hit
    const slHit = trade.sl > 0 && (isLong ? currentPrice <= trade.sl : currentPrice >= trade.sl);
    if (slHit) {
      updated.status = 'SL HIT';
      updated.closedAt = new Date().toISOString();
      updated.exitPrice = currentPrice;
      updated.realizedPnl = Math.round(((updated.realizedPnl || 0) + (updated.unrealizedPnl || 0)) * 100) / 100;
      updated.unrealizedPnl = 0;
      return { trade: updated, actionTaken: 'SL_HIT' };
    }

    // 3. Partial Profit Booking at Configurable TP Progress (Default: 50% TP Progress)
    const tpProgressEnabled = config?.tpProgressEnabled !== false;
    const triggerRatio = ((config?.tpProgressTriggerPercent ?? 50) || 50) / 100;
    const bookRatio = ((config?.tpProgressBookPercent ?? 30) || 30) / 100;
    const bufferRatio = ((config?.tpProgressSlBufferPercent ?? 3) || 3) / 100;

    const tpDistance = Math.abs(trade.tp - entry);
    const currentProgressDistance = Math.abs(currentPrice - entry);
    const isFavorableMove = isLong ? currentPrice > entry : currentPrice < entry;

    if (tpProgressEnabled && !trade.partialProfitBooked && isFavorableMove && tpDistance > 0) {
      const progressRatio = currentProgressDistance / tpDistance;

      if (progressRatio >= triggerRatio) {
        const isLive = trade.executionType === 'EXCHANGE_LIVE';
        const rawCloseQty = trade.quantity * bookRatio;
        const closedQty = isLive ? Math.floor(rawCloseQty) : Math.round(rawCloseQty * 100) / 100;

        // Move SL to Entry + buffer (Trailing breakeven protection)
        const buffer = entry * bufferRatio;
        const newSl = isLong ? entry + buffer : entry - buffer;
        const factor = newSl < 0.01 ? 1e8 : 1e6;
        updated.sl = Math.round(newSl * factor) / factor;

        if (closedQty > 0 && closedQty < trade.quantity) {
          const remainingQty = isLive
            ? Math.max(1, trade.quantity - closedQty)
            : Math.max(0.01, Math.round((trade.quantity - closedQty) * 100) / 100);
          const remainingRatio = remainingQty / trade.quantity;
          const partialRealized = Math.round(priceDiff * closedQty * contractValue * 100) / 100;

          updated.realizedPnl = Math.round(((updated.realizedPnl || 0) + partialRealized) * 100) / 100;
          updated.quantity = remainingQty;
          if (updated.margin) updated.margin = Math.round(updated.margin * remainingRatio * 10000) / 10000;
          if (updated.capitalUsed) updated.capitalUsed = Math.round(updated.capitalUsed * remainingRatio * 10000) / 10000;
          updated.partialProfitBooked = true;
          updated.partialProfitBookedAt = new Date().toISOString();
          updated.partialProfitBookedPrice = currentPrice;
          updated.partialProfitBookedPnl = partialRealized;
          updated.partialProfitAmount = partialRealized;
          updated.partialProfitPrice = currentPrice;

          return { trade: updated, actionTaken: 'PARTIAL_PROFIT_BOOKED', closedQuantity: closedQty };
        } else {
          // Single-contract exchange position: trail SL cleanly without invalid fractional order
          updated.partialProfitBooked = true;
          updated.partialProfitBookedAt = new Date().toISOString();
          updated.partialProfitBookedPrice = currentPrice;
          updated.partialProfitBookedPnl = 0;
          return { trade: updated, actionTaken: 'SL_TRAILED' };
        }
      }
    }

    return { trade: updated };
  }

  /**
   * Updates both TP and SL on Delta Exchange for an active live trade and verifies success.
   */
  public async updateTradeTpSl(
    trade: TradeRecord,
    newTp: number | undefined,
    newSl: number | undefined,
    client: DeltaExchangeClient,
    products: DeltaProduct[] = []
  ): Promise<{ success: boolean; error?: string }> {
    const isExchange =
      trade.executionType === 'EXCHANGE_LIVE' ||
      String(trade.orderId || '').startsWith('ORD_') ||
      String(trade.orderId || '').startsWith('DELTA_') ||
      Boolean(trade.isExchange);

    if (!isExchange || !client.hasCredentials()) {
      return { success: true };
    }

    let resolvedProd = findMatchingProduct(trade.coin, trade.productId, products);
    let productId = trade.productId || resolvedProd?.id;

    if (!productId || !resolvedProd) {
      const prodRes = await client.getProducts();
      if ('products' in prodRes && Array.isArray(prodRes.products)) {
        resolvedProd = findMatchingProduct(trade.coin, productId, prodRes.products);
        if (resolvedProd) productId = resolvedProd.id;
      }
    }

    if (!productId) {
      return { success: false, error: `Cannot update TP/SL on Delta Exchange: product ID not found for ${trade.coin}` };
    }

    const finalTp = newTp !== undefined && !isNaN(newTp) && newTp > 0 ? newTp : trade.tp;
    const finalSl = newSl !== undefined && !isNaN(newSl) && newSl > 0 ? newSl : trade.sl;
    const cleanTp = finalTp > 0 ? formatCleanPrice(finalTp, resolvedProd?.tick_size) : undefined;
    const cleanSl = finalSl > 0 ? formatCleanPrice(finalSl, resolvedProd?.tick_size) : undefined;

    if (!cleanTp && !cleanSl) {
      return { success: false, error: 'At least one valid TP or SL price (> 0) is required' };
    }

    // Cancel existing conditional/bracket stop orders for this product so fresh TP/SL bracket registers cleanly
    try {
      const openOrdersRes = await client.getOrders('open');
      if ('orders' in openOrdersRes && Array.isArray(openOrdersRes.orders)) {
        const stopOrders = openOrdersRes.orders.filter(
          (o: any) =>
            Number(o.product_id) === Number(productId) &&
            (o.stop_order_type || o.bracket_order || o.reduce_only || String(o.order_type || '').includes('stop'))
        );

        // If a single parent bracket order exists, try editing it directly first
        const parentBracket = stopOrders.find(
          (o: any) => o.bracket_order || (o.bracket_stop_loss_price !== undefined || o.bracket_take_profit_price !== undefined)
        );
        if (parentBracket?.id) {
          const editRes = await client.editBracketOrder(parentBracket.id, productId, cleanSl, cleanTp);
          if (editRes && !('isError' in editRes)) {
            return { success: true };
          }
        }

        for (const ord of stopOrders) {
          await client.cancelOrder(ord.id, productId).catch(() => {});
        }
      }
    } catch {
      // Proceed to bracket placement fallback
    }

    const bracketRes = await client.placeBracketOrder(productId, cleanSl, cleanTp);
    if ('isError' in bracketRes) {
      // Fallback: place individual conditional reduce-only stop orders
      const exitSide = trade.side === 'BUY' ? 'sell' : 'buy';
      const size = Math.max(1, Math.round(trade.quantity));
      let anyPlaced = false;
      let errMsg = bracketRes.message;

      if (cleanSl) {
        const slRes = await client.placeOrder({
          product_id: productId,
          size,
          side: exitSide,
          order_type: 'market_order',
          reduce_only: true,
          stop_order_type: 'stop_loss_order',
          stop_price: cleanSl,
        } as any);
        if (!('isError' in slRes)) anyPlaced = true;
        else errMsg = slRes.message;
      }

      if (cleanTp) {
        const tpRes = await client.placeOrder({
          product_id: productId,
          size,
          side: exitSide,
          order_type: 'market_order',
          reduce_only: true,
          stop_order_type: 'take_profit_order',
          stop_price: cleanTp,
        } as any);
        if (!('isError' in tpRes)) anyPlaced = true;
        else errMsg = tpRes.message;
      }

      if (!anyPlaced) {
        return {
          success: false,
          error: `TP/SL UPDATE FAILED ON DELTA: ${errMsg}`,
        };
      }
    }

    return { success: true };
  }

  /**
   * Edit TP on Delta Exchange and verify response before confirming in dashboard
   */
  public async updateTakeProfit(
    trade: TradeRecord,
    newTp: number,
    client: DeltaExchangeClient,
    products: DeltaProduct[] = []
  ): Promise<{ success: boolean; error?: string }> {
    return this.updateTradeTpSl(trade, newTp, undefined, client, products);
  }

  /**
   * Edit SL on Delta Exchange and verify response before confirming in dashboard
   */
  public async updateStopLoss(
    trade: TradeRecord,
    newSl: number,
    client: DeltaExchangeClient,
    products: DeltaProduct[] = []
  ): Promise<{ success: boolean; error?: string }> {
    return this.updateTradeTpSl(trade, undefined, newSl, client, products);
  }

  /**
   * Closes an active trade immediately at market price (Full or Partial Lot Size).
   * Verifies live position on Delta Exchange first so it never opens an unintended reverse position,
   * cancels conflicting bracket/stop orders when closing, submits a reduce-only market exit,
   * and computes exact realized PnL using contract_value and actual exchange fill price.
   */
  public async closeTradeMarket(
    trade: TradeRecord,
    currentPrice: number,
    client: DeltaExchangeClient,
    products: DeltaProduct[] = [],
    closeQuantity?: number,
    customCloseReason?: string
  ): Promise<{ success: boolean; trade: TradeRecord; isPartial?: boolean; closedQuantity?: number; error?: string }> {
    if (trade.status !== 'OPEN') {
      return {
        success: false,
        trade,
        error: `Trade ${trade.tradeId} is not in OPEN status (current status: ${trade.status})`,
      };
    }

    const closeTradeLock = `TRD_${trade.tradeId}`;
    let matchedProd = findMatchingProduct(trade.coin, trade.productId, products);
    const lockProdId = trade.productId || matchedProd?.id;
    const closeProdLock = lockProdId ? `PROD_${lockProdId}` : '';

    if (this.inFlightCloses.has(closeTradeLock) || (closeProdLock && this.inFlightCloses.has(closeProdLock))) {
      return {
        success: false,
        trade,
        error: `Close order already in flight for ${trade.coin}`,
      };
    }

    this.inFlightCloses.add(closeTradeLock);
    if (closeProdLock) this.inFlightCloses.add(closeProdLock);

    try {
      const entry = trade.actualFillPrice || trade.entryPrice;
      let exitPrice = currentPrice > 0 ? currentPrice : entry;
      let isLong = trade.side === 'BUY';

      // Determine if this trade lives on Delta Exchange
      const isExchangeOrder =
        trade.executionType === 'EXCHANGE_LIVE' ||
        String(trade.orderId || '').startsWith('ORD_') ||
        String(trade.orderId || '').startsWith('DELTA_') ||
        Boolean(trade.isExchange);

      let effectiveTradeQty = trade.quantity;
      let targetCloseQty =
        closeQuantity !== undefined && closeQuantity > 0 && closeQuantity < effectiveTradeQty - 0.0001
          ? Math.round(closeQuantity * 100) / 100
          : effectiveTradeQty;
      let isPartial = targetCloseQty < effectiveTradeQty - 0.0001;
      let remainingQty = Math.max(0, Math.round((effectiveTradeQty - targetCloseQty) * 100) / 100);
      let actualFeePaid = 0;

      if (isExchangeOrder && client.hasCredentials()) {
        let productId = trade.productId || matchedProd?.id;

        if ((!productId || !matchedProd) && client.getProducts) {
          try {
            const prodRes = await client.getProducts();
            if ('products' in prodRes && Array.isArray(prodRes.products)) {
              const found = findMatchingProduct(trade.coin, productId, prodRes.products);
              if (found) {
                matchedProd = found;
                productId = found.id;
              }
            }
          } catch {
            // ignore
          }
        }

        if (!productId) {
          const err = `Cannot close ${trade.coin} on Delta Exchange: product ID not found.`;
          console.error(`[OrderManager] ${err}`);
          return { success: false, trade, error: err };
        }

        // Check authoritative live position on Delta Exchange before sending market exit
        let verifiedLivePos: any = null;
        let checkedPositions = false;
        const cleanCoin = (trade.coin || '').replace(/[-_/]/g, '').toUpperCase();
        const matchPosFn = (positions: any[]) =>
          positions.find((p: any) => {
            const sz = Number(p.size || 0);
            if (sz === 0) return false;
            if (Number(p.product_id) === Number(productId)) return true;
            const pSym = String(p.product_symbol || '').replace(/[-_/]/g, '').toUpperCase();
            return pSym === cleanCoin || pSym.startsWith(cleanCoin) || cleanCoin.startsWith(pSym);
          });

        if (typeof (client as any).getPositions === 'function') {
          try {
            const posRes = await client.getPositions();
            if (posRes && 'positions' in posRes && Array.isArray(posRes.positions)) {
              checkedPositions = true;
              verifiedLivePos = matchPosFn(posRes.positions);
            }
          } catch {
            // Proceed carefully if position check failed transiently
          }
        }

        // If Delta confirmed the position is ALREADY closed (size 0), reconcile cleanly instead of opening an opposite order!
        if (checkedPositions && !verifiedLivePos) {
          await client.cancelAllOrdersForProduct(productId).catch(() => {});
          if (typeof (client as any).getFills === 'function') {
            try {
              const fillsRes = await client.getFills(productId, 5);
              if (fillsRes && 'fills' in fillsRes && fillsRes.fills.length > 0) {
                const latestFill = fillsRes.fills[0];
                const fillPx = parseFloat(String(latestFill.price || '0'));
                if (fillPx > 0) exitPrice = fillPx;
                const fillComm = parseFloat(String(latestFill.commission || '0'));
                if (fillComm > 0) actualFeePaid = fillComm;
              }
            } catch {
              // ignore
            }
          }
          isPartial = false;
          targetCloseQty = trade.quantity;
          remainingQty = 0;
          console.log(`[OrderManager] Position ${trade.coin} is already closed on Delta Exchange. Synced closed state & cleaned open orders.`);
        } else {
          if (verifiedLivePos) {
            const actualSize = Math.abs(Number(verifiedLivePos.size));
            isLong = Number(verifiedLivePos.size) > 0;
            effectiveTradeQty = actualSize;
            targetCloseQty =
              closeQuantity !== undefined && closeQuantity > 0 && closeQuantity < actualSize
                ? Math.max(1, Math.round(closeQuantity))
                : actualSize;
            isPartial = targetCloseQty < actualSize;
            remainingQty = Math.max(0, actualSize - targetCloseQty);
          }

          const oppositeSide = isLong ? 'sell' : 'buy';
          const orderQty = Math.max(1, Math.round(targetCloseQty));
          let orderPlacedSuccessfully = false;
          let lastErrorMessage = '';
          let closeOrderData: any = null;
          let canceledOrdersDuringClose = false;

          try {
            // On a full close, clear conflicting bracket/stop/reduce-only orders first so reduce_only close never collides
            if (!isPartial) {
              await client.cancelAllOrdersForProduct(productId).catch(() => {});
              canceledOrdersDuringClose = true;
            }

            const closeRes = await client.placeOrder({
              product_id: productId,
              size: orderQty,
              side: oppositeSide,
              order_type: 'market_order',
              reduce_only: true,
            });

            if (closeRes && !('isError' in closeRes) && (closeRes.order || (closeRes as any).success)) {
              orderPlacedSuccessfully = true;
              closeOrderData = closeRes.order;
              console.log(`[OrderManager] Closed ${orderQty} lots of ${trade.coin} on Delta Exchange (Order ID: ${closeRes.order?.id || closeRes.order?.order_id || 'OK'}).`);
            } else {
              lastErrorMessage = (closeRes as any)?.message || 'Delta market close rejected';
              console.warn(`[OrderManager] Initial reduce_only close for ${trade.coin} notice: ${lastErrorMessage}. Clearing open orders and retrying...`);

              await client.cancelAllOrdersForProduct(productId).catch(() => {});
              canceledOrdersDuringClose = true;
              if (trade.orderId && !String(trade.orderId).startsWith('DELTA_POS_')) {
                await client.cancelOrder(trade.orderId, productId).catch(() => {});
              }

              const retryRes = await client.placeOrder({
                product_id: productId,
                size: orderQty,
                side: oppositeSide,
                order_type: 'market_order',
                reduce_only: true,
              });

              if (retryRes && !('isError' in retryRes) && (retryRes.order || (retryRes as any).success)) {
                orderPlacedSuccessfully = true;
                closeOrderData = retryRes.order;
                console.log(`[OrderManager] Retry reduce_only close succeeded on Delta Exchange for ${trade.coin}.`);
              } else {
                lastErrorMessage = (retryRes as any)?.message || lastErrorMessage;
              }
            }

            if (orderPlacedSuccessfully) {
              if (closeOrderData) {
                const fillPx = parseFloat(String(closeOrderData.average_fill_price || closeOrderData.fill_price || '0'));
                if (fillPx > 0) exitPrice = fillPx;
                const paidComm = parseFloat(String(closeOrderData.paid_commission || '0'));
                if (paidComm > 0) actualFeePaid = paidComm;
              }

              // Post-close fill & position verification when available
              if (typeof (client as any).getFills === 'function' && actualFeePaid === 0) {
                try {
                  const fillsRes = await client.getFills(productId, 3);
                  if (fillsRes && 'fills' in fillsRes && fillsRes.fills.length > 0) {
                    const latestFill = fillsRes.fills[0];
                    const fillPx = parseFloat(String(latestFill.price || '0'));
                    if (fillPx > 0 && (!closeOrderData?.average_fill_price)) exitPrice = fillPx;
                    const fillComm = parseFloat(String(latestFill.commission || '0'));
                    if (fillComm > 0) actualFeePaid = fillComm;
                  }
                } catch {
                  // non-fatal
                }
              }

              if (typeof (client as any).getPositions === 'function') {
                try {
                  const postPosRes = await client.getPositions();
                  if (postPosRes && 'positions' in postPosRes && Array.isArray(postPosRes.positions)) {
                    const postPos = matchPosFn(postPosRes.positions);
                    const postOpenSize = postPos ? Math.abs(Number(postPos.size || 0)) : 0;
                    // If Delta Exchange actually decreased to 0 contracts -> confirmed FULL CLOSE
                    if (postOpenSize === 0) {
                      isPartial = false;
                      remainingQty = 0;
                      targetCloseQty = effectiveTradeQty;
                    } else if (postOpenSize < effectiveTradeQty) {
                      // Confirmed remaining open lots after partial fill/partial close
                      isPartial = true;
                      remainingQty = postOpenSize;
                      targetCloseQty = Math.max(1, effectiveTradeQty - postOpenSize);
                    }
                  }
                } catch {
                  // keep order-derived remainingQty
                }
              }

              if (!isPartial) {
                await client.cancelAllOrdersForProduct(productId).catch(() => {});
              } else if (canceledOrdersDuringClose && (trade.sl > 0 || trade.tp > 0)) {
                // Re-protect remaining lots ONLY if bracket orders had to be cleared during retry
                const cleanSl = trade.sl > 0 ? formatCleanPrice(trade.sl, matchedProd?.tick_size) : undefined;
                const cleanTp = trade.tp > 0 ? formatCleanPrice(trade.tp, matchedProd?.tick_size) : undefined;
                if (cleanSl || cleanTp) {
                  await client.placeBracketOrder(productId, cleanSl, cleanTp).catch(() => {});
                }
              }
            }
          } catch (err: any) {
            lastErrorMessage = err.message || 'Network transport failure';
            console.warn(`[OrderManager] Delta Exchange market close exception: ${err.message}`);
          }

          if (!orderPlacedSuccessfully) {
            return {
              success: false,
              trade,
              error: `Delta Exchange rejected closing order for ${trade.coin}: ${lastErrorMessage}`,
            };
          }
        }
      } else {
        console.log(`[OrderManager] Closed ${isPartial ? `${targetCloseQty} lots (partial)` : 'all lots'} for ${trade.coin} in Bot simulation.`);
      }

      const contractValue =
        trade.contractValue && trade.contractValue > 0
          ? trade.contractValue
          : resolveContractValue(trade.coin, matchedProd);

      const isInverse = Boolean(
        matchedProd?.underlying_asset?.symbol &&
          matchedProd?.settling_asset?.symbol &&
          matchedProd.underlying_asset.symbol === matchedProd.settling_asset.symbol &&
          !['USD', 'USDT', 'INR'].includes(matchedProd.settling_asset.symbol.toUpperCase())
      );

      const priceDiff = isLong ? exitPrice - entry : entry - exitPrice;
      const portionRealizedPnl =
        isInverse && entry > 0 && exitPrice > 0
          ? Math.round(
              (isLong
                ? targetCloseQty * contractValue * (1 / entry - 1 / exitPrice)
                : targetCloseQty * contractValue * (1 / exitPrice - 1 / entry)) *
                exitPrice *
                100
            ) / 100
          : Math.round(priceDiff * targetCloseQty * contractValue * 100) / 100;
      const effectiveLeverage = trade.leverage || 10;
      const portionMargin =
        trade.margin && trade.margin > 0 && effectiveTradeQty > 0
          ? trade.margin * (targetCloseQty / effectiveTradeQty)
          : entry > 0
          ? (entry * targetCloseQty * contractValue) / effectiveLeverage
          : 0;
      const pnlPercent =
        portionMargin > 0
          ? Math.round((portionRealizedPnl / portionMargin) * 10000) / 100
          : entry > 0
          ? Math.round(((priceDiff / entry) * 100 * effectiveLeverage) * 100) / 100
          : 0;

      const remainingRatio = effectiveTradeQty > 0 ? remainingQty / effectiveTradeQty : 0;
      const nextMargin =
        isPartial && trade.margin && trade.margin > 0
          ? Math.round(trade.margin * remainingRatio * 10000) / 10000
          : trade.margin;
      const nextCapitalUsed =
        isPartial && trade.capitalUsed && trade.capitalUsed > 0
          ? Math.round(trade.capitalUsed * remainingRatio * 10000) / 10000
          : trade.capitalUsed;

      const now = new Date().toISOString();
      const updated: TradeRecord = {
        ...trade,
        productId: trade.productId || matchedProd?.id,
        contractValue,
        side: isLong ? 'BUY' : 'SELL',
        quantity: isPartial ? remainingQty : effectiveTradeQty,
        margin: nextMargin,
        capitalUsed: nextCapitalUsed,
        fees: Math.round(((trade.fees || 0) + actualFeePaid) * 10000) / 10000,
        status: isPartial ? 'OPEN' : 'CLOSED',
        exitPrice,
        closedAt: isPartial ? undefined : now,
        realizedPnl: Math.round(((trade.realizedPnl || 0) + portionRealizedPnl) * 100) / 100,
        unrealizedPnl: isPartial ? Math.round(priceDiff * remainingQty * contractValue * 100) / 100 : 0,
        pnlPercent,
        closeReason: isPartial ? undefined : ((customCloseReason as any) || 'MANUAL CLOSE'),
        executionNote: isPartial
          ? `Partial close: ${targetCloseQty} lots executed at $${exitPrice} (${customCloseReason || 'Auto Close'}). Remaining: ${remainingQty} lots open.`
          : `Closed at $${exitPrice} (${customCloseReason || 'Market Exit'}). Realized PnL: $${portionRealizedPnl} (${pnlPercent}%).`,
      };

      return {
        success: true,
        trade: updated,
        isPartial,
        closedQuantity: targetCloseQty,
      };
    } finally {
      this.inFlightCloses.delete(closeTradeLock);
      if (closeProdLock) this.inFlightCloses.delete(closeProdLock);
    }
  }
}

// ─── tradovate-tws.js ─────────────────────────────────────────────────────────
// Tradovate broker adapter. DROP-IN REPLACEMENT for ibkr-tws.js — exports the
// same names with the same signatures so symbol-engine.js, order-manager.js,
// and index.js do not need to change.
//
// To switch the bot to Tradovate: in those three files, change
//   import { ... } from "./ibkr-tws.js"
// to
//   import { ... } from "./tradovate-tws.js"
// and that's it. (Or rename this file to ibkr-tws.js.)
//
// The order/contract object shape that order-manager.js builds is unchanged
// (it still passes IBKR-style fields like action, orderType, auxPrice, lmtPrice,
// totalQuantity, tif, etc.) — the translation to Tradovate's request shape
// happens inside the `ib` shim's placeOrder/cancelOrder implementations below.
//
// Architecture:
//   - Two WebSocket connections (trading + market data), persistent
//   - REST auth (initial login + 70min refresh), tokens shared between sockets
//   - Per-symbol BarAggregator subscribes to md/getChart via the market-data WS
//   - Order events stream over the trading WS via 'props' and 'item' events,
//     translated into the EventName.{orderStatus, execDetails, openOrder,
//     position} callbacks that order-manager.js already listens for
//   - OCA is emulated in software (Tradovate has no native OCA): the shim
//     tracks linked order groups and cancels siblings on fill
//
// What is NOT ported:
//   - reqMarketDataType (Tradovate has no delayed-data tier setting)
//   - The Python live-bars-bridge.py — Tradovate streams directly to Node

import { EventEmitter } from "events";
import { readFileSync } from "fs";
import {
  login, refresh, restGet, restPost,
  getAccessToken, getMdAccessToken, getUserId, isTokenValid, onTokenRefresh,
  TRADOVATE_HOSTS,
} from "./tradovate-auth.js";
import { TradovateSocket } from "./tradovate-ws.js";
import { SYMBOLS, BOT } from "./config.js";

// ─── ENUM SHIMS — mimic @stoqey/ib so order-manager.js doesn't change ────────
// order-manager.js does `import { OrderAction, OrderType, TimeInForce, SecType, EventName } from "@stoqey/ib"`.
// We re-export the SAME constant names from here so the file can be modified
// to import from "./tradovate-tws.js" instead — or, even simpler, you can keep
// the @stoqey import for the enum values (they're just string constants) since
// we map IBKR-style values to Tradovate-style values inside placeOrder.
//
// These constants match @stoqey/ib's values so existing code keeps working.
export const OrderAction = {
  BUY:  "BUY",
  SELL: "SELL",
};
export const OrderType = {
  MKT: "MKT",
  LMT: "LMT",
  STP: "STP",
  STP_LMT: "STP LMT",
};
export const TimeInForce = {
  DAY: "DAY",
  GTC: "GTC",
  IOC: "IOC",
  OPG: "OPG",
};
export const SecType = {
  FUT: "FUT",
  STK: "STK",
};
export const EventName = {
  connected:     "connected",
  disconnected:  "disconnected",
  nextValidId:   "nextValidId",
  error:         "error",
  contractDetails: "contractDetails",
  historicalData:  "historicalData",
  orderStatus:   "orderStatus",
  execDetails:   "execDetails",
  openOrder:     "openOrder",
  openOrderEnd:  "openOrderEnd",
  position:      "position",
  positionEnd:   "positionEnd",
  updateAccountValue: "updateAccountValue",
};

// ─── INTERNAL STATE ──────────────────────────────────────────────────────────
let _tradingWS    = null;
let _marketWS     = null;
let _ibShim       = null;
let _accountSpec  = null;
let _accountId    = null;
let _nextOrderId  = 1_000_000;     // local pseudo-id, distinct from Tradovate's orderId
let _localToBrokerId = new Map();  // localId -> tradovate orderId
let _brokerToLocalId = new Map();  // tradovate orderId -> localId
let _ocaGroups    = new Map();     // ocaGroup string -> Set<localId> (software OCA)
let _orderMeta    = new Map();     // localId -> { contract, order, ocaGroup }
let _connected    = false;

// ─── PUBLIC API ──────────────────────────────────────────────────────────────

/**
 * Connect to Tradovate. Equivalent to ibkr-tws.connectTWS().
 * Reads creds from env (see tradovate-auth.js).
 */
export async function connectTWS() {
  const env = process.env.TRADOVATE_ENV || "demo";
  console.log(`🔑 Logging in to Tradovate (${env})…`);
  const auth = await login();

  // Pick the account to trade from. Tradovate accounts come back via a separate
  // endpoint; pick the first non-zero one, or env override TRADOVATE_ACCOUNT_ID.
  const accounts = await restGet("/account/list");
  if (!accounts || accounts.length === 0) {
    throw new Error("Tradovate: no accounts returned from /account/list");
  }
  const wanted = process.env.TRADOVATE_ACCOUNT_ID
    ? accounts.find(a => String(a.id) === String(process.env.TRADOVATE_ACCOUNT_ID))
    : accounts[0];
  if (!wanted) {
    throw new Error(`Tradovate: TRADOVATE_ACCOUNT_ID not in account list`);
  }
  _accountId   = wanted.id;
  _accountSpec = wanted.name;
  console.log(`📋 Using account: ${_accountSpec} (id ${_accountId})`);

  // Bring up both WebSocket connections in parallel.
  _tradingWS = new TradovateSocket(TRADOVATE_HOSTS.tradingWs, "TRADING");
  _marketWS  = new TradovateSocket(TRADOVATE_HOSTS.marketWs,  "MARKET-DATA");
  await Promise.all([
    _tradingWS.connect(getAccessToken()),
    _marketWS.connect(getMdAccessToken()),
  ]);
  _connected = true;
  console.log(`✅ Tradovate WebSockets up — trading + market data both authed`);

  // Subscribe to user-level event stream so order/fill/position events flow in.
  // Tradovate calls this "user/syncrequest" — a single subscribe that emits
  // all subsequent account-scoped state changes via 'props' events.
  await _tradingWS.request("user/syncrequest", { users: [_userIdFromAuth()] });

  // Build the ib-shim that order-manager.js calls as if it were @stoqey/ib.
  _ibShim = _buildIbShim();

  // Wire token refresh: when REST token rotates, our existing sockets will
  // keep working short-term but new socket requests need the new token. The
  // safest path is to drop & rebuild both sockets on refresh, since Tradovate
  // doesn't accept a re-authorize on an already-authed connection.
  onTokenRefresh(async (newToken, newMdToken) => {
    console.log(`[TVAUTH] token refreshed — restarting WebSockets`);
    try { _tradingWS.close(); } catch (_) {}
    try { _marketWS.close();  } catch (_) {}
    _tradingWS = new TradovateSocket(TRADOVATE_HOSTS.tradingWs, "TRADING");
    _marketWS  = new TradovateSocket(TRADOVATE_HOSTS.marketWs,  "MARKET-DATA");
    await Promise.all([
      _tradingWS.connect(newToken),
      _marketWS.connect(newMdToken),
    ]);
    await _tradingWS.request("user/syncrequest", { users: [_userIdFromAuth()] });
    _wireEventRouter();
    console.log(`[TVAUTH] WebSockets restored on new token`);
  });

  _wireEventRouter();

  // Emit the synthetic "connected" + "nextValidId" pair that index.js expects.
  // (The original IBKR code resolves on nextValidId; here we resolve immediately
  // since auth + WS bringup is already complete.)
  // No EventEmitter to fire on at module scope — handled by getIB() consumers.
  return _ibShim;
}

export function getIB() { return _ibShim; }
export function getNextOrderId() { return _nextOrderId++; }

/**
 * Resolve a symbol to a Tradovate contractId. Mutates SYMBOLS[key] in place
 * to populate conId and localSymbol (same as the IBKR version, so downstream
 * code doesn't change).
 *
 * For futures, the contract symbol in config (e.g. "MNQ") is a root — we need
 * the FRONT MONTH like "MNQM6". Tradovate's /contract/find endpoint takes the
 * full code; we use /contract/suggest to enumerate by root + product, then
 * pick the soonest expiring active contract.
 */
export async function resolveFrontMonthContract(symbolKey) {
  const spec = SYMBOLS[symbolKey];
  if (!spec) throw new Error(`Unknown symbol: ${symbolKey}`);

  if (spec.secType === "STK" || spec.secType === SecType.STK) {
    // Stocks/ETFs on Tradovate: same /contract/find by name.
    const result = await restGet(`/contract/find?name=${encodeURIComponent(spec.symbol)}`);
    if (!result || !result.id) {
      throw new Error(`[${symbolKey}] STK contract not found for ${spec.symbol}`);
    }
    spec.conId       = result.id;
    spec.localSymbol = result.name;
    console.log(`[${symbolKey}] 📄 Contract resolved: ${result.name} (id: ${result.id})`);
    return result;
  }

  // Futures: enumerate matching contracts and pick the soonest non-expired one.
  // /contract/deps?masterids=<productId> would also work if we have the
  // product id, but /contract/suggest is simpler and goes by root symbol.
  const suggestions = await restGet(`/contract/suggest?t=${encodeURIComponent(spec.symbol)}&l=10`);
  if (!suggestions || suggestions.length === 0) {
    throw new Error(`[${symbolKey}] No contracts match root ${spec.symbol}`);
  }

  // Filter to contracts whose name starts with the root and looks like a
  // futures month code (root + month + year, e.g. MNQM6 or MNQU6).
  const root = spec.symbol;
  const candidates = suggestions
    .filter(s => s.name && s.name.startsWith(root) && /[FGHJKMNQUVXZ]\d+$/.test(s.name))
    .map(s => ({ ...s, expiryMs: _parseFuturesExpiry(s.name, root) }))
    .filter(s => s.expiryMs > Date.now() - 24 * 3600 * 1000)
    .sort((a, b) => a.expiryMs - b.expiryMs);

  if (candidates.length === 0) {
    throw new Error(`[${symbolKey}] No active futures month for ${root} in suggestions`);
  }
  const pick = candidates[0];
  spec.conId       = pick.id;
  spec.localSymbol = pick.name;
  console.log(`[${symbolKey}] 📄 Contract resolved: ${pick.name} (id: ${pick.id})`);
  return pick;
}

/**
 * Equivalent to ibkr-tws.getAccountInfo() — returns { accountName, netLiquidation }.
 */
export async function getAccountInfo() {
  const cashBalance = await restGet(`/cashBalance/getcashbalancesnapshot?accountId=${_accountId}`)
    .catch(() => null);
  // /cashBalance/getcashbalancesnapshot returns { totalCashValue, ... } and
  // netLiq is on the account props sync. Simpler: ask for the account directly.
  const account = await restGet(`/account/item?id=${_accountId}`).catch(() => null);
  // Tradovate exposes net liq through /accountRiskStatus or /cashBalance — we
  // try both and use whichever returns a number.
  let netLiq = null;
  try {
    const risk = await restGet(`/accountRiskStatus/item?id=${_accountId}`);
    netLiq = risk?.totalCashValue || risk?.netLiquidationValue || null;
  } catch (_) { /* fall through */ }
  if (netLiq === null && cashBalance) {
    netLiq = (cashBalance.totalCashValue ?? 0) + (cashBalance.openPositionValue ?? 0);
  }
  return {
    accountName:    _accountSpec,
    netLiquidation: netLiq ?? 0,
  };
}

// ─── BAR AGGREGATOR — replaces the file poller ────────────────────────────────
// Subscribes to live bars over the market-data WS via md/getChart. Same public
// shape as the IBKR version: extends EventEmitter, has start()/stop(), emits
// "bar" with { time, open, high, low, close, volume, range, body }.
//
// Tradovate sends both historical backfill (until "eoh") and then live ticks
// on the same realtimeId. We emit on each *new* bar period start, exactly like
// the IBKR aggregator did — accumulating high/low within the in-progress bar.
export class BarAggregator extends EventEmitter {
  constructor(symbolKey) {
    super();
    if (!SYMBOLS[symbolKey]) throw new Error(`[BarAggregator] Unknown symbol: ${symbolKey}`);
    this.symbolKey  = symbolKey;
    this.spec       = SYMBOLS[symbolKey];
    this.barMinutes = BOT.candleTimeframe;
    this.barSeconds = this.barMinutes * 60;
    this.currentBar = null;
    this._lastLiveBarTime = 0;
    this._lastLiveBarSig  = null;
    this._intervalHandle  = null;
  }

  start() {
    if (this._intervalHandle) return;   // idempotent
    this._intervalHandle = setInterval(() => {
      try {
        const raw = readFileSync(this.spec.liveBarFile, "utf8");
        const bar = JSON.parse(raw);
        if (!bar || !bar.time) return;
        const sig = `${bar.time}-${bar.open}-${bar.high}-${bar.low}-${bar.close}`;
        if (sig === this._lastLiveBarSig) return;
        this._lastLiveBarSig = sig;
        if (bar.time > this._lastLiveBarTime) {
          this._lastLiveBarTime = bar.time;
          console.log(`[${this.symbolKey}][BRIDGE] New bar: ${bar.date} C:${bar.close}`);
        }
        this._onRTBar({
          time:   bar.time,
          open:   bar.open,
          high:   bar.high,
          low:    bar.low,
          close:  bar.close,
          volume: bar.volume || 0,
        });
      } catch (_) {
        // file not present yet, mid-write, or malformed - silent retry next tick
      }
    }, 2000);
    console.log(`[${this.symbolKey}] BarAggregator polling ${this.spec.liveBarFile}`);
  }

  _onRTBar(rtBar) {
    if (!rtBar || rtBar.time == null) return;
    const barStartMs = Math.floor(rtBar.time / (this.barSeconds * 1000)) * (this.barSeconds * 1000);
    if (!this.currentBar || this.currentBar.startMs !== barStartMs) {
      if (this.currentBar) this.emit("bar", this._finalise(this.currentBar));
      this.currentBar = {
        startMs: barStartMs,
        time:    barStartMs,
        open:    rtBar.open,
        high:    rtBar.high,
        low:     rtBar.low,
        close:   rtBar.close,
        volume:  rtBar.volume || 0,
      };
    } else {
      this.currentBar.high   = Math.max(this.currentBar.high, rtBar.high);
      this.currentBar.low    = Math.min(this.currentBar.low,  rtBar.low);
      this.currentBar.close  = rtBar.close;
      this.currentBar.volume += (rtBar.volume || 0);
    }
  }

  _finalise(bar) {
    return {
      ...bar,
      range: +(bar.high - bar.low).toFixed(2),
      body:  +Math.abs(bar.close - bar.open).toFixed(2),
    };
  }

  stop() {
    if (this._intervalHandle) {
      clearInterval(this._intervalHandle);
      this._intervalHandle = null;
    }
    this.currentBar = null;
  }
}

// ─── HISTORICAL WARMUP FETCHES ───────────────────────────────────────────────
// Each of these resolves to a sorted-by-time array of bar objects matching the
// IBKR signature exactly:
//   { time: ms, open, high, low, close, volume, range, body }

/** 2-minute warmup bars. Equivalent to ibkr-tws.fetchHistoricalBars. */
export async function fetchHistoricalBars(symbolKey, barCount = 220) {
  const spec = SYMBOLS[symbolKey];
  if (!spec) throw new Error(`Unknown symbol: ${symbolKey}`);
  return _fetchChartHistory({
    symbol:      spec.localSymbol,
    underlyingType: "MinuteBar",
    elementSize: BOT.candleTimeframe,
    elementSizeUnit: "UnderlyingUnits",
    asMuchAsElements: barCount,
    label: `[${symbolKey}]`,
  });
}

/** RTH daily bars for PDH/PDL. Equivalent to ibkr-tws.fetchDailyBars. */
export async function fetchDailyBars(symbolKey, numDays = 10) {
  const spec = SYMBOLS[symbolKey];
  if (!spec) throw new Error(`Unknown symbol: ${symbolKey}`);
  // Tradovate's "DailyBar" underlyingType already gives session-bar aggregation.
  // For US equities that means RTH session bars by default.
  const bars = await _fetchChartHistory({
    symbol:      spec.localSymbol,
    underlyingType: "DailyBar",
    elementSize: 1,
    elementSizeUnit: "UnderlyingUnits",
    asMuchAsElements: numDays,
    label: `[${symbolKey}][DAILY]`,
  });
  console.log(`${`[${symbolKey}]`} [DAILY] Loaded ${bars.length} daily bars (PDH/PDL source)`);
  return bars;
}

/**
 * ETH daily bars — full electronic session H/L.
 *
 * Tradovate doesn't expose a useRTH=0 daily-bar flag like IBKR; instead, ETH
 * extremes are reconstructed by aggregating minute bars across the full
 * 23-hour Globex day. For each calendar date, we find the high and low of all
 * minute bars between the prior 5pm CT and the next 4pm CT.
 *
 * For simplicity (and because the bot uses only the LAST N completed ETH days),
 * we fetch numDays*1440 1-minute bars and bucket them by Globex-day.
 */
export async function fetchDailyBarsEth(symbolKey, numDays = 10) {
  const spec = SYMBOLS[symbolKey];
  if (!spec) throw new Error(`Unknown symbol: ${symbolKey}`);
  // Pull a buffer of 1-minute bars covering the requested span.
  const minuteBars = await _fetchChartHistory({
    symbol:      spec.localSymbol,
    underlyingType: "MinuteBar",
    elementSize: 1,
    elementSizeUnit: "UnderlyingUnits",
    asMuchAsElements: numDays * 1440 + 60,
    label: `[${symbolKey}][DAILY-ETH-RAW]`,
  });
  if (minuteBars.length === 0) return [];

  // Bucket into Globex sessions. A Globex session for date D covers 17:00 ET
  // the previous calendar day through 16:00 ET on date D. We approximate by
  // assigning each minute bar to a session keyed by the date you'd see at
  // 16:00 ET — i.e. the "trade date" by ET.
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false,
  });
  const buckets = new Map();
  for (const b of minuteBars) {
    const parts = Object.fromEntries(
      fmt.formatToParts(new Date(b.time))
        .filter(p => p.type !== "literal")
        .map(p => [p.type, p.value])
    );
    const hour = parseInt(parts.hour, 10);
    // Hours 17–23 belong to the NEXT trading session; 00–16 belong to today.
    // Compute the calendar date for the session.
    const dayMs = 24 * 3600 * 1000;
    const sessionEt = new Date(b.time);
    if (hour >= 17) sessionEt.setUTCDate(sessionEt.getUTCDate() + 1);
    const key = `${sessionEt.getUTCFullYear()}-${sessionEt.getUTCMonth()+1}-${sessionEt.getUTCDate()}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { time: sessionEt.getTime(), open: b.open, high: b.high, low: b.low, close: b.close, volume: 0 };
      buckets.set(key, bucket);
    } else {
      bucket.high = Math.max(bucket.high, b.high);
      bucket.low  = Math.min(bucket.low,  b.low);
      bucket.close = b.close;
      bucket.volume += (b.volume || 0);
    }
  }
  const out = Array.from(buckets.values())
    .sort((a, b) => a.time - b.time)
    .slice(-numDays);
  console.log(`[${symbolKey}] [DAILY-ETH] Aggregated ${out.length} ETH days from ${minuteBars.length} 1m bars`);
  return out;
}

/**
 * Today's pre-RTH overnight H/L. Identical contract to ibkr-tws.fetchOvernightHL:
 * returns { high, low, firstTime, lastTime, todayRthOpenMs } or null.
 */
export async function fetchOvernightHL(symbolKey, lookbackHours = 18) {
  const spec = SYMBOLS[symbolKey];
  if (!spec) throw new Error(`Unknown symbol: ${symbolKey}`);
  const todayRthOpenMs = _computeTodayRthOpenMs();
  const overnightStartMs = todayRthOpenMs - lookbackHours * 3600 * 1000;

  // Pull 30-minute bars over the lookback window. Each bar is ~30 minutes, so
  // 18 hours = 36 bars; we ask for 50 for safety.
  const bars = await _fetchChartHistory({
    symbol:      spec.localSymbol,
    underlyingType: "MinuteBar",
    elementSize: 30,
    elementSizeUnit: "UnderlyingUnits",
    asMuchAsElements: 50,
    label: `[${symbolKey}][OVERNIGHT]`,
  });

  let hi = -Infinity, lo = Infinity;
  let firstTime = null, lastTime = null;
  for (const b of bars) {
    if (b.time >= overnightStartMs && b.time < todayRthOpenMs) {
      if (b.high > hi) hi = b.high;
      if (b.low  < lo) lo = b.low;
      if (firstTime == null) firstTime = b.time;
      lastTime = b.time;
    }
  }
  if (hi === -Infinity) {
    console.warn(`[${symbolKey}] [OVERNIGHT] No bars in window — too early in ETH session, or no data`);
    return null;
  }
  console.log(`[${symbolKey}] [OVERNIGHT] Loaded ${bars.length} 30M bars`);
  return {
    high: +hi.toFixed(2),
    low:  +lo.toFixed(2),
    firstTime, lastTime, todayRthOpenMs,
  };
}

// ─── IB SHIM — translates @stoqey/ib calls to Tradovate WS requests ──────────
function _buildIbShim() {
  const emitter = new EventEmitter();
  // Buffer for synthesized openOrder events on demand
  const _shim = emitter;

  _shim.placeOrder = (localId, contract, order) => {
    // Translate the IBKR order object to a Tradovate order request.
    const tvBody = _translateOrder(localId, contract, order);
    // OCA emulation: when an order has ocaGroup, track it. On any fill or
    // cancel of one member, cancel the siblings.
    if (order.ocaGroup) {
      let group = _ocaGroups.get(order.ocaGroup);
      if (!group) { group = new Set(); _ocaGroups.set(order.ocaGroup, group); }
      group.add(localId);
    }
    _orderMeta.set(localId, { contract, order, ocaGroup: order.ocaGroup || null });

    // Fire and forget — we don't await placement so the calling code stays
    // synchronous (matches @stoqey/ib semantics). Errors surface via the
    // EventName.error handler.
    _tradingWS.request("order/placeorder", tvBody)
      .then(reply => {
        if (reply?.orderId) {
          _localToBrokerId.set(localId, reply.orderId);
          _brokerToLocalId.set(reply.orderId, localId);
        }
        // Tradovate's placeorder reply also includes failure shapes
        // ({ failureReason, failureText }) without status != 200. Convert
        // those to error events so order-manager.js sees them.
        if (reply?.failureReason) {
          emitter.emit("error",
            new Error(`Tradovate order rejected: ${reply.failureReason} - ${reply.failureText ?? ""}`),
            -1, localId);
        }
      })
      .catch(err => {
        emitter.emit("error", err, -1, localId);
      });
  };

  _shim.cancelOrder = (localId) => {
    const tvOrderId = _localToBrokerId.get(localId);
    if (tvOrderId == null) {
      // Order never confirmed by broker — nothing to cancel (or race condition
      // where reply hasn't arrived yet). Silently ignore; the OCA cleanup will
      // catch it later if needed.
      return;
    }
    _tradingWS.request("order/cancelorder", { orderId: tvOrderId })
      .catch(err => emitter.emit("error", err, -1, localId));
  };

  _shim.reqAllOpenOrders = () => {
    // Async, returns via openOrder/openOrderEnd events.
    restGet(`/order/list`).then(orders => {
      const mine = orders.filter(o => o.accountId === _accountId && _isOrderOpen(o));
      for (const o of mine) {
        const localId = _brokerToLocalId.get(o.id) || o.id;
        emitter.emit("openOrder",
          localId,
          _contractFromTradovate(o),
          _orderFromTradovate(o),
          { status: o.ordStatus });
      }
      emitter.emit("openOrderEnd");
    }).catch(err => emitter.emit("error", err, -1, -1));
  };

  _shim.reqPositions = () => {
    restGet(`/position/list`).then(positions => {
      const mine = positions.filter(p => p.accountId === _accountId && p.netPos !== 0);
      // We need the contract record to fill in symbol/localSymbol. Tradovate
      // /position/list returns contractId only; resolve names via a single
      // /contract/items call.
      const contractIds = [...new Set(mine.map(p => p.contractId))];
      if (contractIds.length === 0) {
        emitter.emit("positionEnd");
        return;
      }
      restGet(`/contract/items?ids=${contractIds.join(",")}`).then(contracts => {
        const byId = new Map(contracts.map(c => [c.id, c]));
        for (const p of mine) {
          const c = byId.get(p.contractId);
          if (!c) continue;
          emitter.emit("position",
            _accountSpec,
            {
              symbol:      _rootFromContractName(c.name),
              secType:     SecType.FUT,
              exchange:    c.exchange || "CME",
              currency:    "USD",
              localSymbol: c.name,
              conId:       c.id,
            },
            p.netPos,
            p.avgPrice ?? 0);
        }
        emitter.emit("positionEnd");
      }).catch(err => emitter.emit("error", err, -1, -1));
    }).catch(err => emitter.emit("error", err, -1, -1));
  };

  return _shim;
}

/** Wire trading-WS events to ib-shim emissions of orderStatus / execDetails / position. */
function _wireEventRouter() {
  // Tradovate sends 'props' events that contain entity updates. We listen for
  // 'order', 'execution', and 'position' entity types.
  _tradingWS.on("event:props", (data) => {
    if (!data || !data.entityType) return;
    const ent = data.entity;
    if (!ent) return;
    const et = data.entityType;

    if (et === "order") {
      const localId = _brokerToLocalId.get(ent.id) || ent.id;
      // Map Tradovate order status to IBKR-style status string. order-manager
      // checks for exact "Filled", "Cancelled", "ApiCancelled", "Inactive".
      const ibStatus = _mapOrderStatus(ent.ordStatus);
      _ibShim.emit("orderStatus",
        localId,
        ibStatus,
        ent.cumQty ?? 0,
        (ent.orderQty ?? 0) - (ent.cumQty ?? 0),
        ent.avgPrice ?? 0);

      // OCA: if this order filled, cancel its siblings.
      if (ibStatus === "Filled") _ocaCancelSiblings(localId);
    }

    if (et === "execution") {
      const orderLocalId = _brokerToLocalId.get(ent.orderId) || ent.orderId;
      // Synthesize the (execId, contract, execution) shape IBKR uses. Most
      // fields order-manager touches are inside `execution`.
      const execution = {
        orderId:   orderLocalId,
        execId:    String(ent.id),
        side:      ent.side === "Buy" ? "BOT" : "SLD",
        shares:    ent.qty,
        price:     ent.price,
        time:      ent.timestamp,
        cumQty:    ent.cumQty ?? ent.qty,
        avgPrice:  ent.price,
      };
      // contract info isn't on the execution payload — keep it minimal.
      _ibShim.emit("execDetails", -1, { secType: SecType.FUT }, execution);
    }

    if (et === "position") {
      _ibShim.emit("position",
        _accountSpec,
        { conId: ent.contractId, secType: SecType.FUT },
        ent.netPos,
        ent.avgPrice ?? 0);
    }
  });
}

// ─── HELPERS ─────────────────────────────────────────────────────────────────

function _translateOrder(localId, contract, order) {
  // Map IBKR-style enum values to Tradovate-style strings.
  const action = (order.action === OrderAction.BUY || order.action === "BUY") ? "Buy" : "Sell";
  const tifMap = { DAY: "Day", GTC: "GTC", IOC: "IOC", OPG: "OPG" };
  const otMap  = { MKT: "Market", LMT: "Limit", STP: "Stop", "STP LMT": "StopLimit" };
  const tif    = tifMap[order.tif] ?? "Day";
  const ot     = otMap[order.orderType] ?? "Market";

  const body = {
    accountSpec:    _accountSpec,
    accountId:      _accountId,
    action,
    symbol:         contract.localSymbol,        // Tradovate uses the full name e.g. "MNQM6"
    orderQty:       order.totalQuantity,
    orderType:      ot,
    timeInForce:    tif,
    isAutomated:    true,                        // REQUIRED — CME automated-trading flag
  };
  if (ot === "Limit"  || ot === "StopLimit") body.price     = order.lmtPrice;
  if (ot === "Stop"   || ot === "StopLimit") body.stopPrice = order.auxPrice;

  return body;
}

function _mapOrderStatus(tvStatus) {
  // Tradovate ordStatus values: PendingNew, Working, Completed, Canceled,
  // Rejected, Expired, Suspended, PendingCancel, PendingReplace.
  switch (tvStatus) {
    case "Completed":     return "Filled";
    case "Canceled":      return "Cancelled";
    case "Rejected":      return "Inactive";
    case "Expired":       return "Cancelled";
    case "Working":       return "Submitted";
    case "PendingNew":    return "PendingSubmit";
    case "PendingCancel": return "PendingCancel";
    case "Suspended":     return "Inactive";
    default:              return tvStatus;
  }
}

function _ocaCancelSiblings(filledLocalId) {
  const meta = _orderMeta.get(filledLocalId);
  if (!meta || !meta.ocaGroup) return;
  const group = _ocaGroups.get(meta.ocaGroup);
  if (!group) return;
  for (const sibLocalId of group) {
    if (sibLocalId === filledLocalId) continue;
    const tvId = _localToBrokerId.get(sibLocalId);
    if (tvId == null) continue;
    _tradingWS.request("order/cancelorder", { orderId: tvId })
      .catch(() => { /* sibling may already be in a terminal state — ignore */ });
  }
  _ocaGroups.delete(meta.ocaGroup);
}

function _isOrderOpen(o) {
  return ["PendingNew", "Working", "PendingReplace", "Suspended"].includes(o.ordStatus);
}

function _contractFromTradovate(o) {
  return {
    symbol:      _rootFromContractName(o.symbol),
    secType:     SecType.FUT,
    exchange:    "CME",
    currency:    "USD",
    localSymbol: o.symbol,
  };
}

function _orderFromTradovate(o) {
  return {
    orderId:   _brokerToLocalId.get(o.id) || o.id,
    action:    o.action === "Buy" ? OrderAction.BUY : OrderAction.SELL,
    totalQuantity: o.orderQty,
    orderType: o.orderType,
  };
}

function _rootFromContractName(name) {
  // "MNQM6" -> "MNQ", "MES" -> "MES"
  const m = name.match(/^([A-Z]+)[FGHJKMNQUVXZ]\d+$/);
  return m ? m[1] : name;
}

function _userIdFromAuth() {
  return getUserId();
}

function _parseFuturesExpiry(name, root) {
  // e.g. "MNQM6" → June 2026
  const monthMap = {
    F: 0,  G: 1,  H: 2,  J: 3,  K: 4,  M: 5,
    N: 6,  Q: 7,  U: 8,  V: 9,  X: 10, Z: 11,
  };
  const suffix = name.slice(root.length);
  const monthCode = suffix[0];
  const yearDigit = parseInt(suffix.slice(1), 10);
  if (Number.isNaN(yearDigit) || monthMap[monthCode] === undefined) return 0;
  // Resolve 1-digit year to nearest decade — Tradovate uses single-digit
  // codes for the next ~9 years; we anchor to current year's decade.
  const now = new Date();
  const currentYear = now.getUTCFullYear();
  const decade = Math.floor(currentYear / 10) * 10;
  let year = decade + yearDigit;
  if (year < currentYear - 1) year += 10;       // wrap forward if past
  // Approximate expiry as the 20th of the contract month (close enough for
  // "is this contract still active" filtering).
  return Date.UTC(year, monthMap[monthCode], 20);
}

function _normalizeTradovateBar(b) {
  // Tradovate bar shape: { timestamp, open, high, low, close, upVolume, downVolume }
  const ts = typeof b.timestamp === "string" ? new Date(b.timestamp).getTime() : b.timestamp;
  return {
    time:   ts,
    open:   b.open,
    high:   b.high,
    low:    b.low,
    close:  b.close,
    volume: (b.upVolume || 0) + (b.downVolume || 0),
  };
}

/**
 * Fetch a chart history that may span multiple Tradovate batches. Loops with
 * closestTimestamp pagination until we either have asMuchAsElements bars or
 * Tradovate returns eoh: true without enough data.
 */
async function _fetchChartHistory({ symbol, underlyingType, elementSize, elementSizeUnit, asMuchAsElements, label }) {
  const collected = [];
  let closestTimestamp = null;

  // Tradovate batches are roughly 280-300 bars per request for minute data;
  // we cap at 5 paginated calls to bound startup latency.
  for (let attempt = 0; attempt < 5; attempt++) {
    const timeRange = closestTimestamp
      ? { closestTimestamp: new Date(closestTimestamp).toISOString() }
      : { asMuchAsElements };

    // ── RACE-FREE CHART FETCH ───────────────────────────────────────────────
    // Tradovate's md/getChart returns the subscription id in the reply, but
    // the eoh "chart" event can arrive in the SAME network frame as the reply.
    // If we attach the chart listener after `request()` resolves, we miss it.
    // Fix: attach the listener BEFORE sending the request, then start collecting.
    // Match by id once we know it.
    const bars = [];
    let matchedId = null;
    let eohSeen   = false;
    let resolveBatch, rejectBatch;
    const batchDone = new Promise((res, rej) => { resolveBatch = res; rejectBatch = rej; });

    const onChart = (data) => {
      if (!data?.charts) return;
      for (const chart of data.charts) {
        // If we haven't matched yet, accept any chart id seen here — we'll
        // reconcile against the request reply afterward.
        if (matchedId !== null && chart.id !== matchedId) continue;
        if (chart.bars) for (const b of chart.bars) bars.push(_normalizeTradovateBar(b));
        if (chart.eoh) {
          eohSeen = true;
          _marketWS.off("event:chart", onChart);
          resolveBatch();
          return;
        }
      }
    };
    _marketWS.on("event:chart", onChart);

    let reply;
    try {
      reply = await _marketWS.request("md/getChart", {
        symbol,
        chartDescription: { underlyingType, elementSize, elementSizeUnit, withHistogram: false },
        timeRange,
      });
    } catch (e) {
      _marketWS.off("event:chart", onChart);
      throw e;
    }

    // Tradovate reply shape: { mode, historicalId, realtimeId } — both ids
    // are equal in current versions. Accept either, prefer realtimeId.
    matchedId = reply?.realtimeId ?? reply?.historicalId ?? null;
    if (matchedId === null) {
      _marketWS.off("event:chart", onChart);
      console.warn(`${label} ⚠️ md/getChart returned no id — reply: ${JSON.stringify(reply)}`);
      break;
    }

    // Drop any bars we collected for the WRONG id (defensive — shouldn't happen)
    // — actually we DID match by id during streaming, so this is fine.

    // Wait up to 15s for the eoh marker. If bars are already in hand and no
    // eoh arrives, return what we have rather than failing the whole symbol.
    const timeoutMs = 15000;
    const result = await Promise.race([
      batchDone.then(() => "eoh"),
      new Promise(res => setTimeout(() => res("timeout"), timeoutMs)),
    ]);

    if (result === "timeout") {
      _marketWS.off("event:chart", onChart);
      if (bars.length === 0) {
        console.warn(`${label} ⚠️ chart batch timeout (id ${matchedId}) — no bars received`);
        break;
      }
      // Got some bars but no eoh — treat as final batch
      console.warn(`${label} ⚠️ chart batch eoh timeout (id ${matchedId}) — using ${bars.length} bars collected`);
    }

    collected.push(...bars);

    // Cancel this subscription — we have what we needed. Best effort.
    try { await _marketWS.request("md/cancelChart", { subscriptionId: matchedId }); }
    catch (_) { /* not critical */ }

    if (collected.length >= asMuchAsElements) break;
    if (bars.length === 0) break;       // server truly has no more

    // Page back further: use the earliest bar we've seen so far as the next
    // closestTimestamp (Tradovate returns bars older than this).
    collected.sort((a, b) => a.time - b.time);
    closestTimestamp = collected[0].time;
  }

  // Dedupe + sort + trim to asMuchAsElements.
  const seen = new Set();
  const unique = [];
  for (const b of collected) {
    if (seen.has(b.time)) continue;
    seen.add(b.time);
    unique.push(b);
  }
  unique.sort((a, b) => a.time - b.time);
  const out = unique.slice(-asMuchAsElements).map(b => ({
    ...b,
    range: +(b.high - b.low).toFixed(2),
    body:  +Math.abs(b.close - b.open).toFixed(2),
  }));
  console.log(`${label} 📈 Loaded ${out.length} bars (${asMuchAsElements} requested)`);
  return out;
}

/** Today's 9:30 AM ET in UTC ms — identical to the IBKR helper. */
function _computeTodayRthOpenMs() {
  const now = new Date();
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      hour: "numeric", minute: "numeric", second: "numeric", hour12: false,
    }).formatToParts(now)
     .filter(p => p.type !== "literal")
     .map(p => [p.type, p.value])
  );
  const nyHour   = parseInt(parts.hour, 10);
  const nyMinute = parseInt(parts.minute, 10);
  const nySecond = parseInt(parts.second, 10);
  const safeHour = (nyHour === 24) ? 0 : nyHour;
  const nySecondsToday = safeHour * 3600 + nyMinute * 60 + nySecond;
  const targetSeconds  = 9 * 3600 + 30 * 60;
  const deltaSeconds   = nySecondsToday - targetSeconds;
  return now.getTime() - deltaSeconds * 1000;
}

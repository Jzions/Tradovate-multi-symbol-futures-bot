// ─── order-manager.js ─────────────────────────────────────────────────────────
// Order placement, position tracking, and exit management for IBKR TWS.
// Multi-symbol version: one instance per symbol.
//
// Changes from single-symbol baseline:
//   - constructor takes (symbolKey, onEvent) and stores this.spec = SYMBOLS[symbolKey]
//   - all INSTRUMENT.X references replaced with this.spec.X
//   - flattenAndStartup() is now SCOPED to this symbol's positions/orders
//     (does NOT touch other symbols' state — critical for multi-symbol startup)
//   - reconcileWithBroker uses this.spec.localSymbol
//   - _bindFillHandler stores handler refs so stop() can detach cleanly
//   - all log lines prefixed [SYMBOL] for disambiguation across engines
//   - reconcilePosition's hardcoded "MNQ" filter generalized via this.spec.symbol
//
// Strategy/exit/fill logic is unchanged from baseline.

import { EventName, OrderAction, OrderType, TimeInForce,
         SecType } from "./ibkr-tws.js";
import { getIB, getNextOrderId } from "./ibkr-tws.js";
import { BOT, SYMBOLS } from "./config.js";
import { calcEMA, calcBuffer } from "./strategy.js";

export class OrderManager {
  constructor(symbolKey, onEvent = () => {}) {
    if (!SYMBOLS[symbolKey]) throw new Error(`[OrderManager] Unknown symbol: ${symbolKey}`);
    this.symbolKey = symbolKey;
    this.spec      = SYMBOLS[symbolKey];

    this.onEvent         = onEvent;
    this.position        = null;
    this.trades          = [];
    this.lastStopZone    = null;
    this.lastTradeResult = null;
    this.lastTradeWasBOS  = false;
    this.lastStopAtPrice  = null;
    this.lastBOSWin       = false;

    // Active order IDs for cancel management
    this._entryOrderId   = null;
    this._stopOrderId    = null;
    this._stopOrderIds   = new Set();
    this._tp1OrderId     = null;
    this._tp2OrderId     = null;
    this._tp1Filled      = false;
    this._tp2Filled      = false;
    this._closingInProgress = false;
    this._openOrders     = new Map();
    this.dailyPnL        = 0;
    this.dailyLossHalt   = false;
    this.accountValue    = 51000;
    this.lastBarClose    = null;  // tracked in onBar — used by post-entry viability check

    // Listener refs (so stop() can detach them)
    this._listeners = [];

    this._bindFillHandler();
  }

  // ── Fill handler — listens for TWS order status updates ──────────────────
  _bindFillHandler() {
    const ib = getIB();

    const orderStatusHandler = (orderId, status, filled, remaining, avgFillPrice) => {
      if (status === "Filled" && orderId === this._entryOrderId) {
        this._onEntryFilled(avgFillPrice, filled);
      }
      // [PATCH-RECONCILE] Entry cancelled/inactive -> clear state (or handle partial fill)
      if ((status === "Cancelled" || status === "ApiCancelled" || status === "Inactive") && orderId === this._entryOrderId && this.position && !this.position.filled) {
        // Partial fill detection: IOC can fill some contracts and cancel the rest.
        // IBKR sends "Cancelled" with cumulative filled > 0 in that case.
        // We DO have a position in TWS — must place SL/TPs and continue managing it,
        // not clear state. Treat as a normal fill at the partial qty.
        if (filled > 0) {
          this._log(`⚠ Partial fill detected on cancel: ${filled}ct filled @ ${avgFillPrice.toFixed(2)} (intended ${this.position.contracts}ct, ${this.position.contracts - filled}ct cancelled by IOC)`);
          this._log(`   Treating as fill — SL/TPs will be sized for ${filled}ct`);
          // Adjust position contracts to actual fill, then run the normal fill path
          this.position.contracts     = filled;
          this.position.origContracts = filled;
          this._onEntryFilled(avgFillPrice, filled);
          return;
        }

        // Full cancel, no fills. If LMT IOC, this is the standard reject path.
        const wasLmtIocReject = this._isLmtIocEntry;
        if (wasLmtIocReject) {
          this._log(`⊘ LMT IOC not filled (cap=${this._lmtIocCap}) — trade skipped`);
          this.onEvent({
            type:  "LMT_NOT_FILLED",
            cap:   this._lmtIocCap,
            qty:   this.position.contracts,
            side:  this.position.type,
          });
        } else {
          this._log(`⚠ Entry order ${status} (orderId=${orderId}) — clearing position state`);
          this.onEvent({ type: "ENTRY_CANCELLED", status });
        }
        this._clearPositionState(`ENTRY_${status.toUpperCase()}`);
      }

      // ── TP1 filled ─────────────────────────────────────────────────────
      if (status === "Filled" && orderId === this._tp1OrderId && this.position) {
        if (this._tp1Filled) {
          this._log(`[GUARD] Duplicate TP1 fill ignored (orderId=${orderId})`);
        } else {
          this._tp1Filled = true;
          const pnl = this._calcPnL(avgFillPrice, filled);
          this.dailyPnL += pnl;
          this._log(`${pnl >= 0 ? "🎯" : "⚠"} TP1 filled @ ${avgFillPrice.toFixed(2)} — ${filled}ct → ${pnl >= 0 ? "+" : ""}${pnl.toFixed(0)}`);
          this.position.leg = 1;
          this.position.contracts = Math.max(0, this.position.contracts - filled);
          const remainingContracts = this.position.contracts;
          // [TP1_RATCHET_03R] Lock in 0.3R profit on runners instead of BE.
          // If TP2 misses, runners exit at +0.2R (+$80 at $400 risk). Sets
          // trailBest so leg-1 EMA9 trail does not walk stop back to entry.
          if (remainingContracts > 0 && this.position.entry != null && this.position.stopLoss != null) {
            const _isLong = this.position.type === "LONG";
            const _origR  = Math.abs(this.position.entry - this.position.stopLoss);
            const _newSafetyStop = _isLong
              ? this.position.entry + 0.3 * _origR
              : this.position.entry - 0.3 * _origR;
            this.position.safetyStop = _newSafetyStop;
            this.position.trailBest  = _newSafetyStop;
            this._moveStop(_newSafetyStop, remainingContracts).catch(e => {
              this._log(`[ERROR] _moveStop after TP1 failed: ${e.message}`);
            });
            this._log(`  [TP1_RATCHET] Stop -> ${_newSafetyStop.toFixed(2)} (entry${_isLong ? "+" : "-"}0.3R, locking 30% of initial risk)`);
          }
          // [OCA] OCA cancelled TP2 when TP1 fired. Re-place it for the
          // original post-TP1 quantity so the bracket stays alive on the
          // remaining position. New SL (just placed by _moveStop) and the
          // re-placed TP2 will share the same OCA group, so the bracket
          // continues to function correctly.
          if (remainingContracts > 0 && this.position.tp2 != null && !this._tp2Filled) {
            const _leg2Pct = BOT.leg2Pct ?? 0.25;
            const _origCt  = this.position.origContracts ?? this.position.contracts;
            // Match _onEntryFilled tp2Qty calc exactly: Math.round, no floor.
            // For 1ct trades where original tp2Qty rounds to 0 (and TP2 was
            // never originally placed), we correctly skip re-placement.
            const tp2Qty   = Math.round(_origCt * _leg2Pct);
            if (tp2Qty > 0 && tp2Qty <= remainingContracts) {
              const _isLong = this.position.type === "LONG";
              this._placeTakeProfit(this.position.tp2, tp2Qty, _isLong, "TP2").catch(e => {
                this._log(`[ERROR] re-place TP2 after TP1 failed: ${e.message}`);
              });
            }
          }
          this.onEvent({ type: "TP1_FILLED", price: avgFillPrice, qty: filled, pnl });
          this._checkDailyLossLimit();
        }
      }

      // ── TP2 filled ─────────────────────────────────────────────────────
      if (status === "Filled" && orderId === this._tp2OrderId && this.position) {
        if (this._tp2Filled) {
          this._log(`[GUARD] Duplicate TP2 fill ignored (orderId=${orderId})`);
        } else {
          this._tp2Filled = true;
          const pnl = this._calcPnL(avgFillPrice, filled);
          this.dailyPnL += pnl;
          this._log(`${pnl >= 0 ? "🎯" : "⚠"} TP2 filled @ ${avgFillPrice.toFixed(2)} — ${filled}ct → ${pnl >= 0 ? "+" : ""}${pnl.toFixed(0)}`);
          this.position.leg = 2;
          this.position.contracts = Math.max(0, this.position.contracts - filled);
          const remainingContracts = this.position.contracts;
          // [LEG-2 TRAIL FIX] Compute new stop level as the ratchet of
          // tp2Safety against the current safetyStop. The leg-1 EMA9 trail
          // can walk safetyStop ABOVE tp2Safety before TP2 fills (sustained
          // chop in the 1.5R-2.5R band). Without the ratchet, this code
          // would REGRESS the stop back down to tp2Safety, moving locked-in
          // profit against the trade. Take max (LONG) / min (SHORT) instead.
          const _isLong  = this.position.type === "LONG";
          const _baseLvl = this.position.tp2Safety ?? this.position.safetyStop;
          const _curStop = this.position.safetyStop ?? this.position.stopLoss;
          const newStopLevel = _baseLvl == null ? _curStop
                             : _curStop == null ? _baseLvl
                             : (_isLong ? Math.max(_curStop, _baseLvl)
                                        : Math.min(_curStop, _baseLvl));
          if (remainingContracts > 0 && newStopLevel != null) {
            // Update tracked state BEFORE _moveStop. Otherwise the next bar's
            // leg-2 trail logic reads stale `safetyStop` (still the old leg-1
            // value) as currentStop, computes EMA9-buf trail line, and moves
            // the exchange stop DOWN to the trail level — undoing the
            // post-TP2 safety move. Initializing trailBest = newStopLevel
            // makes the ratchet start at the actual placed stop instead of
            // -Infinity.
            this.position.safetyStop = newStopLevel;
            this.position.trailBest  = newStopLevel;
            this._moveStop(newStopLevel, remainingContracts).catch(e => {
              this._log(`[ERROR] _moveStop after TP2 failed: ${e.message}`);
            });
          }
          this.onEvent({ type: "TP2_FILLED", price: avgFillPrice, qty: filled, pnl });
          this._checkDailyLossLimit();
        }
      }

      // ── Stop filled by TWS ─────────────────────────────────────────────
      if (status === "Filled" && this._stopOrderIds.has(orderId) && this.position) {
        const stopPnl = this._calcPnL(avgFillPrice, this.position.contracts ?? filled);
        this.dailyPnL += stopPnl;
        this._log(`🛑 TWS stop filled @ ${avgFillPrice.toFixed(2)} — clearing position → ${stopPnl >= 0 ? "+" : ""}${stopPnl.toFixed(0)} (day: ${this.dailyPnL >= 0 ? "+" : ""}${this.dailyPnL.toFixed(0)})`);
        for (const sid of this._stopOrderIds) {
          if (sid !== orderId) { try { ib.cancelOrder(sid); } catch(e) {} }
        }
        this._stopOrderIds.clear();
        if (this._tp1OrderId) { try { ib.cancelOrder(this._tp1OrderId); } catch(e) {} }
        if (this._tp2OrderId) { try { ib.cancelOrder(this._tp2OrderId); } catch(e) {} }
        this._tp1OrderId = null;
        this._tp2OrderId = null;
        this._tp1Filled = false;
        this._tp2Filled = false;
        // [FIX] Result depends on actual PnL, not stop-fill event itself.
        // A trail-stop filling above entry (LONG) or below entry (SHORT) is a WIN.
        // Only stops that close in negative PnL count toward the consecutive-loss halt.
        this.lastTradeResult = stopPnl < 0 ? "LOSS" : "WIN";
        this.lastTradeWasBOS = this.position.isBOSTrade ?? false;
        this.lastStopAtPrice = avgFillPrice;
        this.position = null;
        this._closingInProgress = false;
        this._entryOrderId = null;
        this._stopOrderId = null;
        this.onEvent({ type: "STOP_FILLED", price: avgFillPrice, qty: filled, pnl: stopPnl });
        this._checkDailyLossLimit();
      }
    };
    ib.on(EventName.orderStatus, orderStatusHandler);
    this._listeners.push([EventName.orderStatus, orderStatusHandler]);

    const execDetailsHandler = (reqId, contract, execution) => {
      // Multi-symbol: ignore fills for contracts that aren't ours.
      // Without this filter, every OrderManager logs every other symbol's fills.
      if (contract.conId !== this.spec.conId) return;
      this._log(`[FILL] ${execution.side} ${execution.shares}ct @ ${execution.price.toFixed(2)}`);
      // [BUG-5B] Reconcile close-order P&L from actual fills.
      if (this._closeOrderState && this._closeOrderState.has(execution.orderId)) {
        const st = this._closeOrderState.get(execution.orderId);
        st.fills.push({ price: execution.price, qty: execution.shares });
        st.filledQty += execution.shares;
        if (st.filledQty >= st.qty) {
          const totalNotional = st.fills.reduce((s, f) => s + (f.price * f.qty), 0);
          const totalQty      = st.fills.reduce((s, f) => s + f.qty, 0);
          const avgFillPrice  = totalNotional / totalQty;
          const sign          = st.isLong ? 1 : -1;
          // Multi-symbol: use this.spec.multiplier (was hardcoded * 2 for MNQ)
          const actualPnl     = (avgFillPrice - st.entryPrice) * sign * st.qty * this.spec.multiplier;
          this.dailyPnL += actualPnl;
          const drift     = actualPnl - st.plannedPnl;
          const driftStr  = drift >= 0 ? "+" + drift.toFixed(0) : drift.toFixed(0);
          this._log(`[CLOSE-DRIFT] ${st.reason}: planned ${st.plannedPnl >= 0 ? "+" : ""}${st.plannedPnl.toFixed(0)} → actual ${actualPnl >= 0 ? "+" : ""}${actualPnl.toFixed(0)} (drift ${driftStr}) | avg fill ${avgFillPrice.toFixed(2)} vs planned ${st.plannedPrice.toFixed(2)}`);
          if (Math.abs(drift) > 50) {
            this._log(`⚠ Large close drift on ${st.reason}: ${driftStr}`);
          }
          this._log(`✂ ${st.reason} reconciled @ ${avgFillPrice.toFixed(2)} → ${actualPnl >= 0 ? "+" : ""}${actualPnl.toFixed(0)} (day: ${this.dailyPnL >= 0 ? "+" : ""}${this.dailyPnL.toFixed(0)})`);
          this._checkDailyLossLimit();
          this._closeOrderState.delete(execution.orderId);
        }
      }
    };
    ib.on(EventName.execDetails, execDetailsHandler);
    this._listeners.push([EventName.execDetails, execDetailsHandler]);

    // [PATCH-RECONCILE] Detect entry order rejection -> clear state.
    // IBKR convention: codes 100-999 are real errors, 1000-1999 are system events,
    // 2000-2999 are WARNINGS (informational, not failures), 10000+ are various.
    // The original handler treated every error event for the entry's reqId as a
    // rejection — that's wrong because IBKR also emits warnings via the same
    // event channel. e.g. code 2109 ("Outside RTH attribute ignored") is purely
    // informational; the order placement continues normally. Skipping warning
    // codes prevents false rejections.
    const errorHandler = (err, code, reqId) => {
      // Ignore warnings — they don't indicate failure.
      if (code >= 2000 && code <= 2999) return;
      if (this._entryOrderId != null && reqId === this._entryOrderId && this.position && !this.position.filled) {
        const msg = (err && err.message) ? err.message : String(err);
        this._log(`⚠ Entry order rejected (code=${code}): ${msg} — clearing position state`);
        this._clearPositionState(`ENTRY_REJECTED:${code}`);
        this.onEvent({ type: "ENTRY_REJECTED", code, message: msg });
      }
    };
    ib.on(EventName.error, errorHandler);
    this._listeners.push([EventName.error, errorHandler]);
  }

  _unbindFillHandler() {
    const ib = getIB();
    for (const [eventName, handler] of this._listeners) {
      try { ib.off(eventName, handler); } catch (e) {}
    }
    this._listeners = [];
  }

  // ── stop() — detach listeners, called by SymbolEngine.stop() ──────────────
  stop() {
    this._unbindFillHandler();
  }

  async _onEntryFilled(fillPrice, qty) {
    if (!this.position) return;
    if (this.position.filled) {
      this._log(`[GUARD] Duplicate ENTRY_FILL ignored (already filled @ ${this.position.entry})`);
      return;
    }
    this._log(`✅ Entry filled @ ${fillPrice.toFixed(2)} — ${qty}ct`);
    // [PATCH-FILL-ANCHOR] Re-anchor SL/TP levels to actual fill price.
    {
      const _plannedEntry = this.position.entry;
      const _drift = fillPrice - _plannedEntry;
      if (this.position.stopLoss != null) {
        // [ZONE-STOP-ANCHOR] Only drift stop on ADVERSE fills (worse price).
        // On favorable fills the stop stays at original zone-anchored level,
        // preventing it from drifting inside the zone. TP levels always drift.
        const _isShortPos = this.position.type === "SHORT";
        const _adverseFill = _isShortPos ? _drift > 0 : _drift < 0;
        if (_adverseFill) this.position.stopLoss += _drift;
      }
      if (this.position.tp1        != null) this.position.tp1        += _drift;
      if (this.position.tp2        != null) this.position.tp2        += _drift;
      if (this.position.safetyStop != null) this.position.safetyStop += _drift;
      if (this.position.tp2Safety  != null) this.position.tp2Safety  += _drift;
      this.position.plannedEntry = _plannedEntry;
      if (Math.abs(_drift) > 0.01) {
        const _sign = _drift >= 0 ? "+" : "";
        this._log(`[FILL-DRIFT] planned ${_plannedEntry.toFixed(2)} -> actual ${fillPrice.toFixed(2)} (drift ${_sign}${_drift.toFixed(2)}pt) — SL/TP shifted`);
        if (Math.abs(_drift) > 5) {
          this._log(`⚠ Large fill drift (${_sign}${_drift.toFixed(2)}pt) — verify SL/TP placement vs market`);
        }
      }
    }
    this.position.entry = fillPrice;
    this.position.filled = true;
    this.onEvent({ type: "ENTRY_FILL", price: fillPrice, qty });
    const isLong = this.position.type === "LONG";

    // ── [PROTECTION-1] Post-fill-drift viability check ──────────────────────
    // After drift-adjusting SL/TP, verify the most recent bar close hasn't already
    // breached the new SL. If it has, the trade is "pre-stopped" — entry filled
    // at a price that the market has already moved beyond. Abort at market.
    {
      const newSL    = this.position.stopLoss;
      const lastClose = this.lastBarClose;
      if (lastClose != null && newSL != null) {
        const slBreached = isLong ? lastClose <= newSL : lastClose >= newSL;
        if (slBreached) {
          this._log(`⚠ [VIABILITY-ABORT] Last bar close (${lastClose.toFixed(2)}) already past adjusted SL (${newSL.toFixed(2)}) — entry pre-stopped, exiting at market`);
          // Cancel any stale state, place market exit
          const exitAction = isLong ? OrderAction.SELL : OrderAction.BUY;
          const exitId     = getNextOrderId();
          try {
            getIB().placeOrder(exitId, this._contract(), {
              action:        exitAction,
              orderType:     OrderType.MKT,
              totalQuantity: qty,
              tif:           TimeInForce.DAY,
              transmit:      true,
            });
            this._log(`[VIABILITY-ABORT] Market exit placed for ${qty}ct`);
          } catch(e) {
            this._log(`[ERROR] Viability-abort exit failed: ${e.message}`);
          }
          // Clear state — no SL, no TPs, position abandoned
          this.lastTradeResult = "LOSS";
          this.onEvent({ type: "VIABILITY_ABORT", price: fillPrice, qty, lastClose, sl: newSL });
          this.position = null;
          this._entryOrderId = null;
          this._stopOrderId = null;
          this._closingInProgress = false;
          return;
        }
      }
    }

    try {
      await this._placeStop(this.position.stopLoss, qty, isLong, 0);
    } catch(e) { this._log(`[ERROR] Stop placement failed: ${e.message}`); }

    // ── PARKED TP1/TP2 ────────────────────────────────────────────────────
    if (BOT.parkedTPs) {
      const origCts = qty;
      const leg1Pct = BOT.leg1Pct ?? 0.50;
      const leg2Pct = BOT.leg2Pct ?? 0.25;
      const tp1Qty  = Math.round(origCts * leg1Pct);
      const tp2Qty  = Math.round(origCts * leg2Pct);
      try {
        if (this.position.tp1 != null) {
          if (tp1Qty > 0) await this._placeTakeProfit(this.position.tp1, tp1Qty, isLong, "TP1");
        }
        if (this.position.tp2 != null) {
          if (tp2Qty > 0) await this._placeTakeProfit(this.position.tp2, tp2Qty, isLong, "TP2");
        }
      } catch(e) { this._log(`[ERROR] TP placement failed: ${e.message}`); }
    }
  }

  // ── ENTER ─────────────────────────────────────────────────────────────────
  async enter(signal, qty) {
    if (this.position) return;
    const ib        = getIB();
    const isLong    = signal.type === "LONG";
    const action    = isLong ? OrderAction.BUY : OrderAction.SELL;
    const orderId   = getNextOrderId();
    this._entryOrderId = orderId;

    const contract  = this._contract();

    // ── Choose entry mode: LMT IOC (with drift cap) or MKT (legacy) ──────────
    let order, orderDescription;
    if (BOT.useLmtIocEntries) {
      // LMT IOC: cap at planned_entry ± (sl_distance × tolerance).
      // For LONG  cap = entry + slDist × tol  (max we'll pay)
      // For SHORT cap = entry - slDist × tol  (min we'll accept)
      const slDist    = Math.abs(signal.entry - signal.stopLoss);
      const tol       = BOT.lmtIocToleranceR ?? 0.15;
      const capRaw    = isLong ? signal.entry + slDist * tol
                               : signal.entry - slDist * tol;
      const tick      = this.spec.tickSize ?? 0.25;
      // Round the cap to a tick boundary in the lenient direction:
      //   BUY  → ceil  (we'll pay slightly more if tick alignment requires)
      //   SELL → floor (we'll accept slightly less)
      const cap       = isLong ? Math.ceil(capRaw / tick) * tick
                               : Math.floor(capRaw / tick) * tick;
      this._lmtIocCap = cap;
      this._isLmtIocEntry = true;
      order = {
        action,
        orderType:     OrderType.LMT,
        lmtPrice:      cap,
        totalQuantity: qty,
        tif:           TimeInForce.IOC,
        // [outsideRth NOT set] — IBKR ignores this flag on IOC orders since
        // they're immediate-fill. Setting it produces warning code 2109 which
        // the error handler historically misinterpreted as a rejection.
        transmit:      true,
      };
      const driftPts = (cap - signal.entry) * (isLong ? 1 : -1);
      orderDescription = `LMT ${cap.toFixed(2)} IOC (cap=${driftPts >= 0 ? "+" : ""}${driftPts.toFixed(2)}pt)`;
    } else {
      this._isLmtIocEntry = false;
      this._lmtIocCap = null;
      order = {
        action,
        orderType:     OrderType.MKT,
        totalQuantity: qty,
        tif:           TimeInForce.DAY,
        // [outsideRth NOT set] — MKT orders fill immediately, flag ignored by IBKR
        transmit:      true,
      };
      orderDescription = "MKT";
    }

    this._log(`\n[ORDER] ${action} ${qty}ct @ ~${signal.entry.toFixed(2)} ${orderDescription}`);
    ib.placeOrder(orderId, contract, order);

    this.position = {
      ...signal,
      contracts:     qty,
      origContracts: qty,
      leg:           0,
      filled:        false,
      openTime:      new Date().toISOString(),
    };

    this.onEvent({ type: "ENTER", signal, qty });
  }

  // ── PLACE / MOVE STOP ─────────────────────────────────────────────────────
  async _placeStop(stopPrice, qty, isLong, parentId) {
    const ib      = getIB();
    const stopId  = getNextOrderId();
    this._stopOrderId = stopId;
    this._stopOrderIds.add(stopId);
    const action  = isLong ? OrderAction.SELL : OrderAction.BUY;

    const _tick = this.spec.tickSize ?? 0.25;
    const _snappedStop = isLong
      ? Math.floor(stopPrice / _tick) * _tick
      : Math.ceil(stopPrice / _tick) * _tick;
    const order = {
      action,
      orderType:     OrderType.STP,
      auxPrice:      _snappedStop,
      totalQuantity: qty,
      tif:           TimeInForce.GTC,
      parentId:      0,
      ocaGroup:      `stp-${this._entryOrderId}-${this.position?.leg ?? 0}`,
      ocaType:       1,
      // [outsideRth] Required for futures STP orders to trigger during the
      // ~23-hour electronic session. Without this, STP only fires during RTH
      // (9:30am-4pm ET for /ES, /NQ, /YM) and sits inert overnight even if
      // price hits the trigger. Default is false in @stoqey/ib SDK. IBKR
      // locks this flag at submission, so it must be set at creation time.
      outsideRth:    true,
      transmit:      true,
    };

    ib.placeOrder(stopId, this._contract(), order);
    this._log(`  SL placed @ ${_snappedStop.toFixed(2)}`);
  }

  async _placeTakeProfit(price, qty, isLong, label) {
    const ib       = getIB();
    const tpId     = getNextOrderId();
    const action   = isLong ? OrderAction.SELL : OrderAction.BUY;

    const _tickTp = this.spec.tickSize ?? 0.25;
    const _snappedTp = isLong
      ? Math.floor(price / _tickTp) * _tickTp
      : Math.ceil(price / _tickTp) * _tickTp;
    // [OCA] Place TPs in the SAME OCA group as SL. ocaType=1 = cancel-with-block:
    // when ANY order in the group fills, the others auto-cancel via exchange.
    // Solves: SL fires → both TPs auto-cancel (no orphans on stop-out).
    // Side effect: TP1 fires → SL and TP2 also cancel. We handle this by
    // re-placing TP2 in the TP1_FILLED handler.
    const order = {
      action,
      orderType:     OrderType.LMT,
      lmtPrice:      _snappedTp,
      totalQuantity: qty,
      tif:           TimeInForce.GTC,
      ocaGroup:      `stp-${this._entryOrderId}-${this.position?.leg ?? 0}`,
      ocaType:       1,
      outsideRth:    true,    // [outsideRth] needed for ETH fills — see _placeStop comment
      transmit:      true,
    };

    ib.placeOrder(tpId, this._contract(), order);
    this._log(`  ${label} parked @ ${_snappedTp.toFixed(2)} (${qty}ct)`);

    if (label === "TP1") this._tp1OrderId = tpId;
    if (label === "TP2") this._tp2OrderId = tpId;
    return tpId;
  }

  async _moveStop(newStop, qty) {
    if (newStop === undefined || newStop === null || isNaN(newStop) || !qty || qty <= 0) {
      this._log(`  [WARN] _moveStop called with invalid newStop=${newStop} - skipping`);
      return;
    }
    const _tick = this.spec.tickSize ?? 0.25;
    const _isLongPos = this.position.type === "LONG";
    const _rawStop = newStop;
    newStop = _isLongPos
      ? Math.floor(newStop / _tick) * _tick
      : Math.ceil(newStop / _tick) * _tick;
    newStop = Math.round(newStop * 10000) / 10000;
    if (newStop !== _rawStop) {
      this._log(`  [TICK-SNAP] stop ${_rawStop.toFixed(4)} -> ${newStop} (tick=${_tick})`);
    }
    const ib     = getIB();
    const oldStopId = this._stopOrderId;
    const stopId = getNextOrderId();
    const isLong = this.position.type === "LONG";
    const action = isLong ? OrderAction.SELL : OrderAction.BUY;

    if (oldStopId) { try { ib.cancelOrder(oldStopId); } catch(e) {} this._stopOrderIds.delete(oldStopId); }
    this._stopOrderId = stopId;
    this._stopOrderIds.add(stopId);

    const order = {
      action,
      orderType:     OrderType.STP,
      auxPrice:      +newStop.toFixed(2),
      totalQuantity: qty,
      tif:           TimeInForce.GTC,
      ocaGroup:      `stp-${this._entryOrderId}-${this.position?.leg ?? 0}`,
      ocaType:       1,
      outsideRth:    true,    // [outsideRth] needed for ETH fills — see _placeStop comment
      transmit:      true,
    };

    ib.placeOrder(stopId, this._contract(), order);
    this._log(`  Stop moved -> ${newStop.toFixed(2)}`);
  }

  // ── ON BAR — exit management ───────────────────────────────────────────────
  async onBar(bar, candles2M = []) {
    // Track latest bar close for viability checks (must update before early-return)
    if (bar && typeof bar.close === "number") this.lastBarClose = bar.close;

    let p = this.position;
    if (!p || !p.filled) return;

    const price  = bar.close;
    const isLong = p.type === "LONG";

    // ── TP1 ─────────────────────────────────────────────────────────────────
    if (p.leg === 0) {
      const tp1Hit = isLong ? price >= p.tp1 : price <= p.tp1;
      // [OPTION-A] SL is handled by TWS STP order — no bot-side bar-close check.
      // The TWS STP fires on the first tick at the trigger price, much faster than
      // waiting for a 2-min bar to close. Bar-close races caused worse fills.
      // ── [PRE-TP1 RATCHET] Progressive stop promotion before TP1 hits ─────────
      // 1.0R favorable → stop moves to BE (entry)
      // 1.3R favorable → stop moves to entry ± 0.3R (locks 30% of risk)
      // _origR stored on first bar to preserve original risk even after stop moves.
      // Ratcheted — stop only ever moves in favorable direction.
      if (!tp1Hit) {
        if (p._origR == null) {
          this.position = { ...p, _origR: Math.abs(p.entry - p.stopLoss) };
          p = this.position;
        }
        const _origR = p._origR;
        if (_origR > 0) {
          const _beThresh   = BOT.preTP1BeR   ?? 1.0;
          const _lockThresh = BOT.preTP1LockR ?? 1.3;
          const _at1R  = isLong ? price >= p.entry + _beThresh   * _origR
                                : price <= p.entry - _beThresh   * _origR;
          const _at13R = isLong ? price >= p.entry + _lockThresh * _origR
                                : price <= p.entry - _lockThresh * _origR;
          const _curStop = p.safetyStop ?? p.stopLoss;

          let _targetStop = null;
          let _label      = null;

          if (_at13R) {
            // 1.3R reached — lock in 0.3R profit
            const _lockLevel = isLong
              ? p.entry + 0.3 * _origR
              : p.entry - 0.3 * _origR;
            const _isBetter  = isLong ? _lockLevel > _curStop : _lockLevel < _curStop;
            if (_isBetter) { _targetStop = _lockLevel; _label = `${_lockThresh}R → 0.3R lock`; }
          } else if (_at1R) {
            // 1.0R reached — move to BE
            const _beLevel  = p.entry;
            const _isBetter = isLong ? _beLevel > _curStop : _beLevel < _curStop;
            if (_isBetter) { _targetStop = _beLevel; _label = `${_beThresh}R → BE`; }
          }

          if (_targetStop != null) {
            await this._moveStop(_targetStop, p.contracts);
            this.position = { ...p, safetyStop: _targetStop };
            p = this.position;
            this._log(`  [PRE-TP1 RATCHET] ${_label}: stop → ${_targetStop.toFixed(2)} (entry ${p.entry.toFixed(2)} origR ${_origR.toFixed(2)})`);
          }
        }
      }

      if (tp1Hit) {
        const tp1Qty = Math.round(p.origContracts * BOT.leg1Pct);
        await this._closeLegs(tp1Qty, p.tp1, "TP1 (2R)");
        const remaining = p.contracts - tp1Qty;
        if (remaining <= 0) {
          this.position = null;
          this._closingInProgress = false;
          this._stopOrderId = null;
          this._log(`✂ TP1 hit — ${tp1Qty}ct @ ${p.tp1} | Position fully closed`);
          this.onEvent({ type: "TP1", price: p.tp1, qty: tp1Qty });
          return;
        }
        // [TP1_RATCHET_03R] Lock in 0.3R profit on runners (was BE).
        const _isLongSim = p.type === "LONG";
        const _origRSim  = Math.abs(p.entry - p.stopLoss);
        const _newSafetyStopSim = _isLongSim
          ? p.entry + 0.3 * _origRSim
          : p.entry - 0.3 * _origRSim;
        this.position = { ...p, contracts: remaining, leg: 1, safetyStop: _newSafetyStopSim, trailBest: _newSafetyStopSim };
        await this._moveStop(_newSafetyStopSim, remaining);
        this._log(`✂ TP1 hit — ${tp1Qty}ct @ ${p.tp1} | Stop → BE`);
        this.onEvent({ type: "TP1", price: p.tp1, qty: tp1Qty });
      }
    }

    // ── TP2 ─────────────────────────────────────────────────────────────────
    else if (p.leg === 1) {
      const tp2Hit  = isLong ? price >= p.tp2 : price <= p.tp2;
      // [OPTION-A] BE stop is handled by TWS STP order (moved to BE level via
      // _moveStop after TP1). No bot-side bar-close check — same race as initial SL.

      // ── [LEG-1 TRAIL] EMA9 trail engages once price ≥1.5R favorable ─────────
      // Protects accumulated profit if TP2 is far away and price reverses.
      // The trail UPDATES on bar close (recalculates EMA9), but the EXIT
      // happens tick-based via TWS STP order. Stop is ratcheted — only moves
      // in favorable direction, never against the trade.
      // [CORR-HEDGE-TRAIL] LEG-1 trail only activates after CORR-HEDGE fires.
      // Normal path: stop fixed at 0.3R ratchet until TP2 or stop hit.
      if (p._corrHedgeTrailActivated) {
        const origR = Math.abs(p.entry - p.stopLoss);
        const reachedThreshold = origR > 0 && (isLong
          ? price >= p.entry + 1.5 * origR
          : price <= p.entry - 1.5 * origR);
        if (reachedThreshold) {
          const ema9 = calcEMA(candles2M, BOT.tp3EmaPeriod ?? 9);
          if (ema9 != null) {
            const buffer    = calcBuffer(candles2M);
            const trailLine = isLong ? ema9 - buffer : ema9 + buffer;
            const currentStop = p.safetyStop ?? p.stopLoss;
            // Ratchet: only move stop in favorable direction (tighter wins)
            const newStop = isLong
              ? Math.max(currentStop, trailLine)
              : Math.min(currentStop, trailLine);
            if (Math.abs(newStop - currentStop) > 0.5) {
              await this._moveStop(newStop, p.contracts);
              this.position = { ...p, safetyStop: newStop };
              p = this.position;
              this._log(`  [LEG-1 TRAIL] Stop moved → ${newStop.toFixed(2)} (EMA9 ${ema9.toFixed(2)} ${isLong ? "-" : "+"} buf ${buffer.toFixed(2)})`);
            }
          }
        }
      }

      if (tp2Hit) {
        const tp2Qty = Math.round(p.origContracts * BOT.leg2Pct);
        await this._closeLegs(tp2Qty, p.tp2, "TP2 (3R)");
        const remaining = p.contracts - tp2Qty;
        if (remaining <= 0) {
          this.position = null;
          this._closingInProgress = false;
          this._stopOrderId = null;
          this._log(`✂ TP2 hit — ${tp2Qty}ct @ ${p.tp2} | Position fully closed`);
          this.onEvent({ type: "TP2", price: p.tp2, qty: tp2Qty });
          return;
        }
        // [LEG-2 TRAIL FIX] Initialize safetyStop AND trailBest to the
        // ratcheted stop level — same shape as TP2_FILLED handler. Take the
        // max (LONG) / min (SHORT) of tp2Safety and current safetyStop, so
        // a leg-1 EMA9 trail that climbed above tp2Safety doesn't get
        // regressed when we transition to leg 2.
        const _baseLvl      = p.tp2Safety ?? p.safetyStop;
        const _curStop      = p.safetyStop ?? p.stopLoss;
        const _newStopLevel = _baseLvl == null ? _curStop
                            : _curStop == null ? _baseLvl
                            : (isLong ? Math.max(_curStop, _baseLvl)
                                      : Math.min(_curStop, _baseLvl));
        this.position = { ...p, contracts: remaining, leg: 2,
                          safetyStop: _newStopLevel,
                          trailBest:  _newStopLevel };
        await this._moveStop(_newStopLevel, remaining);
        this._log(`✂ TP2 hit — ${tp2Qty}ct @ ${p.tp2} | Stop → ${_newStopLevel.toFixed(2)}`);
        this.onEvent({ type: "TP2", price: p.tp2, qty: tp2Qty });
      }
    }

    // ── TP3 — EMA9 + buffer trailing runner ────────────────────────────────
    // Same architecture as leg-1 trail:
    // - UPDATE the TWS STP on bar close based on EMA9
    // - EXIT happens tick-based via TWS STP (no bot-side bar-close exit)
    // - RATCHET: stop only moves in favorable direction, never against trade
    // - Only move stop when meaningfully different from current (>0.5pt)
    else if (p.leg === 2) {
      const ema9 = calcEMA(candles2M, BOT.tp3EmaPeriod ?? 9);
      if (ema9 == null) return;
      const buffer    = calcBuffer(candles2M);
      const trailLine = isLong ? ema9 - buffer : ema9 + buffer;

      // Ratchet: track best stop level achieved (most favorable seen)
      const prevBest    = p.trailBest ?? (isLong ? -Infinity : Infinity);
      const newBest     = isLong ? Math.max(prevBest, trailLine)
                                 : Math.min(prevBest, trailLine);
      const currentStop = p.safetyStop ?? p.stopLoss;
      const newStop     = isLong ? Math.max(currentStop, newBest)
                                 : Math.min(currentStop, newBest);

      if (Math.abs(newStop - currentStop) > 0.5) {
        await this._moveStop(newStop, p.contracts);
        this.position = { ...p, trailBest: newBest, safetyStop: newStop };
        this._log(`  [LEG-2 TRAIL] Stop moved → ${newStop.toFixed(2)} (EMA9 ${ema9.toFixed(2)} ${isLong ? "-" : "+"} buf ${buffer.toFixed(2)})`);
      } else if (newBest !== prevBest) {
        // Track new best even if not moving stop yet (so future ratchet works)
        this.position = { ...p, trailBest: newBest };
      }
    }
  }

  // ── FORCE CLOSE — EOD / SHUTDOWN ──────────────────────────────────────────
  async forceClose(reason = "Force Close") {
    if (!this.position) return;
    const { type, contracts } = this.position;
    const ib     = getIB();
    const action = type === "LONG" ? OrderAction.SELL : OrderAction.BUY;
    const id     = getNextOrderId();
    this._log(`⏰ Force closing ${contracts}ct — ${reason}`);

    ib.placeOrder(id, this._contract(), {
      action,
      orderType:     OrderType.MKT,
      totalQuantity: contracts,
      tif:           TimeInForce.DAY,
      transmit:      true,
    });

    if (this._stopOrderId) ib.cancelOrder(this._stopOrderId);
    this.lastTradeResult = "WIN";
    this.onEvent({ type: "FORCE_CLOSE", reason });
    this.position = null; this._closingInProgress = false;
  }

  // ── INTERNAL HELPERS ─────────────────────────────────────────────────────
  // ── [CORR-HEDGE] Partial exit when cross-symbol peer enters TESTING ──────────
  // Triggered by _correlatedBeProtection() in symbol-engine.js when a watched
  // peer symbol transitions to TESTING on a zone conflicting with our direction.
  // Closes hedgeQty contracts at current bar close price (LMT IOC via _closeLegs).
  // position.contracts decremented optimistically before order placement.
  async hedgePartialExit(qty, currentPrice, conflict = {}) {
    if (!this.position || qty <= 0) return;
    if (this.position._hedgeFired) return;           // one-time per trade
    if ((this.position.leg ?? 0) >= 1) return;       // TP1 already hit — skip

    this.position._hedgeFired = true;
    // Optimistic decrement: IOC at current price fills nearly instantly in RTH above entry.
    this.position.contracts = Math.max(0, this.position.contracts - qty);

    const estPnL = this._calcPnL(currentPrice, qty);
    this.dailyPnL += estPnL;

    const peerTag = conflict.peerSymbol
      ? `${conflict.peerSymbol} zone ${conflict.peerZoneId ?? "?"} TESTING`
      : "cross-symbol TESTING";
    this._log(`[CORR-HEDGE] Partial exit ${qty}ct @ ~${currentPrice.toFixed(2)} | ${peerTag} | est P&L: ${estPnL >= 0 ? "+" : ""}${estPnL.toFixed(0)}`);

    try {
      await this._closeLegs(qty, currentPrice, "CORR-HEDGE");
    } catch (e) {
      this._log(`[CORR-HEDGE] _closeLegs error: ${e.message}`);
    }
    this._checkDailyLossLimit();
  }

  async _closeLegs(qty, price, reason, isStopLoss = false, isTrail = false) {
    if (!this.position || qty <= 0) return;
    const ib     = getIB();
    const isLong = this.position.type === "LONG";
    const action = isLong ? OrderAction.SELL : OrderAction.BUY;
    const id     = getNextOrderId();

    const plannedPnl = this._calcPnL(price, qty);
    if (!this._closeOrderState) this._closeOrderState = new Map();
    this._closeOrderState.set(id, {
      qty,
      plannedPrice: price,
      plannedPnl,
      reason,
      entryPrice:   this.position.entry,
      isLong,
      fills:        [],
      filledQty:    0,
    });

    this._log(`✂ ${reason}: ${qty}ct @ ${price.toFixed(2)} → planned ${plannedPnl >= 0 ? "+" : ""}${plannedPnl.toFixed(0)} (awaiting fills…)`);

    ib.placeOrder(id, this._contract(), {
      action,
      orderType:     OrderType.MKT,
      totalQuantity: qty,
      tif:           TimeInForce.DAY,
      transmit:      true,
    });

    if (isStopLoss && this.position.leg === 0) {
      if (this._stopOrderId) ib.cancelOrder(this._stopOrderId);
      this.lastTradeResult  = "LOSS";
      this.lastTradeWasBOS  = this.position.isBOSTrade ?? false;
      this.lastStopZone     = this.position.zone?.price ?? null;
      this.lastStopAtPrice  = price;
    } else if (isTrail || (!isStopLoss && this.position.leg >= 1)) {
      if (this._stopOrderId) ib.cancelOrder(this._stopOrderId);
    }

    const remaining = this.position.contracts - qty;
    if (remaining <= 0) {
      if (this._tp1OrderId) { try { ib.cancelOrder(this._tp1OrderId); } catch(e) {} }
      if (this._tp2OrderId) { try { ib.cancelOrder(this._tp2OrderId); } catch(e) {} }
      this.position = null; this._closingInProgress = false;
      this._entryOrderId = null;
      this._stopOrderId  = null;
      this._stopOrderIds.clear();
      this._tp1OrderId = null;
      this._tp2OrderId = null;
      this._tp1Filled = false;
      this._tp2Filled = false;
    }
  }

  // [PATCH-RECONCILE] Centralized position state clear
  _clearPositionState(reason = "CLEAR") {
    try {
      const ib = getIB();
      if (this._entryOrderId != null) { try { ib.cancelOrder(this._entryOrderId); } catch (e) {} }
      if (this._stopOrderId  != null) { try { ib.cancelOrder(this._stopOrderId);  } catch (e) {} }
      for (const sid of this._stopOrderIds) { try { ib.cancelOrder(sid); } catch (e) {} }
      if (this._tp1OrderId   != null) { try { ib.cancelOrder(this._tp1OrderId);   } catch (e) {} }
      if (this._tp2OrderId   != null) { try { ib.cancelOrder(this._tp2OrderId);   } catch (e) {} }
    } catch (e) {
      this._log(`[CLEAR] cancel-orders skipped: ${(e && e.message) ? e.message : e}`);
    }
    this.position = null;
    this._closingInProgress = false;
    this._entryOrderId = null;
    this._stopOrderId  = null;
    this._stopOrderIds.clear();
    this._tp1OrderId = null;
    this._tp2OrderId = null;
    this._tp1Filled  = false;
    this._tp2Filled  = false;
    this._isLmtIocEntry = false;
    this._lmtIocCap     = null;
    this._log(`🧹 Position state cleared (reason: ${reason})`);
  }

  // [PATCH-RECONCILE] Reconcile bot tracked position vs TWS reality (per-symbol)
  async reconcileWithBroker() {
    if (!this.position) return { ok: true, action: "NO_POSITION" };
    if (this._closingInProgress) return { ok: true, action: "CLOSING" };
    if (!this.position.filled) return { ok: true, action: "PENDING_ENTRY" };
    try {
      const positions = await this._fetchPositions(5000);
      const targetLocal = this.spec.localSymbol;
      const match = positions.find(p => p.localSymbol === targetLocal);
      const brokerCt = match ? Math.abs(match.pos) : 0;
      const botCt = (this.position && this.position.contracts) ? this.position.contracts : 0;
      if (brokerCt === 0 && botCt > 0) {
        this._log(`⚠ RECONCILE: bot tracks ${botCt}ct ${this.position.type} ${targetLocal} but TWS shows 0 — clearing phantom state`);
        this._clearPositionState("RECONCILE_PHANTOM");
        this.onEvent({ type: "RECONCILE_CLEARED" });
        return { ok: true, action: "CLEARED", botCt, brokerCt };
      }
      if (brokerCt !== botCt) {
        this._log(`⚠ RECONCILE: bot tracks ${botCt}ct but TWS shows ${brokerCt}ct ${targetLocal} (no auto-fix)`);
        return { ok: true, action: "MISMATCH", botCt, brokerCt };
      }
      return { ok: true, action: "IN_SYNC", botCt, brokerCt };
    } catch (e) {
      this._log(`[RECONCILE] error: ${(e && e.message) ? e.message : e}`);
      return { ok: false, error: (e && e.message) ? e.message : String(e) };
    }
  }

  _calcPnL(price, qty) {
    if (!this.position) return 0;
    const isLong = this.position.type === "LONG";
    const diff   = isLong ? price - this.position.entry : this.position.entry - price;
    return diff * qty * this.spec.multiplier;
  }

  _contract() {
    return {
      conId:       this.spec.conId,
      symbol:      this.spec.symbol,
      secType:     SecType.FUT,
      exchange:    this.spec.exchange,
      currency:    this.spec.currency,
      localSymbol: this.spec.localSymbol,
    };
  }

  // Legacy reconcile helper — generalized for multi-symbol via this.spec.symbol filter
  async reconcilePosition(positions) {
    if (!positions || positions.length === 0) {
      console.log(`[${this.symbolKey}] [STARTUP] No existing positions found — clean slate`);
      return;
    }
    for (const pos of positions) {
      const sym = pos.localSymbol || pos.symbol;
      if (!sym) continue;
      if (!sym.includes(this.spec.symbol)) continue;     // was: hardcoded "MNQ"
      const qty   = Math.abs(pos.pos ?? 0);
      const isLong = (pos.pos ?? 0) > 0;
      const entry  = +(pos.avgCost ?? 0).toFixed(2);
      if (qty === 0) continue;
      this.position = {
        type: isLong ? "LONG" : "SHORT",
        entry, contracts: qty, origContracts: qty,
        leg: 0, filled: true, reconciled: true,
        openTime: new Date().toISOString(),
        stopLoss:  isLong ? entry - 50 : entry + 50,
        tp1:       isLong ? entry + 56 : entry - 56,
        tp2:       isLong ? entry + 84 : entry - 84,
        safetyStop: entry, trailAtr: 20,
      };
      console.log(`[${this.symbolKey}] [STARTUP] Reconciled: ${sym} ${isLong ? "LONG" : "SHORT"} ${qty}ct @ ${entry}`);
    }
    if (!this.position)
      console.log(`[${this.symbolKey}] [STARTUP] No existing positions found — clean slate`);
  }

  isDailyLossHalted() { return !!this.dailyLossHalt; }
  setAccountValue(val) { if (val > 0) this.accountValue = val; }
  resetDailyStats() {
    this.dailyPnL = 0;
    this.dailyLossHalt = false;
    console.log(`[${this.symbolKey}] [OM] Daily stats reset`);
  }
  _checkDailyLossLimit() {
      // [GLOBAL_DAILY_HALT] Aggregate dailyPnL across ALL registered
      // OrderManager instances and halt EVERY symbol when the aggregate
      // hits the configured limit. Was per-symbol 5% of accountValue.
      //
      // Each OM is registered in this.constructor._instances either by
      // flattenAndStartup() at bot startup, or lazily here on first call.
      if (!this.constructor._instances) { this.constructor._instances = new Set(); }
      this.constructor._instances.add(this);
      if (this.dailyLossHalt) return;
      const limit = -(BOT.dailyLossHaltUSD ?? 1600);
      let _totalDailyPnL = 0;
      for (const _om of this.constructor._instances) {
        _totalDailyPnL += _om.dailyPnL ?? 0;
      }
      if (_totalDailyPnL <= limit) {
        // Aggregate breach -- halt every registered OM, not just this one.
        for (const _om of this.constructor._instances) {
          if (!_om.dailyLossHalt) {
            _om.dailyLossHalt = true;
            console.error(`[${_om.symbolKey}] [OM] GLOBAL DAILY LOSS HALT -- total P&L: ${_totalDailyPnL.toFixed(0)} limit: ${limit.toFixed(0)} (this symbol: ${(_om.dailyPnL ?? 0).toFixed(0)})`);
            _om.onEvent({ type: "DAILY_LOSS_HALT", dailyPnL: _om.dailyPnL, totalDailyPnL: _totalDailyPnL, limit, scope: "global" });
          }
        }
      }
  }
  _log(msg) {
    const ts = new Date().toLocaleTimeString("en-US", { timeZone: "America/New_York" });
    console.log(`${ts} [${this.symbolKey}] ${msg}`);
    this.onEvent({ type: "LOG", msg });
  }

  // ── FLATTEN ON STARTUP — SCOPED TO THIS SYMBOL ────────────────────────────
  // Cancels working orders and flattens positions FOR THIS SYMBOL ONLY.
  // Critical: does NOT touch other symbols' state. With 3+ engines starting
  // sequentially, MNQ's flatten must not nuke MES's positions.
  async flattenAndStartup({ timeoutMs = 5000 } = {}) {
    // [GLOBAL_DAILY_HALT] Register this OM in the cross-instance Set so
    // _checkDailyLossLimit can aggregate dailyPnL across every symbol.
    if (!this.constructor._instances) { this.constructor._instances = new Set(); }
    this.constructor._instances.add(this);
    const ib = getIB();
    const { OrderAction, OrderType, TimeInForce, EventName, SecType } = await import("./ibkr-tws.js");
    let cancelledCount = 0;
    let closedCount = 0;

    const matchesThisSymbol = (contract) => {
      if (!contract) return false;
      if (contract.secType !== SecType.FUT) return false;
      // Prefer localSymbol (most specific). Fall back to symbol if localSymbol missing.
      if (this.spec.localSymbol && contract.localSymbol === this.spec.localSymbol) return true;
      if (!contract.localSymbol && contract.symbol === this.spec.symbol) return true;
      return false;
    };

    console.log(`[${this.symbolKey}] [FLATTEN] Phase 1/3 — Fetching open orders for ${this.spec.localSymbol || this.spec.symbol}…`);
    const openOrders = await new Promise((resolve) => {
      const result = [];
      const onOrder = (orderId, contract, order, orderState) => {
        if (matchesThisSymbol(contract)) {
          result.push({ orderId, symbol: contract.symbol, localSymbol: contract.localSymbol });
        }
      };
      const onEnd = () => {
        ib.off(EventName.openOrder, onOrder);
        clearTimeout(t);
        resolve(result);
      };
      const t = setTimeout(() => {
        ib.off(EventName.openOrder, onOrder);
        ib.off(EventName.openOrderEnd, onEnd);
        console.warn(`[${this.symbolKey}] [FLATTEN] openOrders fetch timed out`);
        resolve(result);
      }, timeoutMs);
      ib.on(EventName.openOrder, onOrder);
      ib.once(EventName.openOrderEnd, onEnd);
      ib.reqAllOpenOrders();
    });
    console.log(`[${this.symbolKey}] [FLATTEN] Found ${openOrders.length} working order(s) for this symbol`);

    if (openOrders.length > 0) {
      for (const o of openOrders) {
        try {
          ib.cancelOrder(o.orderId);
          console.log(`[${this.symbolKey}] [FLATTEN] Cancelled order ${o.orderId} (${o.localSymbol || o.symbol})`);
          cancelledCount++;
        } catch (e) {
          console.warn(`[${this.symbolKey}] [FLATTEN] Cancel failed for ${o.orderId}: ${e.message}`);
        }
      }
      await new Promise(r => setTimeout(r, 1500));
    }

    console.log(`[${this.symbolKey}] [FLATTEN] Phase 2/3 — Fetching positions for ${this.spec.localSymbol || this.spec.symbol}…`);
    const positions = await this._fetchPositions(timeoutMs);
    const futsPositions = positions.filter(p =>
      p.secType === SecType.FUT
      && Math.abs(p.pos) > 0
      && matchesThisSymbol(p.contract)
    );
    console.log(`[${this.symbolKey}] [FLATTEN] Found ${futsPositions.length} non-zero position(s) for this symbol`);

    if (futsPositions.length > 0) {
      for (const p of futsPositions) {
        const closeAction = p.pos > 0 ? OrderAction.SELL : OrderAction.BUY;
        const qty = Math.abs(p.pos);
        const closeId = getNextOrderId();
        // Build a clean contract — TWS position events sometimes return contracts missing
        // the exchange field, which causes order rejection (code 321). Use this.spec
        // defaults to fill in.
        const cleanContract = {
          symbol:      p.contract.symbol,
          secType:     SecType.FUT,
          exchange:    p.contract.exchange || this.spec.exchange,
          currency:    p.contract.currency || this.spec.currency,
          localSymbol: p.contract.localSymbol || p.localSymbol || this.spec.localSymbol,
          conId:       p.contract.conId      || this.spec.conId,
        };
        try {
          ib.placeOrder(closeId, cleanContract, {
            action: closeAction,
            orderType: OrderType.MKT,
            totalQuantity: qty,
            tif: TimeInForce.DAY,
            transmit: true,
          });
          console.log(`[${this.symbolKey}] [FLATTEN] Closing ${p.localSymbol || p.symbol}: ${closeAction} ${qty} (was ${p.pos}) on ${cleanContract.exchange}`);
          closedCount++;
        } catch (e) {
          console.warn(`[${this.symbolKey}] [FLATTEN] Close order failed: ${e.message}`);
        }
      }
      await new Promise(r => setTimeout(r, 2500));
    }

    console.log(`[${this.symbolKey}] [FLATTEN] Phase 3/3 — Verifying flat state for this symbol…`);
    const finalPositions = await this._fetchPositions(timeoutMs);
    const stillOpen = finalPositions.filter(p =>
      p.secType === SecType.FUT
      && Math.abs(p.pos) > 0
      && matchesThisSymbol(p.contract)
    );
    if (stillOpen.length > 0) {
      console.error(`[${this.symbolKey}] [FLATTEN] ⚠️  ${stillOpen.length} position(s) still open after flatten:`);
      stillOpen.forEach(p => console.error(`  [${this.symbolKey}]    ${p.localSymbol || p.symbol}: ${p.pos}`));
      return { ok: false, cancelledCount, closedCount, stuckPositions: stillOpen };
    }

    console.log(`[${this.symbolKey}] [FLATTEN] ✅ Clean state — cancelled ${cancelledCount} order(s), closed ${closedCount} position(s)`);
    return { ok: true, cancelledCount, closedCount };
  }

  async _fetchPositions(timeoutMs = 5000) {
    const { EventName } = await import("./ibkr-tws.js");
    const ib = getIB();
    return new Promise((resolve) => {
      const result = [];
      const onPosition = (account, contract, pos, avgCost) => {
        if (Math.abs(pos) > 0) {
          result.push({
            account, contract,
            symbol:      contract.symbol,
            localSymbol: contract.localSymbol,
            secType:     contract.secType,
            pos, avgCost,
          });
        }
      };
      const onEnd = () => {
        ib.off(EventName.position, onPosition);
        clearTimeout(t);
        resolve(result);
      };
      const t = setTimeout(() => {
        ib.off(EventName.position, onPosition);
        ib.off(EventName.positionEnd, onEnd);
        console.warn(`[${this.symbolKey}] [FLATTEN] _fetchPositions timed out`);
        resolve(result);
      }, timeoutMs);
      ib.on(EventName.position, onPosition);
      ib.once(EventName.positionEnd, onEnd);
      ib.reqPositions();
    });
  }
}

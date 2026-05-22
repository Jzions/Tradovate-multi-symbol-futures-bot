// ─── index.js ─────────────────────────────────────────────────────────────────
// Multi-Symbol Futures Bot — main entry point.
//
// Usage:
//   npm run paper     (paper trading — TWS port 7497)
//   npm run live      (live trading  — TWS port 7496)
//
// Prerequisites:
//   1. TWS or IB Gateway running with API enabled
//   2. npm install
//   3. (Optional) Copy .env.example to .env if you want to override defaults
//   4. launch-bridges.bat — start the per-symbol Python bridges first
//   5. manual-zones.json — populate with today's zones for each symbol you want to trade
//
// Startup sequence:
//   1. Connect to TWS (one connection, shared across symbols)
//   2. Get account info
//   3. Refresh economic calendar (session-guard)
//   4. For each symbol in SYMBOLS:
//        - Pre-flight: does manual-zones.json have zones for this symbol?
//          If no → log "skipped today", continue (no contract, no engine, no trades)
//          If yes → resolve front-month contract, build SymbolEngine, warmup,
//                   then load zones (using the warmup-derived current price for
//                   classification), inject into engine
//   5. Start each engine — flatten any leftover position, attach BarAggregator
//   6. Periodic [GUARD] heartbeat + graceful SIGINT shutdown

import {
  connectTWS,
  resolveFrontMonthContract,
  getAccountInfo,
} from "./ibkr-tws.js";
import { SymbolEngine }            from "./symbol-engine.js";
import { SYMBOLS, BOT, TWS }       from "./config.js";
import {
  hasZonesForSymbol,
  loadManualZones,
  logZones,
} from "./manual-zones.js";
import {
  refreshCalendar,
  canEnter,
  recordTradeResult,
  getSessionStatus,
  resetSession,
} from "./session-guard.js";

// ─── BANNER ───────────────────────────────────────────────────────────────────
function banner() {
  console.log(`\n🤖 Multi-Symbol Futures Bot — IBKR TWS — ${TWS.isPaper ? "PAPER" : "LIVE"} MODE`);
  console.log(`📡 TWS: ${TWS.host}:${TWS.port} (clientId: ${TWS.clientId})`);
  console.log(`📊 Universe: ${Object.keys(SYMBOLS).join(", ")}`);
  if (BOT.sessionFilterEnabled === false) {
    console.warn(`⚠️  Session filter DISABLED — entries allowed any time bars flow. Set BOT.sessionFilterEnabled=true in config.js before live trading.`);
  }
  // [CONFIG] Print active feature flags so user can verify new code is live.
  // Each flag prints regardless of value — easier to spot when something is OFF.
  console.log(`\n[CONFIG] Active feature flags:`);
  console.log(`  • LMT IOC entries:        ${BOT.useLmtIocEntries === false ? "DISABLED (legacy MKT entries)" : `enabled (tolerance=${BOT.lmtIocToleranceR ?? 0.25}R)`}`);
  console.log(`  • TP1 clearance check:    ${BOT.tp1ClearanceEnabled === false ? "DISABLED" : `enabled (buffer=${BOT.tp1ClearanceAtrMult ?? 0.5}×ATR)`}`);
  console.log(`  • Parked TPs:             ${BOT.parkedTPs === false ? "DISABLED (bar-close TPs)" : "enabled (LMT orders at exchange)"}`);
  console.log(`  • Manual zones:           ${BOT.useManualZones === false ? "DISABLED (auto zones)" : "enabled"}`);
  console.log(`  • OCA grouping:           enabled (leg-aware: stp-{entryId}-{leg})`);
  console.log(`  • RTH PDH/PDL gate:       ${BOT.pdhlClearanceEnabled === false ? "DISABLED" : "enabled"}`);
  console.log(`  • ETH PDH/PDL gate:       ${BOT.pdhlEthClearanceEnabled === false ? "DISABLED" : "enabled"}`);
  console.log(`  • Overnight H/L gate:     ${BOT.overnightClearanceEnabled === false ? "DISABLED" : "enabled"}`);
  console.log(`  • Session H/L gate (R6):  ${BOT.sessionHlClearanceEnabled === false ? "DISABLED" : `enabled (act<${BOT.sessionHlActivationR ?? 2.0}R, min ${BOT.sessionHlMinClearanceR ?? 1.0}R, buf ${BOT.sessionHlBufferAtrMult ?? 1.0}×ATR)`}`);
  console.log(`  • Cross-symbol corr:      ${BOT.correlationZoneEntryBlockEnabled === false ? "DISABLED" : "enabled"}`);
  console.log(`  • Open lockout:           ${(BOT.openLockoutMinutes ?? 0) > 0 ? `enabled (first ${BOT.openLockoutMinutes}min RTH)` : "DISABLED"}`);
  console.log(`  • EOD force-close:        ${(BOT.forceCloseMinutesBeforeClose ?? 0) > 0 ? `enabled (${BOT.forceCloseMinutesBeforeClose}min before close)` : "DISABLED"}`);
  console.log(`  • Phase 1+2 ML logging:   enabled → signal-eval.jsonl`);
  console.log(`  • Risk per trade:         $${BOT.riskPerTradeUSD ?? 250} per signal (min ct: MNQ=4, MES=6, MYM=9)`);
  console.log(`  • Daily loss halt:        GLOBAL -$${BOT.dailyLossHaltUSD ?? 1600} aggregate across all symbols`);
  console.log(`  • TP1 stop ratchet:       entry +/- 0.2R (locks 20% of initial risk on runners)`);
  console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`);
}

// ─── MAIN ─────────────────────────────────────────────────────────────────────
async function main() {
  banner();

  // 1. Connect to TWS (one shared connection)
  await connectTWS();

  // 2. Account info
  const acct = await getAccountInfo();
  const accountValue = acct?.netLiquidation ?? 51000;
  console.log(`🏦 Account: ${acct.accountName} | Net Liq: $${accountValue.toLocaleString?.() ?? accountValue}\n`);

  // 3. Refresh economic calendar
  await refreshCalendar();

  // 4. Build engines for each symbol that has zones loaded today
  const engines        = new Map();
  const skippedSymbols = [];

  for (const symbolKey of Object.keys(SYMBOLS)) {
    // Pre-flight: does manual-zones.json have zones for this symbol?
    if (!hasZonesForSymbol(symbolKey)) {
      skippedSymbols.push(symbolKey);
      console.warn(`[${symbolKey}] ⚠️  No zones in manual-zones.json — skipped for today`);
      continue;
    }

    try {
      // Resolve front-month contract for this symbol
      await resolveFrontMonthContract(symbolKey);

      // Build engine and warm up
      const eng = new SymbolEngine(symbolKey);
      await eng.warmup();

      // Now we have historical bars — use the latest close as currentPrice
      // for zone classification.
      const lastBar = eng.candles2M[eng.candles2M.length - 1];
      if (!lastBar) {
        console.error(`[${symbolKey}] ❌ Warmup completed with no bars — cannot classify zones, skipping`);
        skippedSymbols.push(symbolKey);
        continue;
      }
      const currentPrice = lastBar.close;
      const zonesEntry   = loadManualZones(symbolKey, currentPrice);

      if (!zonesEntry || zonesEntry.zones.length === 0) {
        // hasZonesForSymbol said yes but loader rejected (malformed entries) — skip
        console.error(`[${symbolKey}] ❌ Zones present but unusable after parse — skipped`);
        skippedSymbols.push(symbolKey);
        continue;
      }

      eng.setZones(zonesEntry.zones);
      logZones(zonesEntry.zones, currentPrice, eng.currentTrend, `[${symbolKey}] manual zones loaded (${zonesEntry.meta.asOf})`);
      if (zonesEntry.meta.notes) {
        console.log(`[${symbolKey}] notes: ${zonesEntry.meta.notes}`);
      }

      engines.set(symbolKey, eng);
    } catch (e) {
      console.error(`[${symbolKey}] ❌ Setup failed: ${e.message} — skipping`);
      console.error(e.stack);
      skippedSymbols.push(symbolKey);
    }
  }

  if (engines.size === 0) {
    console.error("\n❌ No symbols are tradeable today. Edit manual-zones.json and restart.\n");
    process.exit(1);
  }

  console.log(`\n✅ ${engines.size} symbol(s) loaded: ${Array.from(engines.keys()).join(", ")}`);
  if (skippedSymbols.length > 0) {
    console.log(`⏸️  ${skippedSymbols.length} symbol(s) skipped: ${skippedSymbols.join(", ")}`);
  }

  // 5. Start each engine — flatten any leftover positions, attach BarAggregator
  for (const [symbolKey, eng] of engines) {
    const ok = await eng.start({
      canEnterFn:    () => canEnter(),
      onTradeResult: (sym, wasLoss) => {
        // Aggregate session-guard counter — losses across all symbols accumulate.
        // Symbol passed for log context only (halt decision stays aggregate).
        recordTradeResult(wasLoss, sym);
      },
      // [CORRELATION] Allow each engine to inspect peers' state (zones,
      // activeTrade, ATR, latest price) for cross-symbol entry blocks
      // and BE promotion. Lookup is by symbol key; closures over engines
      // Map so lookups resolve at runtime, not at start() invocation.
      getPeerEngine: (key) => engines.get(key) || null,
      accountValue,
    });
    if (!ok) {
      console.error(`[${symbolKey}] ❌ Engine failed to start — removing from active set`);
      engines.delete(symbolKey);
    }
  }

  if (engines.size === 0) {
    console.error("\n❌ No engines successfully started. Investigate broker state and restart.\n");
    process.exit(1);
  }

  // 6. Periodic session-guard heartbeat (every 5 minutes)
  const guardInterval = setInterval(() => {
    const s = getSessionStatus();
    const halted    = s.halted     ? " HALTED"  : "";
    const nearEvent = s.nearEvent  ? " ⚠EVENT"  : "";
    const sessionTag = s.sessionOpen ? "OPEN" : (s.preMarket ? "PRE" : "CLOSED");
    console.log(`[GUARD] ${s.etTime} | ${sessionTag} | losses:${s.consecutiveLosses}/${BOT.maxConsecutiveLosses}${halted}${nearEvent} | active:${engines.size}`);
  }, 5 * 60 * 1000);

  // 7. Runtime hotkey: type 'r' + Enter to reset the consecutive-loss halt.
  // Useful when you want to keep collecting paper-trading data after the
  // session-guard halt fired but you've reviewed the failures and want to continue.
  //
  // [TEST] Also: 'tf <SYMBOL> <SIDE>' fires a synthetic FILL signal (entry near
  // market, IOC will fill). 'tr <SYMBOL> <SIDE>' fires a synthetic REJECT signal
  // (entry far from market, IOC will reject). Used to validate LMT IOC entry
  // paths without waiting for natural signal conditions. Bypasses zone state and
  // confidence calculations — just constructs a valid signal struct and pushes
  // it through the same pipeline a real signal would use.
  if (process.stdin.isTTY) {
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      const cmd = chunk.toString().trim().toLowerCase();
      if (cmd === "r" || cmd === "reset") {
        resetSession();
      } else if (cmd === "h" || cmd === "help" || cmd === "?") {
        console.log("[HOTKEYS] Available commands:");
        console.log("    r / reset                      — clear consecutive-loss halt");
        console.log("    tf <symbol> <long|short>       — TEST: fire synthetic signal that should FILL via LMT IOC");
        console.log("    tr <symbol> <long|short>       — TEST: fire synthetic signal that should REJECT via LMT IOC");
        console.log("    h / ?                          — this help");
        console.log("    Ctrl+C                         — stop bot");
        console.log("    Examples: tf MES short  |  tr MNQ long  |  tf MYM long");
      } else if (cmd.startsWith("tf ") || cmd.startsWith("tr ")) {
        const parts = cmd.split(/\s+/);
        const mode = parts[0] === "tf" ? "fill" : "reject";
        const symbol = parts[1]?.toUpperCase();
        const side = parts[2]?.toUpperCase();
        if (!symbol || !["MNQ","MES","MYM"].includes(symbol)) {
          console.log(`[TEST] Invalid symbol '${parts[1]}'. Use MNQ, MES, or MYM.`);
          return;
        }
        if (!side || !["LONG","SHORT"].includes(side)) {
          console.log(`[TEST] Invalid side '${parts[2]}'. Use long or short.`);
          return;
        }
        const eng = engines.get(symbol);
        if (!eng) {
          console.log(`[TEST] Engine for ${symbol} not loaded (no zones today).`);
          return;
        }
        eng.fireTestSignal(side, mode).catch(e => console.error(`[TEST] fireTestSignal failed: ${e.message}`));
      }
    });
    console.log("[HOTKEYS] Type 'r' + Enter to reset loss-halt. 'h' for help. 'tf' / 'tr' for test signals.");
  }

  // 8. Graceful shutdown
  process.on("SIGINT", async () => {
    console.log("\n🛑 Shutting down...");
    clearInterval(guardInterval);
    for (const [symbolKey, eng] of engines) {
      eng.stop();
      if (eng.orderMgr?.position) {
        console.log(`  [${symbolKey}] Closing open position...`);
        try { await eng.orderMgr.forceClose("Shutdown"); }
        catch (e) { console.error(`  [${symbolKey}] forceClose error: ${e.message}`); }
      }
    }
    process.exit(0);
  });

  console.log(`\n✅ Bot running. Press Ctrl+C to stop.\n`);
}

main().catch(err => {
  console.error("\n❌ Fatal error:", err.message);
  console.error(err.stack);
  process.exit(1);
});

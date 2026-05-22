// tradovate-apply-drop-spy-qqq.cjs
//
// Removes SPY and QQQ from the Tradovate bot universe.
//
// Why: Tradovate is a futures-only broker. SPY and QQQ are equities and will
// never resolve on Tradovate's market data feed (returns "UnknownSymbol"
// even with all market data subscriptions active). On the IBKR build SPY/QQQ
// are reference-only for cross-symbol CORR-HEDGE correlation; we drop them
// here and fall back to MNQ↔MES↔MYM correlation, which is still meaningful
// (all three are heavily correlated index futures).
//
// Effect:
//   - config.js: SYMBOLS.SPY and SYMBOLS.QQQ blocks removed
//   - config.js: correlationWatchers map rewired to MNQ/MES/MYM-only
//   - The bot's universe drops from 5 → 3 symbols
//
// All other strategy logic is untouched. This is a Tradovate-only patch.
// Do NOT apply to the IBKR build.

'use strict';
const fs   = require('fs');
const path = require('path');

const CFG_FILE = path.join(__dirname, 'config.js');

function applyPatch(label, src, target, replacement) {
  const count = src.split(target).length - 1;
  if (count === 0) {
    console.error(`  ✗ [${label}] Target not found`);
    console.error(`    Looking for: ${JSON.stringify(target.slice(0, 200))}`);
    process.exit(1);
  }
  if (count > 1) {
    console.error(`  ✗ [${label}] Matches ${count}x — unsafe, aborting`);
    process.exit(1);
  }
  console.log(`  ✓ [${label}]`);
  return src.replace(target, replacement);
}

let cfg = fs.readFileSync(CFG_FILE, 'utf8');

if (cfg.includes('[DROP-SPY-QQQ]')) {
  console.log('Already patched — nothing to do.');
  process.exit(0);
}

// ── Patch 1: remove SYMBOLS.SPY and SYMBOLS.QQQ blocks ─────────────────────
const SPY_QQQ_BLOCK = `  // ── Reference-only symbols (tradeEnabled: false) ──────────────────────────
  // SPY and QQQ stream bars and run the zone state machine for cross-symbol
  // correlation checks. No OrderManager is created; they never take trades.
  // Add zones to manual-zones.json under "SPY" and "QQQ" keys.
  SPY: {
    symbol:         "SPY",
    secType:        "STK",
    exchange:       "SMART",
    currency:       "USD",
    multiplier:     1,           // $1 per share
    tickSize:       0.01,
    maxContracts:   0,           // no trading
    liveBarFile:    "live-bar-SPY.json",
    pythonClientId: 23,
    pythonReqId:    8005,
    primaryExch:   "ARCA",        // required for SMART STK routing
    conId:          null,
    localSymbol:    null,
    tradeEnabled:   false,       // reference-only: zones loaded, no entries
  },
  QQQ: {
    symbol:         "QQQ",
    secType:        "STK",
    exchange:       "SMART",
    currency:       "USD",
    multiplier:     1,           // $1 per share
    tickSize:       0.01,
    maxContracts:   0,           // no trading
    liveBarFile:    "live-bar-QQQ.json",
    pythonClientId: 24,
    pythonReqId:    8006,
    primaryExch:   "NASDAQ",      // required for SMART STK routing
    conId:          null,
    localSymbol:    null,
    tradeEnabled:   false,       // reference-only: zones loaded, no entries
  },
};`;

const SPY_QQQ_REPLACEMENT = `  // [DROP-SPY-QQQ] SPY and QQQ removed for Tradovate build.
  // Tradovate is futures-only and cannot stream equities. Cross-symbol
  // correlation falls back to MNQ ↔ MES ↔ MYM, which are heavily correlated.
  // To re-enable on a futures-capable broker, restore the SPY/QQQ blocks
  // and re-add them to correlationWatchers below.
};`;

cfg = applyPatch('remove SYMBOLS.SPY and SYMBOLS.QQQ blocks', cfg, SPY_QQQ_BLOCK, SPY_QQQ_REPLACEMENT);

// ── Patch 2: rewire correlationWatchers ──────────────────────────────────
const CORR_BLOCK = `  correlationWatchers: {
    // 4-way group: MNQ, MES, SPY, QQQ all cross-reference each other.
    // SPY/QQQ have tradeEnabled:false so they never enter trades, but their
    // zone states (TESTING, FLIPPED, etc.) count as correlation signals for
    // MNQ and MES entries and the CORR-HEDGE mid-trade hedge.
    "MNQ": ["MES", "SPY", "QQQ"],
    "MES": ["MNQ", "SPY", "QQQ"],
    "SPY": ["MNQ", "MES", "QQQ"],
    "QQQ": ["MNQ", "MES", "SPY"],
    "MYM": [],
  },`;

const CORR_REPLACEMENT = `  correlationWatchers: {
    // [DROP-SPY-QQQ] Tradovate build: SPY/QQQ unavailable. Rewired to a
    // 3-way futures-only group. MNQ, MES, and MYM all cross-reference each
    // other for zone state correlation and the CORR-HEDGE mid-trade hedge.
    "MNQ": ["MES", "MYM"],
    "MES": ["MNQ", "MYM"],
    "MYM": ["MNQ", "MES"],
  },`;

cfg = applyPatch('rewire correlationWatchers to MNQ/MES/MYM', cfg, CORR_BLOCK, CORR_REPLACEMENT);

fs.writeFileSync(CFG_FILE, cfg, 'utf8');
console.log(`\n  config.js patched`);

// ── Verification ─────────────────────────────────────────────────────────
console.log('\n── Verification ──');
const v = fs.readFileSync(CFG_FILE, 'utf8');
const checks = [
  ['[DROP-SPY-QQQ] marker present',     v.includes('[DROP-SPY-QQQ]')],
  ['SPY block removed',                 !v.includes('SPY: {')],
  ['QQQ block removed',                 !v.includes('QQQ: {')],
  ['MYM still present',                 v.includes('MYM: {')],
  ['MNQ still present',                 v.includes('MNQ: {')],
  ['MES still present',                 v.includes('MES: {')],
  ['correlationWatchers has MNQ→MES,MYM', /["']MNQ["']\s*:\s*\[\s*["']MES["']\s*,\s*["']MYM["']/.test(v)],
  ['correlationWatchers has MYM→MNQ,MES', /["']MYM["']\s*:\s*\[\s*["']MNQ["']\s*,\s*["']MES["']/.test(v)],
];

let allPass = true;
for (const [label, result] of checks) {
  console.log(`  ${result ? '✓' : '✗'} ${label}`);
  if (!result) allPass = false;
}
if (!allPass) { console.error('\nSome checks failed.'); process.exit(1); }

console.log('\n[1/1] Patch applied.\n');
console.log('What changes:');
console.log('  - Bot universe: MNQ, MES, MYM (was MNQ, MES, MYM, SPY, QQQ)');
console.log('  - CORR-HEDGE: futures-only cross-correlation');
console.log('  - manual-zones.json: SPY/QQQ entries (if any) will be ignored');
console.log('');
console.log('Next:');
console.log('  node --check config.js');
console.log('  npm run paper');
console.log('');

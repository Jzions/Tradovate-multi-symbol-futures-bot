// apply-vwap-block.cjs
//
// Adds VWAP block when VWAP sits between entry and TP1 with < 1R clearance.
//
// Current behavior:
//   VWAP between entry and TP1, >= 1R away → adjust TP1 to VWAP ± buffer
//   VWAP between entry and TP1, <  1R away → do nothing (trade fires normally)
//
// New behavior:
//   VWAP between entry and TP1, >= 1R away → adjust TP1 to VWAP ± buffer (unchanged)
//   VWAP between entry and TP1, <  1R away → BLOCK trade (return false)
//   VWAP not between entry and TP1         → trade fires normally (unchanged)
//
// _adjustSignalForVwap now returns:
//   true  → trade blocked (VWAP too close, < 1R clearance)
//   false → trade proceeds (no VWAP issue or VWAP adjusted TP1)
//
// Caller at L564 checks the return value and blocks if true.

'use strict';
const fs   = require('fs');
const path = require('path');

const SE_FILE = path.join(__dirname, 'symbol-engine.js');

function applyPatch(label, src, target, replacement) {
  const count = src.split(target).length - 1;
  if (count === 0) {
    console.error(`  ✗ [${label}] Target not found`);
    console.error(`    Looking for: ${JSON.stringify(target.slice(0, 120))}`);
    process.exit(1);
  }
  if (count > 1) {
    console.error(`  ✗ [${label}] Matches ${count}x — unsafe`);
    process.exit(1);
  }
  console.log(`  ✓ [${label}]`);
  return src.replace(target, replacement);
}

let se = fs.readFileSync(SE_FILE, 'utf8');

if (se.includes('VWAP-BLOCK')) {
  console.log('Already patched — nothing to do.');
  process.exit(0);
}

// ════════════════════════════════════════════════════════════════════════════
// P1 — Update _adjustSignalForVwap to return true when blocking
// ════════════════════════════════════════════════════════════════════════════
se = applyPatch(
  'P1 _adjustSignalForVwap block logic',
  se,
  `  _adjustSignalForVwap(signal) {
    if (!signal || this.currentVWAP == null) return;
    if (BOT.vwapEnabled === false) return;
    const vwap   = this.currentVWAP;
    const entry  = signal.entry;
    const risk   = signal.risk;
    const atr    = signal.trailAtr ?? 0;
    const buf    = atr * (BOT.vwapBufferAtrMult ?? 0.10);
    const isLong = signal.type === "LONG";
    if (isLong && vwap > entry && vwap < signal.tp1) {
      if ((vwap - entry) >= risk) {
        signal.tp1 = +(vwap + buf).toFixed(2);
        signal.vwapAdjustedTp1 = true;
        console.log(\`[\${this.symbolKey}] [VWAP] TP1 → \${signal.tp1} (VWAP=\${vwap} +buf=\${buf.toFixed(2)})\`);
      }
    } else if (!isLong && vwap < entry && vwap > signal.tp1) {
      if ((entry - vwap) >= risk) {
        signal.tp1 = +(vwap - buf).toFixed(2);
        signal.vwapAdjustedTp1 = true;
        console.log(\`[\${this.symbolKey}] [VWAP] TP1 → \${signal.tp1} (VWAP=\${vwap} -buf=\${buf.toFixed(2)})\`);
      }
    }
  }`,
  `  _adjustSignalForVwap(signal) {
    if (!signal || this.currentVWAP == null) return false;
    if (BOT.vwapEnabled === false) return false;
    const vwap   = this.currentVWAP;
    const entry  = signal.entry;
    const risk   = signal.risk;
    const atr    = signal.trailAtr ?? 0;
    const buf    = atr * (BOT.vwapBufferAtrMult ?? 0.10);
    const isLong = signal.type === "LONG";

    if (isLong && vwap > entry && vwap < signal.tp1) {
      if ((vwap - entry) >= risk) {
        // [VWAP] VWAP between entry and TP1 with >= 1R clearance — adjust TP1
        signal.tp1 = +(vwap + buf).toFixed(2);
        signal.vwapAdjustedTp1 = true;
        console.log(\`[\${this.symbolKey}] [VWAP] TP1 → \${signal.tp1} (VWAP=\${vwap} +buf=\${buf.toFixed(2)})\`);
      } else {
        // [VWAP-BLOCK] VWAP between entry and TP1 with < 1R clearance — block trade
        console.log(\`[\${this.symbolKey}] [VWAP-BLOCK] Trade blocked — VWAP \${vwap} is only \${(vwap - entry).toFixed(2)}pt from entry (< 1R=\${risk.toFixed(2)})\`);
        return true;
      }
    } else if (!isLong && vwap < entry && vwap > signal.tp1) {
      if ((entry - vwap) >= risk) {
        // [VWAP] VWAP between entry and TP1 with >= 1R clearance — adjust TP1
        signal.tp1 = +(vwap - buf).toFixed(2);
        signal.vwapAdjustedTp1 = true;
        console.log(\`[\${this.symbolKey}] [VWAP] TP1 → \${signal.tp1} (VWAP=\${vwap} -buf=\${buf.toFixed(2)})\`);
      } else {
        // [VWAP-BLOCK] VWAP between entry and TP1 with < 1R clearance — block trade
        console.log(\`[\${this.symbolKey}] [VWAP-BLOCK] Trade blocked — VWAP \${vwap} is only \${(entry - vwap).toFixed(2)}pt from entry (< 1R=\${risk.toFixed(2)})\`);
        return true;
      }
    }
    return false;
  }`
);

// ════════════════════════════════════════════════════════════════════════════
// P2 — Check return value at call site and block if true
// ════════════════════════════════════════════════════════════════════════════
se = applyPatch(
  'P2 check return value at call site',
  se,
  `          this._adjustSignalForVwap(signal);
          if (signal.isBOSRetest) this.pendingBOS = null;`,
  `          // [VWAP-BLOCK] Block trade if VWAP sits within 1R of entry
          const _vwapBlocked = this._adjustSignalForVwap(signal);
          if (_vwapBlocked) {
            logEval({
              type:     "TRADE_BLOCKED",
              symbol:   this.symbolKey,
              signalId: signal.signalId || null,
              reason:   "VWAP_INSUFFICIENT_CLEARANCE",
              entry:    signal.entry,
              sl:       signal.stopLoss,
            });
            return;
          }
          if (signal.isBOSRetest) this.pendingBOS = null;`
);

fs.writeFileSync(SE_FILE, se, 'utf8');
console.log(`\n  symbol-engine.js patched`);

// ════════════════════════════════════════════════════════════════════════════
// VERIFY
// ════════════════════════════════════════════════════════════════════════════
console.log('\n── Verification ──');
const sv = fs.readFileSync(SE_FILE, 'utf8');
const checks = [
  ['VWAP-BLOCK log line present',       sv.includes('VWAP-BLOCK')],
  ['Returns true on block',             sv.includes('return true;')],
  ['Returns false on no-block',         sv.includes('return false;')],
  ['Call site checks return value',     sv.includes('_vwapBlocked')],
  ['Logs VWAP_INSUFFICIENT_CLEARANCE',  sv.includes('VWAP_INSUFFICIENT_CLEARANCE')],
];

let allPass = true;
for (const [label, result] of checks) {
  console.log(`  ${result ? '✓' : '✗'} ${label}`);
  if (!result) allPass = false;
}
if (!allPass) { console.error('\nSome checks failed.'); process.exit(1); }

console.log('\n[2/2] All patches applied.\n');
console.log('VWAP behavior:');
console.log('  VWAP between entry/TP1, >= 1R away → TP1 adjusted to VWAP ± buffer');
console.log('  VWAP between entry/TP1, <  1R away → trade BLOCKED');
console.log('  VWAP not between entry/TP1          → trade fires normally');
console.log('\nLog: [VWAP-BLOCK] Trade blocked — VWAP X is only Y pt from entry (< 1R=Z)');
console.log('\nRun: node --check symbol-engine.js');
console.log('Run: npm run paper\n');

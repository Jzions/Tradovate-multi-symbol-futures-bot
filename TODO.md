# Multi-Symbol Futures Bot — TODO

Tracking deferred work, known issues, and scaling considerations.
Last updated at end of initial build (May 5, 2026).

---

## Before going live

**These must be done before flipping to `npm run live`:**

- [ ] Set `BOT.sessionFilterEnabled: true` in config.js (currently `false` for testing)
- [ ] Verify `manual-zones.json` is populated for the day's symbols
- [ ] Run a full paper session at least once and review log output for unexpected errors
- [ ] Review `BOT.maxConsecutiveLosses` threshold (currently 3) — is that the right cap for your account?
- [ ] Decide whether you want EOD auto-close (currently off — bot trades through close)

---

## Stage 7 — Deferred (until paper observation suggests it's needed)

**Goal:** thread per-symbol config through strategy.js so `SYMBOL_OVERRIDES` actually affects signal detection.

**Why deferred:** all 3 current symbols (MNQ/MES/MYM) are equity index futures with similar dynamics. MNQ-tuned defaults in BOT may produce reasonable behavior on MES/MYM without per-symbol tuning. Deferred until live paper data shows specific threshold mismatches.

**Approach when picked up:**

1. In `strategy.js`: add `let cfg = BOT;` at top + `export function useSymbolConfig(c) { cfg = c; }`
2. Mechanical find-replace `BOT.` → `cfg.` across the file (~80-100 occurrences)
3. In `symbol-engine.js`: call `useSymbolConfig(this.cfg)` before every `detectSignal()` and `detectBOSBreak()` invocation
4. Populate `SYMBOL_OVERRIDES` in `config.js` for any thresholds that diverge between symbols

**Suspected per-symbol overrides** (audit when ready):
- `flagZoneProximity` (100pt MNQ-tuned; MES likely ~25, MYM may be ~150)
- `pdRoundNumberInterval` (500pt MNQ; MES ~100, MYM ~500-1000)
- `pdMinSwingSize` (30pt MNQ; MES ~8, MYM ~50)
- `flagLow - 4` SL buffer literal in flag SL calc (find and parameterize)

---

## Scaling work — when adding symbols past 3

These don't block anything until you scale, but worth doing before going past ~10 symbols:

### Operational

- [ ] **Auto-generate `launch-bridges.bat` from config.js.** A small Node script (`generate-bridges.js`) that reads `SYMBOLS` and emits the .bat. At 20 symbols, hand-editing 20 blocks gets error-prone (clientId/reqId/output filename must stay in sync).
- [ ] **Bridge log file redirection.** Each Python bridge writes stdout to `logs/bridge-<SYM>.log` instead of cluttering 20 cmd windows. Modify launcher to use `> logs\bridge-MNQ.log 2>&1`.
- [ ] **Bridge health watchdog in Node.** Periodic check that `live-bar-<SYM>.json` mtime is recent during market hours. If stale > 2 minutes, log warning. Optionally relaunch the Python process.
- [ ] **Per-symbol Node log files.** Each engine's logs to `logs/<SYM>.log` while keeping a summary on the main console. Useful at 20 symbols where main console becomes unreadable.

### Architectural (only at scale)

- [ ] **TWS clientId consolidation past ~25 symbols.** TWS caps API clients at 32. At 20 symbols we use 21 (Node + 20 bridges). Past ~25, consolidate Python bridges into one multi-symbol process (one TWS connection subscribing to N contracts).
- [ ] **Concurrent-position aggregate cap.** Currently $250/trade × 20 symbols = up to $5,000 of risk in flight if all signal at once. Aggregate session-guard halts after 3 consecutive LOSSES, but doesn't cap concurrent OPEN positions. Consider adding `maxConcurrentSymbols` or `maxAggregateContracts` to session-guard.
- [ ] **Single-file zones tolerance at scale.** At 20 symbols × ~5 zones = 100-zone JSON file. Loader already handles per-symbol parse failures gracefully. Consider switch to per-symbol files (`zones/manual-zones-MNQ.json`, etc.) only if the single file becomes hard to manage.

---

## Quarterly maintenance

**Every 3 months when futures contracts roll** (March, June, September, December — typically 2nd Thursday):

- [ ] Update `--local-symbol` values in `launch-bridges.bat`. Current: M6 (June 2026). Roll codes: H=Mar, M=Jun, U=Sep, Z=Dec.
- [ ] Verify `maxContracts` per symbol in `config.js` still reflects ~$670k notional cap — recalculate if prices have drifted significantly.

---

## Known issues from baseline (not multi-symbol-specific)

Inherited from the single-symbol bot. Documented but not fixed during multi-symbol fork — these were either intentional choices or pre-existing bugs that don't block anything.

- **Bull/Bear Flag proximity check uses non-existent `zone.price` field on manual zones.** Effect: every flag is treated as tier-1 (at-zone confidence). Flagged in original handoff doc as intentional — leave alone for now to allow more fires; tighten later when zone.price is properly populated for manual zones.
- **Dead code site 2 for flag detection** (in original strategy.js around line 1758). Effectively unreachable due to the proximity bug above. Will resolve when the proximity bug is fixed.
- **`SymbolEngine.stop()` doesn't call `orderMgr.stop()`.** Listener leak risk if engines are dynamically stopped (not at shutdown). Cosmetic for now since SIGINT shutdown is followed by `process.exit(0)` which reclaims everything. Fix: add `if (this.orderMgr) this.orderMgr.stop();` to `SymbolEngine.stop()`.
- **`Next valid order ID: 1` printed twice on connect.** Cosmetic noise from @stoqey/ib's nextValidId event firing twice. No functional impact.
- **State machine FLIPPED→HELD-as-resistance transition.** When a zone undergoes load-time flip inference, it stamps state=FLIPPED but the type-inversion-at-end-of-loop only fires on subsequent bars when `newState !== oldState`. Worth observing whether R1-style flipped zones eventually act as resistance from below or get stuck in FLIPPED state. Pre-existing.

---

## Validation status

- ✅ Bot boots end-to-end on paper (May 5, 2026)
- ✅ Per-symbol contract resolution works
- ✅ Per-symbol historical warmup works
- ✅ Per-symbol manual zones load with skip-if-empty
- ✅ Per-symbol flatten-on-startup is correctly scoped (doesn't touch other symbols)
- ✅ Python bridge → Node file polling → bar processing pipeline works
- ✅ Aggregate session guard works with per-symbol log context
- ✅ R1 load-time flip transition observed correctly

**Not yet validated in live paper observation:**

- Cases 1–5 entry signals firing
- Bull/Bear flag entry signals firing
- BOS retest signals firing
- TP1/TP2/TP3 transitions on a real fill
- Stop-out behavior
- Per-symbol P&L tracking accuracy (multiplier in close-drift reconciliation)
- Aggregate consecutive-loss halt behavior across symbols
- MES/MYM behavior with their own zones populated

---

## Dual-bot coexistence (current state)

**Old single-symbol bot:** Node clientId 1, bridge clientId 10
**New multi-symbol bot:** Node clientId 2, bridges clientIds 20/21/22

Both can run simultaneously with no conflicts. If you scale to 20 symbols on the multi-symbol bot, bridges will use 20-39 — still no overlap with old bot.

---

## Daily operating workflow (current)

Each morning before trading:
1. Post chart screenshots to Claude → get JSON blob with all 3 symbols' zones
2. Open `manual-zones.json` in notepad → paste blob → save
3. Open TWS in paper mode (port 7497)
4. Run `launch-bridges.bat` → wait for "Live streaming active" in all 3 windows
5. Run `npm run paper` (or `npm run live` once `sessionFilterEnabled=true`)

End of day / shutdown:
1. Ctrl+C in the bot's cmd window → graceful shutdown, force-closes any open positions
2. Ctrl+C in each bridge window

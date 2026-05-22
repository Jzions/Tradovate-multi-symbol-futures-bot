// ─── signal-eval-logger.js ────────────────────────────────────────────────────
// ML data-collection log. Append-only JSONL written to signal-eval.jsonl in
// the bot working directory. Used by Phase 1 (signal detection) and Phase 2
// (trade lifecycle) instrumentation.
//
// Schema (one event per line):
//   { ts: <unix-ms>, symbol: <string>, type: <event-type>, ...event-fields }
//
// Multi-symbol design: caller sets the current symbol via setLogContext({ symbol })
// before any logEval() call. logEval automatically tags each event with the
// current symbol context. Node is single-threaded — no race risk between
// SymbolEngines because each engine processes its bars synchronously.
//
// All file operations are wrapped in try/catch — logging failures (disk full,
// permission, etc.) NEVER break the bot.

import { appendFileSync } from "fs";

const LOG_PATH = "signal-eval.jsonl";

// Module-level current context. Set by SymbolEngine before processing.
let _currentSymbol = null;

/**
 * Set the current symbol context. SymbolEngine should call this at the top of
 * each bar processing routine so subsequent logEval() calls get tagged.
 */
export function setLogContext({ symbol = null } = {}) {
  _currentSymbol = symbol;
}

export function getCurrentSymbol() {
  return _currentSymbol;
}

/**
 * Append a single event to signal-eval.jsonl. Automatically adds ts and symbol.
 * Pass `event.symbol` explicitly to override the context (rarely needed).
 */
export function logEval(event) {
  try {
    const payload = {
      ts:     Date.now(),
      symbol: event.symbol ?? _currentSymbol,
      ...event,
    };
    appendFileSync(LOG_PATH, JSON.stringify(payload) + "\n");
  } catch (_) {
    // Never break the bot for logging failures.
  }
}

/**
 * Generate a unique signal ID — links SIGNAL_FIRED to all downstream
 * TRADE_OPENED / TRADE_LIFECYCLE / TRADE_OUTCOME events for that signal.
 */
export function newSignalId() {
  return "sig_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8);
}

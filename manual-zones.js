// â”€â”€â”€ manual-zones.js â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Manual zone management â€” multi-symbol version.
//
// Loads hand-fed support/resistance zones from a SINGLE manual-zones.json
// file with all symbols keyed at the root. Provides:
//
//   hasZonesForSymbol(symbolKey)      â€” quick existence check (pre-flight)
//   loadManualZones(symbolKey, price) â€” full load + classify for one symbol
//   logZones / logZoneStateChange     â€” diagnostics
//   updateZoneStates                  â€” per-bar state machine (HELD/TESTING/BROKEN/RECLAIM_WINDOW/FLIPPED)
//
// Expected JSON shape:
//   {
//     "asOf": "2026-05-05",
//     "symbols": {
//       "MNQ": { "notes": "...", "zones": [ { id, top, bot, strength, tags? } ] },
//       "MES": { "notes": "...", "zones": [...] },
//       "MYM": { "notes": "...", "zones": [...] }
//     }
//   }
//
// Symbols missing from the file (or with empty zones arrays) are SKIPPED.
// No auto-detection fallback â€” symbols without zones do not trade today.

import { readFileSync, existsSync } from "fs";
import { BOT } from "./config.js";

const FILE = BOT.manualZonesFile ?? "manual-zones.json";

// â”€â”€â”€ INTERNAL: PARSE THE FILE (ONCE PER CALL) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
function _readFile() {
  if (!existsSync(FILE)) return null;
  try {
    return JSON.parse(readFileSync(FILE, "utf8"));
  } catch (e) {
    console.warn(`[MANUAL-ZONES] Failed to parse ${FILE}: ${e.message}`);
    return null;
  }
}

// â”€â”€â”€ PRE-FLIGHT: DOES THIS SYMBOL HAVE ZONES TODAY? â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Returns true if the file exists, has a symbols.<symbolKey> entry, and that
// entry has a non-empty zones array. Used by index.js to decide whether to
// even create an engine for the symbol.
export function hasZonesForSymbol(symbolKey) {
  const raw = _readFile();
  if (!raw) return false;
  const entry = raw.symbols?.[symbolKey];
  return !!(entry && Array.isArray(entry.zones) && entry.zones.length > 0);
}

// â”€â”€â”€ LOAD ZONES FOR ONE SYMBOL â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Reads manual-zones.json, looks up symbols.<symbolKey>, classifies each zone
// as support/resistance based on currentPrice, and returns zones in the same
// shape strategy.js expects. Returns null if no usable zones.
export function loadManualZones(symbolKey, currentPrice) {
  const raw = _readFile();
  if (!raw) return null;

  const entry = raw.symbols?.[symbolKey];
  if (!entry || !Array.isArray(entry.zones) || entry.zones.length === 0) {
    return null;
  }

  if (currentPrice == null || !Number.isFinite(currentPrice)) {
    console.warn(`[MANUAL-ZONES] [${symbolKey}] currentPrice not available â€” zone type classification may be off`);
  }

  const zones = entry.zones.map((z, idx) => {
    const top = +z.top;
    const bot = +z.bot;
    if (isNaN(top) || isNaN(bot) || top <= bot) {
      console.warn(`[MANUAL-ZONES] [${symbolKey}] Skipping malformed zone at index ${idx}: top=${z.top} bot=${z.bot}`);
      return null;
    }
    const center    = (top + bot) / 2;
    const thickness = (top - bot) / 2;

    // Type assignment: below price = support, above = resistance.
    // Note: the id prefix (R*/S*) is the canonical "original type". If the
    // current-price-based assignment disagrees with the id, updateZoneStates
    // will infer a load-time flip on the first live bar.
    const type = (currentPrice != null && Number.isFinite(currentPrice))
      ? (center < currentPrice ? "support" : "resistance")
      : (z.id?.startsWith("R") ? "resistance" : "support");

    return {
      id:           z.id ?? `Z${idx + 1}`,
      price:        +center.toFixed(2),
      top:          +top.toFixed(2),
      bot:          +bot.toFixed(2),
      thickness,
      type,
      originalType: type,
      strength:     z.strength ?? 7,
      quality:      "STRONG",      // manual zones are always treated as strong
      status:       "fresh",
      state:        "HELD",
      breakBar:     null,
      flipBar:      null,
      breakCount:   0,
      failCount:    0,
      tags:         z.tags ?? [],
      isPATH:       (z.tags ?? []).includes("P-ATH"),
      isManual:     true,
      timeframes:   ["MANUAL"],
    };
  }).filter(z => z !== null);

  return {
    zones,
    meta: {
      asOf:     raw.asOf ?? "unknown",
      notes:    entry.notes ?? "",
      filename: FILE,
      symbol:   symbolKey,
    },
  };
}

// â”€â”€â”€ ZONE LOGGER â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export function logZones(zones, currentPrice, trend, label = "manual zones loaded") {
  if (!zones || zones.length === 0) {
    console.log(`[ZONES] ${label} â€” 0 zones | trend: ${trend} | price: ${currentPrice?.toFixed?.(2) ?? "?"}`);
    return;
  }
  const sorted = [...zones].sort((a, b) => b.price - a.price);
  const supportCount = zones.filter(z => z.type === "support").length;
  const resCount     = zones.filter(z => z.type === "resistance").length;

  console.log(`[ZONES] ${label} â€” ${zones.length} zones | ${resCount} R / ${supportCount} S | trend: ${trend} | price: ${currentPrice?.toFixed?.(2) ?? "?"}`);
  for (const z of sorted) {
    const typeLabel  = (z.type || "").toUpperCase().padEnd(10);
    const stateLabel = (z.state || z.status || "").padEnd(15);
    const dist = currentPrice != null
      ? ` (${(z.price - currentPrice >= 0 ? "+" : "")}${(z.price - currentPrice).toFixed(0)}pt)`
      : "";
    const idLabel = z.id ? ` [${z.id}]` : "";
    const tags = [];
    if (z.isPATH)           tags.push("P-ATH");
    if (z.isPriceDiscovery) tags.push("PD");
    if (z.isPDHL)           tags.push("PDHL");
    const tagStr = tags.length ? ` {${tags.join(",")}}` : "";
    const range  = `${z.bot.toFixed(2)}-${z.top.toFixed(2)}`.padEnd(18);
    console.log(`  ${typeLabel} @ ${range} ${stateLabel} str:${z.strength.toFixed(0)}${dist}${idLabel}${tagStr} [DIAG status=${z.status ?? "?"} flipBar=${z.flipBar ?? "null"}]`);
  }
}

// â”€â”€â”€ STATE TRANSITION LOGGER â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export function logZoneStateChange(zone, oldState, newState, reason = "") {
  const idLabel   = zone.id ? `${zone.id} ` : "";
  const range     = `(${zone.bot.toFixed(2)}-${zone.top.toFixed(2)})`;
  const reasonStr = reason ? ` (${reason})` : "";
  console.log(`[ZONE] ${idLabel}${range} ${oldState} â†’ ${newState}${reasonStr}`);
}

// â”€â”€â”€ ZONE STATE MACHINE (per-bar transitions) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Inspects each zone against the most recent 2-min bar and transitions state.
// States: HELD â†” TESTING â†” BROKEN â†” RECLAIM_WINDOW â†” FLIPPED
//
// Sync rule: legacy z.status field is also updated for backwards compat with
// existing consumers (Bull/Bear Flag detector, etc.):
//   HELD or TESTING       â†’ status: "fresh"
//   BROKEN or RECLAIM_W   â†’ status: "broken"
//   FLIPPED               â†’ status: "flipped"
//
// Also emits [ZONE] log lines on every state transition.
export function updateZoneStates(zones, bar, barIdx, options = {}) {
  if (!zones || zones.length === 0 || !bar) return zones;
  const reclaimWindow = options.reclaimWindowBars ?? 6;

  for (const z of zones) {
    if (!z.isManual) continue;  // only operate on manual zones

    // [BUG-LOAD-FLIP-V2] Load-time flip inference. Use id prefix (R/S) as the
    // canonical original type. If id prefix disagrees with current type, the
    // zone has flipped â€” stamp it.
    if ((z.status === "fresh" || z.status == null) && (z.state == null || z.state === "HELD")) {
      const inferredOrig = (
        z.id && z.id.startsWith("R") ? "resistance" :
        z.id && z.id.startsWith("S") ? "support" : null
      );
      if (inferredOrig && inferredOrig !== z.type) {
        z.state   = "FLIPPED";
        z.status  = "flipped";
        z.flipBar = barIdx;
        z.postFlipExtreme = (z.type === "support") ? bar.high : bar.low;
        z.case5Fired = false;
        if (typeof logZoneStateChange === "function") {
          logZoneStateChange(z, "HELD", "FLIPPED", `inferred from id=${z.id} origType=${inferredOrig} currType=${z.type}`);
        }
        continue;
      }
    }

    const oldState = z.state ?? "HELD";
    let newState   = oldState;
    let reason     = "";

    // [CASE5] state-aware post-flip tracking
    if (z.flipBar != null && z.flipBar !== barIdx) {
      if (z.state === "BROKEN" || z.state === "RECLAIM_WINDOW") {
        z.postFlipExtreme = null;
        z.case5Fired = false;
      } else if (z.state === "HELD" || z.state === "TESTING") {
        if (z.type === "support") {
          z.postFlipExtreme = Math.max(z.postFlipExtreme ?? bar.high, bar.high);
        } else if (z.type === "resistance") {
          z.postFlipExtreme = Math.min(z.postFlipExtreme ?? bar.low, bar.low);
        }
      }
    }

    // â”€â”€â”€â”€ SUPPORT ZONE LOGIC (price above band) â”€â”€â”€â”€
    if (z.type === "support") {
      // [GRACE_PERIOD_RECLAIM] R* zone currently in flipped-support mode within
      // 15 bars of the flip: a single close back below z.top (the near edge)
      // reverts it to resistance immediately. NaN-safety: if z.flipBar is
      // undefined (startup-inferred zone), comparison evaluates false.
      if (z.id && z.id.charAt(0) === "R"
          && z.flipBar !== undefined
          && (barIdx - z.flipBar) < 15
          && bar.close < z.top) {
        if (typeof logZoneStateChange === "function") {
          logZoneStateChange(z, "FLIPPED-support", "HELD-as-resistance",
            `grace-period reclaim: close ${bar.close.toFixed(2)} below ${z.top.toFixed(2)} (${barIdx - z.flipBar} bars since flip)`);
        }
        z.type = "resistance";
        z.state = "HELD";
        z.status = "fresh";
        z.flipBar = barIdx;
        z.postFlipExtreme = bar.low;
        z.case5Fired = false;
        z.flipConfirmCount = 0;
        continue;
      }
      // [REFLIP_CONFIRMATION] Type change support -> resistance requires 2
      // consecutive 2-min closes below z.bot. Counter is checked here BEFORE
      // the state-machine switch so it works the same regardless of whether
      // the zone is starting from HELD, TESTING, FLIPPED, or any other state.
      // Counter resets on any close at or above z.bot.
      if (bar.close < z.bot) {
        z.flipConfirmCount = (z.flipConfirmCount || 0) + 1;
        if (z.flipConfirmCount >= 2) {
          if (typeof logZoneStateChange === "function") {
            logZoneStateChange(z, "FLIPPED-support", "HELD-as-resistance",
              `re-flip: ${z.flipConfirmCount} consecutive closes below ${z.bot.toFixed(2)} (latest ${bar.close.toFixed(2)})`);
          }
          z.type = "resistance";
          z.state = "HELD";
          z.status = "fresh";
          z.flipBar = barIdx;
          z.postFlipExtreme = bar.low;
          z.case5Fired = false;
          z.flipConfirmCount = 0;
          continue;
        }
      } else {
        z.flipConfirmCount = 0;
      }
      switch (oldState) {
        case "HELD":
          if (bar.close < z.bot) {
            // Close beyond zone bottom = immediate flip (1-bar hold rule).
            newState = "FLIPPED";
            reason   = `close ${bar.close.toFixed(2)} below ${z.bot.toFixed(2)} â€” flipping to resistance`;
          } else if (bar.low <= z.top && bar.close >= z.bot) {
            newState = "TESTING";
            reason   = `price wicked into band, low=${bar.low.toFixed(2)}`;
          }
          break;
        case "TESTING":
          if (bar.close < z.bot) {
            // Close beyond zone bottom = immediate flip (1-bar hold rule).
            newState = "FLIPPED";
            reason   = `close ${bar.close.toFixed(2)} below ${z.bot.toFixed(2)} â€” flipping to resistance`;
          } else if (bar.close > z.top) {
            newState = "HELD";
            reason   = `recovered above ${z.top.toFixed(2)}`;
          }
          break;
        case "BROKEN":
          newState = "RECLAIM_WINDOW";
          reason   = `${reclaimWindow} bars to reclaim`;
          z.breakBar = barIdx;
          break;
        case "RECLAIM_WINDOW":
          if (bar.close > z.bot) {
            newState = "HELD";
            if (bar.close < bar.open) z.reclaimedAt = barIdx;
            reason   = `reclaim: close ${bar.close.toFixed(2)} above ${z.bot.toFixed(2)}`;
          } else {
            const isInsideZone = bar.high >= z.bot && bar.high <= z.top;
            const isBearishRej = bar.close < bar.open && bar.high > bar.close && bar.high - Math.max(bar.open, bar.close) > Math.abs(bar.close - bar.open);
            if (isInsideZone && isBearishRej) {
              newState = "FLIPPED";
              reason   = `bearish rejection inside band â€” flip confirmed`;
            } else if (barIdx > (z.breakBar ?? 0) + reclaimWindow) {
              newState = "FLIPPED";
              reason   = `window expired (${reclaimWindow} bars)`;
            }
          }
          break;
        case "FLIPPED":
          // Zone is currently classified as support but has been flipped.
          // If price now closes BELOW z.bot, flip back to resistance immediately.
          // Inline because apply block only fires on newState !== oldState.
          // Type change support -> resistance is handled at the top of the
          // support block via the [REFLIP_CONFIRMATION] consecutive-close
          // counter. State persists in FLIPPED until the counter reaches 2.
          break;
      }
    }

    // â”€â”€â”€â”€ RESISTANCE ZONE LOGIC (price below band) â”€â”€â”€â”€
    if (z.type === "resistance") {
      // [GRACE_PERIOD_RECLAIM] S* zone currently in flipped-resistance mode
      // within 15 bars of the flip: a single close back above z.bot (the
      // near edge) reverts it to support immediately. NaN-safety: if
      // z.flipBar is undefined (startup-inferred zone), evaluates false.
      if (z.id && z.id.charAt(0) === "S"
          && z.flipBar !== undefined
          && (barIdx - z.flipBar) < 15
          && bar.close > z.bot) {
        if (typeof logZoneStateChange === "function") {
          logZoneStateChange(z, "FLIPPED-resistance", "HELD-as-support",
            `grace-period reclaim: close ${bar.close.toFixed(2)} above ${z.bot.toFixed(2)} (${barIdx - z.flipBar} bars since flip)`);
        }
        z.type = "support";
        z.state = "HELD";
        z.status = "fresh";
        z.flipBar = barIdx;
        z.postFlipExtreme = bar.high;
        z.case5Fired = false;
        z.flipConfirmCount = 0;
        continue;
      }
      // [REFLIP_CONFIRMATION] Type change resistance -> support requires 2
      // consecutive 2-min closes above z.top. Counter is checked here BEFORE
      // the state-machine switch so it works the same regardless of whether
      // the zone is starting from HELD, TESTING, FLIPPED, or any other state.
      // Counter resets on any close at or below z.top.
      if (bar.close > z.top) {
        z.flipConfirmCount = (z.flipConfirmCount || 0) + 1;
        if (z.flipConfirmCount >= 2) {
          if (typeof logZoneStateChange === "function") {
            logZoneStateChange(z, "FLIPPED-resistance", "HELD-as-support",
              `re-flip: ${z.flipConfirmCount} consecutive closes above ${z.top.toFixed(2)} (latest ${bar.close.toFixed(2)})`);
          }
          z.type = "support";
          z.state = "HELD";
          z.status = "fresh";
          z.flipBar = barIdx;
          z.postFlipExtreme = bar.high;
          z.case5Fired = false;
          z.flipConfirmCount = 0;
          continue;
        }
      } else {
        z.flipConfirmCount = 0;
      }
      switch (oldState) {
        case "HELD":
          if (bar.close > z.top) {
            // Close beyond zone top = immediate flip (1-bar hold rule).
            newState = "FLIPPED";
            reason   = `close ${bar.close.toFixed(2)} above ${z.top.toFixed(2)} â€” flipping to support`;
          } else if (bar.high >= z.bot && bar.close <= z.top) {
            newState = "TESTING";
            reason   = `price wicked into band, high=${bar.high.toFixed(2)}`;
          }
          break;
        case "TESTING":
          if (bar.close > z.top) {
            // Close beyond zone top = immediate flip (1-bar hold rule).
            newState = "FLIPPED";
            reason   = `close ${bar.close.toFixed(2)} above ${z.top.toFixed(2)} â€” flipping to support`;
          } else if (bar.close < z.bot) {
            newState = "HELD";
            reason   = `recovered below ${z.bot.toFixed(2)}`;
          }
          break;
        case "BROKEN":
          newState = "RECLAIM_WINDOW";
          reason   = `${reclaimWindow} bars to reclaim`;
          z.breakBar = barIdx;
          break;
        case "RECLAIM_WINDOW":
          if (bar.close < z.top) {
            newState = "HELD";
            if (bar.close > bar.open) z.reclaimedAt = barIdx;
            reason   = `reclaim: close ${bar.close.toFixed(2)} below ${z.top.toFixed(2)}`;
          } else {
            const isInsideZone = bar.low >= z.bot && bar.low <= z.top;
            const isBullishRej = bar.close > bar.open && bar.low < bar.close && Math.min(bar.open, bar.close) - bar.low > Math.abs(bar.close - bar.open);
            if (isInsideZone && isBullishRej) {
              newState = "FLIPPED";
              reason   = `bullish rejection inside band â€” flip confirmed`;
            } else if (barIdx > (z.breakBar ?? 0) + reclaimWindow) {
              newState = "FLIPPED";
              reason   = `window expired (${reclaimWindow} bars)`;
            }
          }
          break;
        case "FLIPPED":
          // Zone is currently classified as resistance but has been flipped.
          // If price now closes ABOVE z.top, flip back to support immediately.
          // Inline because apply block only fires on newState !== oldState.
          // Type change resistance -> support is handled at the top of the
          // resistance block via the [REFLIP_CONFIRMATION] consecutive-close
          // counter. State persists in FLIPPED until the counter reaches 2.
          break;
      }
    }

    // â”€â”€â”€â”€ APPLY TRANSITION â”€â”€â”€â”€
    if (newState !== oldState) {
      logZoneStateChange(z, oldState, newState, reason);
      z.state = newState;

      if (newState === "HELD" || newState === "TESTING") {
        z.status = "fresh";
      } else if (newState === "BROKEN" || newState === "RECLAIM_WINDOW") {
        z.status = "broken";
      } else if (newState === "FLIPPED") {
        z.status = "flipped";
        if (z.type === "support") {
          z.type = "resistance";
        } else if (z.type === "resistance") {
          z.type = "support";
        }
        z.flipBar = barIdx;
        z.postFlipExtreme = (z.type === "support") ? bar.high : bar.low;
        z.case5Fired = false;
        z.state  = "HELD";
        z.status = "fresh";
        logZoneStateChange(z, "FLIPPED", `HELD as ${z.type.toUpperCase()}`, "type inverted");
      }
    }
  }

  return zones;
}

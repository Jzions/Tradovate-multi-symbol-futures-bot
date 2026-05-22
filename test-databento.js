// test-databento.js — verify databento-data.js produces correct bars.
// Run with: node test-databento.js   (DATABENTO_API_KEY must be set in env)
//
// This calls the REAL module function fetchHistoricalBars() end-to-end:
// fetch → parse → 1min→2min aggregate → final bar shape. If the printed bars
// have sane MNQ prices (~29,500), recent timestamps, and correct range/body,
// the warmup module works.

import { fetchHistoricalBars } from "./databento-data.js";

async function main() {
  if (!process.env.DATABENTO_API_KEY) {
    console.error("❌ Set DATABENTO_API_KEY first:  $env:DATABENTO_API_KEY=\"db-...\"");
    process.exit(1);
  }
  console.log("Fetching 10 × 2-minute MNQ bars via the module...\n");
  const bars = await fetchHistoricalBars("MNQ", 10);

  console.log(`\nGot ${bars.length} bars. Last 5:\n`);
  for (const b of bars.slice(-5)) {
    const t = new Date(b.time).toISOString();
    console.log(`  ${t}  O:${b.open}  H:${b.high}  L:${b.low}  C:${b.close}  V:${b.volume}  range:${b.range}  body:${b.body}`);
  }

  // Sanity checks
  const last = bars[bars.length - 1];
  const ok =
    bars.length > 0 &&
    last.open > 10000 && last.open < 100000 &&        // MNQ price sanity
    last.range >= 0 && last.body >= 0 &&
    Number.isFinite(last.time);
  console.log(ok ? "\n✅ Bars look correct — warmup module works." : "\n⚠️ Something looks off — check output above.");
}

main().catch((e) => { console.error("❌", e.message); process.exit(1); });

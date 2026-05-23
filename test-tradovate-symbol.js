// ─── test-tradovate-symbol.js ───────────────────────────────────────────────
// STANDALONE PROBE #2. Touches no bot files.
// The chart probe got {"errorCode":"UnknownSymbol"} for "@MNQ" — so before we
// can judge entitlement, we need the symbol string Tradovate actually accepts.
//
// Uses your REST auth (tradovate-auth.restGet) to ask Tradovate directly:
//   GET /contract/suggest?t=MNQ&l=10   — fuzzy suggestions for "MNQ"
//   GET /product/find?name=MNQ         — the product record (if present)
// Prints whatever comes back so we can read off the real front-month symbol
// (e.g. MNQM6) and its contract id.
//
// Run:  node test-tradovate-symbol.js

import { login, restGet, TRADOVATE_HOSTS } from "./tradovate-auth.js";

function log(...a) { console.log("[SYM]", ...a); }

async function tryGet(path) {
  try {
    const data = await restGet(path);
    log(`GET ${path} ->`, JSON.stringify(data).slice(0, 1200));
    return data;
  } catch (e) {
    log(`GET ${path} FAILED: ${e.message}`);
    return null;
  }
}

async function main() {
  log(`env=${process.env.TRADOVATE_ENV || "demo"}  rest=${TRADOVATE_HOSTS.rest}`);
  log("logging in ...");
  const auth = await login();
  log(`login ok. userId=${auth.userId} userStatus=${auth.userStatus}`);

  // 1) Fuzzy suggest — best for discovering the real tradable symbols for MNQ.
  await tryGet(`/contract/suggest?t=MNQ&l=10`);

  // 2) Product lookup — confirms MNQ exists as a product and its details.
  await tryGet(`/product/find?name=MNQ`);

  // 3) Contract suggest variant some deployments use.
  await tryGet(`/contract/suggest?name=MNQ&l=10`);

  log("done. Look above for entries like 'MNQM6' (front month) + their 'id'.");
  process.exit(0);
}

main().catch((e) => {
  console.error("[SYM] fatal:", e.message);
  process.exit(1);
});

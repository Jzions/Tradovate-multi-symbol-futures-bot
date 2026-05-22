# multi-symbol-futures-bot — Tradovate build

This is the Tradovate port of the IBKR/TWS multi-symbol futures bot. Strategy,
engine, and order logic are byte-for-byte identical to the IBKR build. Only the
broker layer was swapped.

## What's different from the IBKR build

**Replaced:**
- `ibkr-tws.js` — now a Tradovate-backed shim (same exports, same signatures)
- Python `live-bars-bridge.py` — gone; native JS WebSocket client built in

**Added:**
- `tradovate-ws.js` — SockJS-style WebSocket framing, heartbeat, request/response
- `tradovate-auth.js` — REST login + 70-min token refresh
- `.env.example` — Tradovate credential template

**Unchanged** (strategy/engine/order logic is identical to IBKR build):
- `strategy.js`, `symbol-engine.js`, `order-manager.js`
- `index.js`, `config.js`, `session-guard.js`
- `manual-zones.js`, `manual-zones.json`, `signal-eval-logger.js`

## Patches reflected in this port

| Date         | File                | Patch                                                                 |
|--------------|---------------------|-----------------------------------------------------------------------|
| May 13–18    | (per handoff doc)   | All session-1/session-2 patches                                       |
| **May 19**   | `symbol-engine.js`  | **CORR-HEDGE Profit Guard** — fire only when in profit, skip in drawdown |
| **May 19**   | `symbol-engine.js`  | **SESSION-SEED** — seed sessionHigh/Low from RTH bars after warmup; fixes mid-session restart R6 gate |

## Setup

```bash
npm install
cp .env.example .env
# fill in TRADOVATE_USERNAME, TRADOVATE_PASSWORD, TRADOVATE_CID, TRADOVATE_SEC, etc.
```

## Run

```bash
# Demo / paper trading
npm run start:demo

# Live
npm run start:live
```

## Architecture notes

- The Tradovate shim file is named `ibkr-tws.js` on purpose — every import site in
  `order-manager.js`, `index.js`, and `symbol-engine.js` points at `./ibkr-tws.js`.
  Renaming the shim file keeps the strategy code untouched.
- `order-manager.js` imports `OrderAction`, `OrderType`, `TimeInForce`, `SecType`,
  and `EventName` from `./ibkr-tws.js` (was: `@stoqey/ib`). The shim re-exports
  those constants with identical values, so the rest of the code is unchanged.
- Tradovate has no native OCA. The shim emulates it: when one leg of an OCA group
  fills, sibling orders are cancelled in software. There is a small race window;
  worst case you get a brief overfill that the engine will flatten.
- Tradovate session tokens last ~80 minutes. The auth module refreshes at 70 min
  and forces a socket reconnect (cheap, ~1s).
- WebSocket connections drop after ~24h regardless of activity; the shim reconnects
  automatically with exponential backoff.
- IBKR-only knobs (`outsideRth`, `transmit`, `reqMarketDataType`) are accepted
  but no-op on Tradovate.
- Account net liq is read from `/accountRiskStatus` with a fallback to
  `/cashBalance/list`.

## Maintenance

Strategy-layer patches port for free — apply the same edit to this folder and the
IBKR folder. The port only needs touching when a change:
1. Adds/renames an export in `ibkr-tws.js`
2. Changes the shape of the order object passed to `ib.placeOrder()`
3. Adds a new event listener in `order-manager.js` not currently routed by the shim

## Pending

- **June 20, 2026:** roll MNQM6/MESM6/MYMM6 → MNQU6/MESU6/MYMU6 (September contracts)

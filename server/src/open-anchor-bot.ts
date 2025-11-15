#!/usr/bin/env ts-node

/**
 * Open-anchored intraday threshold trader for IBKR.
 *
 * For each symbol:
 *   - dayOpen = first valid LAST price of the (simplified) session
 *   - BUY  if flat  && last <= dayOpen * (1 - buyThresh)
 *   - SELL if long  && last >= dayOpen * (1 + sellThresh)
 *
 * Features:
 *   - Reads per-symbol params from strategy-config.json
 *   - Uses allocationPct to slice virtual capital per symbol
 *   - Supports existing positions on startup:
 *       * On connect → reqPositions()
 *       * For any symbol in config with existing long position:
 *           adopts that as st.position
 *       * Ignores price events until position snapshot complete
 *           so first action on that position can be a SELL
 *   - Enforces:
 *       * maxTradesPerDay (0 = unlimited)
 *       * cooldownBars (min number of ticks between trades)
 *
 * IMPORTANT:
 *   - This is example code, not investment advice.
 *   - Test thoroughly on PAPER.
 */

import fs from "fs";
import path from "path";
import {
  IBApi,
  EventName,
  ErrorCode,
  Contract,
  SecType,
  OrderAction,
  MarketOrder,
} from "@stoqey/ib";

// ---------- CLI HELPERS ----------

function arg(key: string, def?: string) {
  const i = process.argv.indexOf(`--${key}`);
  if (i === -1) return def;
  const v = process.argv[i + 1];
  if (!v || v.startsWith("--")) return def;
  return v;
}

function numArg(key: string, def: number): number {
  const v = arg(key);
  if (v === undefined) return def;
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}

function boolArg(key: string, def: boolean): boolean {
  const v = arg(key);
  if (v === undefined) return def;
  const s = v.toLowerCase();
  if (["1", "true", "yes", "y"].includes(s)) return true;
  if (["0", "false", "no", "n"].includes(s)) return false;
  return def;
}

// ---------- STRATEGY CONFIG TYPES ----------

type SymbolConfig = {
  symbol: string;
  exchange: string;          // e.g. "SMART"
  currency: string;          // e.g. "USD"
  buyThresh: number;         // e.g. 0.010   → 1%
  sellThresh: number;        // e.g. 0.015   → 1.5%
  maxTradesPerDay: number;   // 0 = unlimited
  cooldownBars: number;      // # of price events after a trade
  allocationPct?: number;    // optional % of capital for this symbol (0-1)
};

type StrategyConfig = {
  capital?: number;          // default overridden by --capital
  maxRiskPerTradePct?: number;
  symbols: SymbolConfig[];
};

// ---------- LOAD CONFIG ----------

const configPath = arg("config", "strategy-config.json");
if (!fs.existsSync(configPath)) {
  console.error(`Missing --config file: ${configPath}`);
  process.exit(1);
}
const rawCfg: StrategyConfig = JSON.parse(fs.readFileSync(configPath, "utf8"));

// ---------- GLOBAL PARAMS (CLI-OVERRIDABLE) ----------

const capital = numArg("capital", rawCfg.capital ?? 100000);
const maxRiskPerTradePct = numArg(
  "maxRiskPerTradePct",
  rawCfg.maxRiskPerTradePct ?? 5
);

if (!(capital > 0)) throw new Error("--capital must be > 0");
if (!(maxRiskPerTradePct > 0 && maxRiskPerTradePct <= 100)) {
  throw new Error("--maxRiskPerTradePct must be in (0,100]");
}

// ---------- ACCOUNT / CONNECTION SELECTION ----------

type AccountProfile = { id: string; port: number };

const rawAccount = arg("account", "S") || "S";
const accountFlag = rawAccount.toUpperCase();
const paperFlag = boolArg("paper", false);
const host = arg("host", "127.0.0.1")!;

let profile: AccountProfile;

// Presets: adjust IDs/ports for your environment
if (["S", "P", "A", "F", "I"].includes(accountFlag)) {
  switch (accountFlag) {
    case "P": profile = { id: "U7648331", port: 7496 }; break;
    case "A": profile = { id: "U7914923", port: 7496 }; break;
    case "F": profile = { id: "U11743275", port: 7496 }; break;
    case "I": profile = { id: "U6466931", port: 7496 }; break;
    case "S":
    default:
      profile = { id: "DUH673915", port: 7497 }; // paper default
      break;
  }
} else {
  // Treat as direct IB account id, choose port by --paper
  profile = {
    id: rawAccount,
    port: paperFlag ? 7497 : 7496,
  };
}

const clientId = numArg("clientId", 42);

console.log(
  `Using account=${profile.id}, host=${host}, port=${profile.port}, clientId=${clientId}`
);
console.log(
  `Strategy capital=${capital.toFixed(2)}, maxRiskPerTradePct=${maxRiskPerTradePct}%`
);

// ---------- IB CLIENT ----------

const ib = new IBApi({ host, port: profile.port, clientId });

// ---------- SYMBOL STATE ----------

type SymbolState = {
  cfg: SymbolConfig;
  contract: Contract;
  dayOpen: number | null;
  tradesToday: number;
  barsSinceTrade: number;   // ticks since last trade
  position: number;         // local: shares held (long only; 0 or >0)
};

const states = new Map<number, SymbolState>();   // key: tickerId
const tickerIdToSymbol = new Map<number, string>();

const symbolCfgs = rawCfg.symbols;
if (!Array.isArray(symbolCfgs) || symbolCfgs.length === 0) {
  throw new Error("strategy-config.json: 'symbols' must be a non-empty array");
}

const totalAlloc = symbolCfgs.reduce(
  (s, sc) => s + (sc.allocationPct ?? 0),
  0
);

function capitalFor(sym: SymbolConfig): number {
  if (sym.allocationPct && sym.allocationPct > 0) {
    return capital * sym.allocationPct;
  }
  if (totalAlloc > 0) {
    const pct = sym.allocationPct ?? 0;
    return pct > 0 ? capital * (pct / totalAlloc) : capital / symbolCfgs.length;
  }
  return capital / symbolCfgs.length;
}

function makeStockContract(s: SymbolConfig): Contract {
  return {
    symbol: s.symbol,
    secType: SecType.STK,
    currency: s.currency,
    exchange: s.exchange,
  };
}

// ---------- ORDER MANAGEMENT ----------

let nextOrderId = 1;

function sendMarketOrder(
  st: SymbolState,
  side: OrderAction,
  qty: number,
  note: string
) {
  if (qty <= 0) return;
  const orderId = nextOrderId++;
  const order = new MarketOrder(side, qty, true);
  (order as any).account = profile.id;

  console.log(
    `[ORDER] ${side} ${qty} ${st.cfg.symbol} (id=${orderId}) reason=${note}`
  );

  ib.placeOrder(orderId, st.contract, order);
}

// ---------- POSITION ADOPTION ----------

// We wait for positionEnd before trading, so we don't open against unknown inventory.
let positionsInitialized = false;

ib.on(EventName.position, (account, contract, pos, avgCost) => {
  const sym = (contract.symbol || "").toUpperCase();
  if (!sym) return;
  const size = Number(pos) || 0;

  states.forEach((st) => {
    if (st.cfg.symbol.toUpperCase() === sym) {
      if (size > 0) {
        st.position = size;
        console.log(
          `Adopted existing position for ${sym}: ${size} @ avgCost=${avgCost}`
        );
      } else if (size === 0) {
        st.position = 0;
      } else if (size < 0) {
        console.warn(
          `Detected SHORT position ${size} for ${sym}, but bot is long-only. Treating as flat.`
        );
        st.position = 0;
      }
    }
  });
});

ib.on(EventName.positionEnd, () => {
  positionsInitialized = true;
  console.log("Position snapshot complete. Live trading enabled.");
});

// ---------- PRICE HANDLER / STRATEGY LOGIC ----------

function onPrice(tickerId: number, price: number) {
  // Don't trade until we've seen the full position snapshot
  if (!positionsInitialized) return;
  if (!(price > 0)) return;

  const st = states.get(tickerId);
  if (!st) return;

  const { cfg } = st;
  const alloc = capitalFor(cfg);
  const maxRiskAmt = (maxRiskPerTradePct / 100) * alloc;

  // First tick of the "day": anchor dayOpen & reset counters
  if (st.dayOpen === null) {
    st.dayOpen = price;
    st.tradesToday = 0;
    st.barsSinceTrade = cfg.cooldownBars; // allow trading immediately

    const buyLevel = st.dayOpen * (1 - cfg.buyThresh);
    const sellLevel = st.dayOpen * (1 + cfg.sellThresh);
    console.log(
      `[${cfg.symbol}] Day open anchored at ${st.dayOpen.toFixed(4)} ` +
      `(buy≤${buyLevel.toFixed(4)}, sell≥${sellLevel.toFixed(4)}) ` +
      `| adoptedPos=${st.position}`
    );
    return;
  }

  const buyLevel = st.dayOpen * (1 - cfg.buyThresh);
  const sellLevel = st.dayOpen * (1 + cfg.sellThresh);

  // Enforce daily trade cap & cooldown — same logic as simulator
  const hitCap =
    cfg.maxTradesPerDay > 0 && st.tradesToday >= cfg.maxTradesPerDay;
  const inCooldown = st.barsSinceTrade < cfg.cooldownBars;

  if (hitCap || inCooldown) {
    st.barsSinceTrade++;  // each tick moves us closer to cooling down
    return;
  }

  // ---- SELL: exit existing long when threshold hit ----
  if (st.position > 0 && price >= sellLevel) {
    const qty = st.position;
    console.log(
      `[${cfg.symbol}] SELL trigger @ ${price.toFixed(
        4
      )} ≥ ${sellLevel.toFixed(4)} | pos=${st.position}`
    );
    sendMarketOrder(st, OrderAction.SELL, qty, "SELL threshold");
    st.position = 0;
    st.tradesToday++;
    st.barsSinceTrade = 0;  // start cooldown
    return;
  }

  // ---- BUY: open new position only if flat ----
  if (st.position === 0 && price <= buyLevel) {
    const budget = Math.min(maxRiskAmt, alloc);
    const qty = Math.floor(budget / price);
    if (qty <= 0) {
      console.log(
        `[${cfg.symbol}] BUY trigger but qty=0 | price=${price.toFixed(
          4
        )} | budget=${budget.toFixed(2)}`
      );
      st.barsSinceTrade++;   // still move time forward
      return;
    }
    console.log(
      `[${cfg.symbol}] BUY trigger @ ${price.toFixed(
        4
      )} ≤ ${buyLevel.toFixed(4)} | qty=${qty} | budget=${budget.toFixed(2)}`
    );
    sendMarketOrder(st, OrderAction.BUY, qty, "BUY threshold");
    st.position = qty;
    st.tradesToday++;
    st.barsSinceTrade = 0;   // start cooldown
    return;
  }

  // No trade taken, just advance the cooldown counter
  st.barsSinceTrade++;
}

// ---------- IB EVENT WIRING ----------

ib.on(EventName.error, (err, code, reqId) => {
  console.error(`IB ERROR [${code}] reqId=${reqId} msg=${err?.message}`);
  if (code === ErrorCode.CONNECT_FAIL) {
    console.error("Connection failed. Check TWS/Gateway and API settings.");
  }
});

ib.on(EventName.nextValidId, (id) => {
  nextOrderId = id;
  console.log(`Connected. nextValidId=${id}`);
  subscribeAll();
  // Request live positions once (we gate trading on positionsInitialized)
  ib.reqPositions();
});

ib.on(EventName.tickPrice, (tickerId, field, price) => {
  // 4 = LAST, 68 = DELAYED_LAST; adjust if you want BID/ASK logic too
  if (field !== 4 && field !== 68) return;
  onPrice(tickerId, price);
});

// ---------- SUBSCRIPTIONS ----------

function subscribeAll() {
  let tickerId = 1;
  for (const cfg of symbolCfgs) {
    const contract = makeStockContract(cfg);
    const id = tickerId++;

    tickerIdToSymbol.set(id, cfg.symbol);
    states.set(id, {
      cfg,
      contract,
      dayOpen: null,
      tradesToday: 0,
      barsSinceTrade: cfg.cooldownBars,
      position: 0,
    });

    ib.reqMktData(id, contract, "", false, false);
    console.log(
      `Subscribed ${cfg.symbol} (id=${id}) ` +
      `buyThresh=${cfg.buyThresh}, sellThresh=${cfg.sellThresh}, ` +
      `maxTradesPerDay=${cfg.maxTradesPerDay}, cooldownBars=${cfg.cooldownBars}, ` +
      `alloc≈${capitalFor(cfg).toFixed(2)}`
    );
  }
}

// ---------- START / STOP ----------

ib.connect();

process.on("SIGINT", () => {
  console.log("Caught SIGINT, disconnecting...");
  try { ib.disconnect(); } catch {}
  process.exit(0);
});

process.on("SIGTERM", () => {
  console.log("Caught SIGTERM, disconnecting...");
  try { ib.disconnect(); } catch {}
  process.exit(0);
});

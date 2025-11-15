#!/usr/bin/env ts-node

import * as fs from "fs";
import * as path from "path";

const GREEN = "\x1b[32m";
const RED = "\x1b[31m";
const RESET = "\x1b[0m";

// ---------- CLI ----------

type FillMode = "close" | "mid" | "open" | "low" | "high";

type CLI = {
    capital: number;
    maxRiskPerTradePct: number;
    buyMin: number;
    buyMax: number;
    buyStep: number;
    sellMin: number;
    sellMax: number;
    sellStep: number;
    tradesMin: number;
    tradesMax: number;
    tradesStep: number;
    cooldownMin: number;
    cooldownMax: number;
    cooldownStep: number;
    fill: FillMode;
    out: string;
    paths: string[];
};

function parseCLI(argv: string[]): CLI {
    const defaults = {
        capital: 100000,
        maxRiskPerTradePct: 5,
        buyMin: 0.005,
        buyMax: 0.03,
        buyStep: 0.0025,
        sellMin: 0.005,
        sellMax: 0.03,
        sellStep: 0.0025,
        tradesMin: 1,
        tradesMax: 4,
        tradesStep: 1,
        cooldownMin: 0,
        cooldownMax: 10,
        cooldownStep: 2,
        fill: "close" as const,
        out: "strategy-config.json",
    };

    const opts: any = { ...defaults };
    const paths: string[] = [];
    let parsingPaths = false;

    for (let i = 0; i < argv.length; i++) {
        const tok = argv[i];

        if (tok === "--") {
            parsingPaths = true;
            continue;
        }

        if (parsingPaths) {
            paths.push(tok);
            continue;
        }

        if (tok.startsWith("--")) {
            const [flag, inlineVal] = tok.split("=");
            const key = flag.slice(2);
            const val = inlineVal ?? argv[i + 1];
            const hasNext =
                !inlineVal && val !== undefined && !String(val).startsWith("--");

            switch (key) {
                case "capital": opts.capital = Number(val); break;
                case "maxRiskPerTradePct": opts.maxRiskPerTradePct = Number(val); break;

                case "buyMin": opts.buyMin = Number(val); break;
                case "buyMax": opts.buyMax = Number(val); break;
                case "buyStep": opts.buyStep = Number(val); break;

                case "sellMin": opts.sellMin = Number(val); break;
                case "sellMax": opts.sellMax = Number(val); break;
                case "sellStep": opts.sellStep = Number(val); break;

                case "tradesMin": opts.tradesMin = Number(val); break;
                case "tradesMax": opts.tradesMax = Number(val); break;
                case "tradesStep": opts.tradesStep = Number(val); break;

                case "cooldownMin": opts.cooldownMin = Number(val); break;
                case "cooldownMax": opts.cooldownMax = Number(val); break;
                case "cooldownStep": opts.cooldownStep = Number(val); break;

                case "fill":
                    if (["close", "mid", "open", "low", "high"].includes(String(val))) {
                        opts.fill = String(val);
                    }
                    break;

                case "out":
                    opts.out = String(val);
                    break;

                default:
                    console.warn(`Unknown option --${key} ignored.`);
            }

            if (hasNext) i++;
        } else {
            console.warn(`Ignoring positional argument '${tok}'. Use -- before paths.`);
        }
    }

    if (!(opts.capital > 0)) {
        console.error("--capital must be > 0");
        process.exit(1);
    }
    if (!(opts.maxRiskPerTradePct > 0 && opts.maxRiskPerTradePct <= 100)) {
        console.error("--maxRiskPerTradePct must be in (0, 100]");
        process.exit(1);
    }
    if (paths.length === 0) {
        console.error("No files or directories provided. Use: ... -- ./stocks");
        process.exit(1);
    }

    return { ...opts, paths } as CLI;
}

const cli = parseCLI(process.argv.slice(2));

// ---------- Types ----------

type Bar = {
    timestamp?: number;
    datetime: string;
    open: number;
    high: number;
    low: number;
    close: number;
};

type Day = {
    date: string;
    bars: Bar[];
    dayOpen: number;
};

type Trade = {
    action: "BUY" | "SELL";
    dt: string;
    price: number;
    sharesDelta: number;
    cashAfter: number;
};

type SimulationResult = {
    buyThresh: number;
    sellThresh: number;
    maxTradesPerDay: number;
    cooldownBars: number;
    finalShares: number;
    finalCash: number;
    trades: Trade[];
    perDayTradeCounts: Record<string, number>;
};

// ---------- Helpers ----------

function listJsonFiles(target: string): string[] {
    const p = path.resolve(target);
    if (!fs.existsSync(p)) {
        console.warn(`Path does not exist: ${p}`);
        return [];
    }
    const stat = fs.statSync(p);
    if (stat.isDirectory()) {
        return fs.readdirSync(p)
            .filter(f => f.endsWith(".json"))
            .map(f => path.join(p, f));
    }
    if (p.endsWith(".json")) return [p];
    console.warn(`Skipping non-json file: ${p}`);
    return [];
}

function loadBarsFromFile(filePath: string): Bar[] {
    const raw = fs.readFileSync(filePath, "utf8");
    const json = JSON.parse(raw);
    if (!Array.isArray(json)) {
        throw new Error(`Invalid JSON (not array) in ${filePath}`);
    }
    return json.map((o, i) => {
        for (const k of ["datetime", "open", "high", "low", "close"]) {
            if (o[k] === undefined) {
                throw new Error(`Missing '${k}' at index ${i} in ${filePath}`);
            }
        }
        return o as Bar;
    });
}

function groupByDay(bars: Bar[]): Day[] {
    const map = new Map<string, Bar[]>();
    for (const b of bars) {
        const d = b.datetime.split(" ")[0];
        if (!map.has(d)) map.set(d, []);
        map.get(d)!.push(b);
    }
    const days: Day[] = [];

    Array.from(map.entries()).forEach(([date, arr]) => {
        arr.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
        days.push({ date, bars: arr, dayOpen: arr[0].open });

    });


    days.sort((a, b) => a.date.localeCompare(b.date));
    return days;
}

function pickFill(bar: Bar, mode: FillMode): number {
    switch (mode) {
        case "open": return bar.open;
        case "close": return bar.close;
        case "high": return bar.high;
        case "low": return bar.low;
        case "mid": return (bar.high + bar.low) / 2;
    }
}

function frange(start: number, end: number, step: number): number[] {
    const out: number[] = [];
    for (let x = start; x <= end + 1e-12; x += step) {
        out.push(+x.toFixed(10));
    }
    return out;
}

function irange(start: number, end: number, step: number): number[] {
    const out: number[] = [];
    for (let x = start; x <= end; x += step) {
        out.push(x | 0);
    }
    return out;
}

function simulate(
    days: Day[],
    buyThresh: number,
    sellThresh: number,
    capital: number,
    fill: FillMode,
    maxTradesPerDay: number,
    cooldownBars: number
): SimulationResult {
    let cash = capital;
    let shares = 0;
    const trades: Trade[] = [];
    const perDayTradeCounts: Record<string, number> = {};

    for (const day of days) {
        const open = day.dayOpen;
        if (!isFinite(open) || open <= 0) continue;

        let barsSinceTrade = cooldownBars;
        perDayTradeCounts[day.date] = 0;

        for (const bar of day.bars) {
            const price = pickFill(bar, fill);
            if (!isFinite(price) || price <= 0) {
                barsSinceTrade++;
                continue;
            }

            const buy = price <= open * (1 - buyThresh);
            const sell = price >= open * (1 + sellThresh);
            const hitCap =
                maxTradesPerDay > 0 &&
                perDayTradeCounts[day.date] >= maxTradesPerDay;
            const inCooldown = barsSinceTrade < cooldownBars;

            if (inCooldown || hitCap) {
                barsSinceTrade++;
                continue;
            }

            if (shares > 0 && sell) {
                cash += shares * price;
                trades.push({
                    action: "SELL",
                    dt: bar.datetime,
                    price,
                    sharesDelta: -shares,
                    cashAfter: cash,
                });
                perDayTradeCounts[day.date]++;
                shares = 0;
                barsSinceTrade = 0;
            } else if (shares === 0 && buy && cash > price) {
                const canBuy = Math.floor(cash / price);
                if (canBuy > 0) {
                    cash -= canBuy * price;
                    shares = canBuy;
                    trades.push({
                        action: "BUY",
                        dt: bar.datetime,
                        price,
                        sharesDelta: canBuy,
                        cashAfter: cash,
                    });
                    perDayTradeCounts[day.date]++;
                    barsSinceTrade = 0;
                } else {
                    barsSinceTrade++;
                }
            } else {
                barsSinceTrade++;
            }
        }
    }

    return {
        buyThresh,
        sellThresh,
        maxTradesPerDay,
        cooldownBars,
        finalShares: shares,
        finalCash: cash,
        trades,
        perDayTradeCounts,
    };
}

// ---------- MAIN ----------

(async function main() {
    console.log(`Starting optimizer with capital=${cli.capital}, maxRiskPerTradePct=${cli.maxRiskPerTradePct}%`);
    console.log(`Fill mode: ${cli.fill}`);
    console.log(`Output file: ${cli.out}\n`);

    // Expand paths
    let allFiles: string[] = [];
    for (const p of cli.paths) {
        const files = listJsonFiles(p);
        allFiles = allFiles.concat(files);
    }
    allFiles = Array.from(new Set(allFiles));

    if (allFiles.length === 0) {
        console.error("No .json files found in provided paths (after expansion).");
        process.exit(1);
    }
    console.log(`Found ${allFiles.length} json file(s):`);
    allFiles.forEach(f => console.log(" - " + f));

    const buyGrid = frange(cli.buyMin, cli.buyMax, cli.buyStep);
    const sellGrid = frange(cli.sellMin, cli.sellMax, cli.sellStep);
    const tradesGrid = irange(cli.tradesMin, cli.tradesMax, cli.tradesStep);
    const cooldownGrid = irange(cli.cooldownMin, cli.cooldownMax, cli.cooldownStep);

    type Report = {
        symbol: string;
        buyThresh: number;
        sellThresh: number;
        maxTradesPerDay: number;
        cooldownBars: number;
        estFinalCapital: number;
        capitalDiff: number;
        capitalDiffPct: number;
        totalDays: number;
        tradingDays: number;
    };

    const reports: Report[] = [];

    for (const file of allFiles) {
        const symbol = path.basename(file, ".json");
        console.log(`\nOptimizing ${symbol} from ${file}`);

        let bars: Bar[];
        try {
            bars = loadBarsFromFile(file);
        } catch (e: any) {
            console.error(`  Error reading ${file}: ${e?.message || e}`);
            continue;
        }

        const days = groupByDay(bars);
        if (days.length === 0) {
            console.warn(`  No valid days in ${file}, skipping.`);
            continue;
        }

        const lastBar = bars[bars.length - 1];
        const lastPrice = lastBar?.close;
        if (!(lastPrice > 0)) {
            console.warn(`  Invalid last price for ${symbol}, skipping.`);
            continue;
        }

        let best: SimulationResult | null = null;
        let bestEst = -Infinity;

        for (const b of buyGrid) {
            for (const s of sellGrid) {
                if (b <= 0 || s <= 0) continue;
                for (const mt of tradesGrid) {
                    for (const cd of cooldownGrid) {
                        const res = simulate(days, b, s, cli.capital, cli.fill, mt, cd);
                        const est = res.finalCash + res.finalShares * lastPrice;
                        if (Number.isFinite(est) && est > bestEst) {
                            bestEst = est;
                            best = res;
                        }
                    }
                }
            }
        }

        if (!best || !Number.isFinite(bestEst)) {
            console.warn(`  No valid result for ${symbol}, skipping.`);
            continue;
        }

        const perDayCounts = Object.values(best.perDayTradeCounts);
        const tradingDays = perDayCounts.filter(c => c > 0).length;
        const totalDays = days.length;
        const capitalDiff = bestEst - cli.capital;
        const capitalDiffPct = (capitalDiff / cli.capital) * 100;

        console.log(
            `  Best: buy=${best.buyThresh.toFixed(4)}, sell=${best.sellThresh.toFixed(4)}, ` +
            `maxTradesPerDay=${best.maxTradesPerDay}, cooldownBars=${best.cooldownBars}`
        );
        console.log(
            `  EstFinalCapital=${bestEst.toFixed(2)} (${capitalDiff >= 0 ? "+" : ""}${capitalDiff.toFixed(2)}, ` +
            `${capitalDiffPct.toFixed(2)}%), tradingDays=${tradingDays}/${totalDays}`
        );

        reports.push({
            symbol,
            buyThresh: best.buyThresh,
            sellThresh: best.sellThresh,
            maxTradesPerDay: best.maxTradesPerDay,
            cooldownBars: best.cooldownBars,
            estFinalCapital: bestEst,
            capitalDiff,
            capitalDiffPct,
            totalDays,
            tradingDays,
        });
    }

    if (reports.length === 0) {
        console.error("\nNo valid simulations could be run for any symbol. No config written.");
        process.exit(1);
    }

    // Sort by est final capital
    reports.sort((a, b) => b.estFinalCapital - a.estFinalCapital);

    console.log("\n======= Summary (sorted by est. final capital) =======");
    console.table(
        reports.map(r => ({
            symbol: r.symbol,
            estFinalCapital: r.estFinalCapital.toFixed(2),
            buyThresh: r.buyThresh.toFixed(4),
            sellThresh: r.sellThresh.toFixed(4),
            maxTradesPerDay: r.maxTradesPerDay,
            cooldownBars: r.cooldownBars,
            diff:
                (r.capitalDiff >= 0 ? "+" : "") + r.capitalDiff.toFixed(2),
            diffPct:
                (r.capitalDiffPct >= 0 ? "+" : "") +
                r.capitalDiffPct.toFixed(2) +
                "%",
        }))
    );

    // Build allocationPct from estFinalCapital
    const positives = reports.map(r => Math.max(0, r.estFinalCapital));
    const sumPos = positives.reduce((a, b) => a + b, 0);

    const symbols = reports.map((r, i) => {
        let allocationPct: number;
        if (sumPos > 0 && positives[i] > 0) {
            allocationPct = positives[i] / sumPos;
        } else {
            allocationPct = 1 / reports.length;
        }
        return {
            symbol: r.symbol,
            exchange: "SMART",
            currency: "USD",
            buyThresh: +r.buyThresh.toFixed(6),
            sellThresh: +r.sellThresh.toFixed(6),
            maxTradesPerDay: r.maxTradesPerDay,
            cooldownBars: r.cooldownBars,
            allocationPct: +allocationPct.toFixed(6),
        };
    });

    const outPath = path.resolve(cli.out);
    const strategyConfig = {
        capital: cli.capital,
        maxRiskPerTradePct: cli.maxRiskPerTradePct,
        symbols,
    };

    fs.writeFileSync(outPath, JSON.stringify(strategyConfig, null, 2), "utf8");
    console.log(`\n${GREEN}Wrote strategy config:${RESET} ${outPath}`);
})();

// deno-lint-ignore-file safe-ts/no-try-catch
// SUBSTRATE I1 — flow-stripped daily drawdown / rolling-vol compute job.
//
// For every (user, account) pair with a dense daily NAV row, this job bulk-reads
// the CLEAN daily NAV (account_portfolio_value_daily), the external cash flows
// (brokerage_external_cash_flows), and the SP500TR benchmark levels
// (total_return_index_daily); FLOW-STRIPS the daily returns (so a deposit during
// a drawdown cannot mask it) using the existing FX USD-pivot cursor; runs the
// PURE drawdown compute (compute.ts); and batch-upserts one row per (user,
// account, date) into account_drawdown_daily. Idempotent: a re-run overwrites
// existing rows.
//
// Reuse: makeFxCursor + queryFxRates (FX USD-pivot), makeBatchUpserter (chunked
// upsert), and the portfolio-metrics vol/drawdown primitives (inside compute.ts).
//
// Usage: deno run --allow-net --allow-env --allow-read src/main.ts

import { otelLog as log, OtelLogLevel as LogLevel, runTelemeteredJob } from "@castello/otel";
import { closePostgres, initPostgres } from "@castello/safe-postgres";
import { SafeMap, toArray, toNumber } from "@castello/safe-core";
import { toDateStr } from "@castello/utils";
import { makeBatchUpserter } from "../../../services/backend/snaptrade/batch-upserter.ts";
import { makeFxCursor } from "../../../services/backend/snaptrade/portfolio-shared.ts";
import { queryFxRates } from "../../../services/backend/snaptrade/sql.ts";
import { computeAccountDrawdownSeries, type NavObservation } from "./compute.ts";
import { assembleNetFlowUsdByDate } from "./flows.ts";
import { loadEnv } from "./env.ts";
import {
  type AccountDrawdownDailyRow,
  queryBenchmarkLevels,
  queryCleanNav,
  queryDrawdownUniverse,
  queryExternalCashFlowsForDrawdown,
  upsertAccountDrawdownDaily,
} from "./sql.ts";
import { CHUNK, PAIR_PAGE_SIZE, SERVICE_NAME } from "./constants.ts";
import type { Row } from "./types.ts";

const env = loadEnv();

const pairKey = (userId: string, accountId: string): string => `${userId}::${accountId}`;

/** Coerce a raw numeric postgres field to a number, defaulting to `fallback`. */
function num(value: unknown, fallback: number): number {
  const opt = toNumber(value);
  return opt.some ? opt.value : fallback;
}

async function main(): Promise<void> {
  const startedAt = performance.now();
  log(LogLevel.INFO, "=== account_drawdown_daily job starting ===", {});

  // Direct connection with server-side prepared statements (matches the sibling
  // compute jobs' long-lived pool).
  initPostgres({ databaseUrl: env.DATABASE_URL, prepare: true });
  try {
    // 1. Resolve the (user, account) universe from the dense NAV series.
    const universeRows = await queryDrawdownUniverse();
    const pairs = universeRows.map((r) => ({
      userId: `${r.user_id}`,
      accountId: `${r.account_id}`,
    }));
    log(LogLevel.INFO, `Resolved ${pairs.length} (user, account) pairs`, {
      numPairs: pairs.length,
    });

    if (pairs.length === 0) {
      log(LogLevel.WARN, "No pairs with daily NAV; nothing to compute", {});
      return;
    }

    // 2. Load the single SP500TR benchmark level series once for the whole run
    //    (one symbol, small) and key it by date for the per-pair benchmark
    //    drawdown. The wide span covers any account's NAV history.
    const benchmarkLevelByDate = new SafeMap<string, number>();
    const benchRows = await queryBenchmarkLevels("1900-01-01", "2999-12-31");
    for (const r of benchRows) {
      benchmarkLevelByDate.set(toDateStr(r.trading_date), num(r.value, 0));
    }
    log(LogLevel.INFO, `Loaded ${benchmarkLevelByDate.size} SP500TR levels`, {
      numBenchmarkLevels: benchmarkLevelByDate.size,
    });

    // 3. Process the universe in bounded PAGES of pairs (bounded READ memory per
    //    page; bounded WRITE memory via the streaming upserter below).
    const upserter = makeBatchUpserter(CHUNK, upsertAccountDrawdownDaily);
    let numComputed = 0;
    let numSkipped = 0;
    let numFlowsSkipped = 0;

    for (let offset = 0; offset < pairs.length; offset += PAIR_PAGE_SIZE) {
      const pairPage = pairs.slice(offset, offset + PAIR_PAGE_SIZE);
      const pageUserIds = pairPage.map((p) => p.userId);
      const pageAccountIds = pairPage.map((p) => p.accountId);

      // Bulk-read this page's clean NAV and external flows.
      const navRows = await queryCleanNav(pageUserIds, pageAccountIds);
      const flowRows = await queryExternalCashFlowsForDrawdown(pageUserIds, pageAccountIds);

      // Collect the non-USD currencies + date span this page touches, then load
      // exactly the needed FX pairs over that window (narrow, not all ~170 OXR
      // currencies). Assemble fxByDate via the backfill.ts idiom (ccy = USD/<C>).
      const neededCurrencies = new SafeMap<string, true>();
      let minFlowDate: string | undefined;
      let maxFlowDate: string | undefined;
      for (const f of flowRows) {
        const ccy = `${f.currency_code}`;
        if (ccy && ccy !== "USD") neededCurrencies.set(ccy, true);
        const d = toDateStr(f.date);
        if (minFlowDate === undefined || d < minFlowDate) minFlowDate = d;
        if (maxFlowDate === undefined || d > maxFlowDate) maxFlowDate = d;
      }

      // makeFxCursor requires a native Map<string, ReadonlyMap<...>> (a reused
      // boundary helper); build that single structure here.
      // deno-lint-ignore safe-ts/no-globals
      const fxByDate = new Map<string, Map<string, number>>();
      if (neededCurrencies.size > 0 && minFlowDate && maxFlowDate) {
        const fxPairs = toArray(neededCurrencies.keys()).map((c) => `USD/${c}`);
        const fxRows = await queryFxRates(fxPairs, minFlowDate, maxFlowDate);
        for (const r of fxRows) {
          const d = toDateStr(r.date);
          const ccy = `${r.pair}`.slice(4);
          if (!ccy) continue;
          let inner = fxByDate.get(d);
          if (!inner) {
            // deno-lint-ignore safe-ts/no-globals
            inner = new Map<string, number>();
            fxByDate.set(d, inner);
          }
          inner.set(ccy, num(r.rate, 0));
        }
      }

      // Group NAV (sorted ascending as queried) and flow rows by pair.
      const navByPair = new SafeMap<string, NavObservation[]>();
      for (const r of navRows) {
        const key = pairKey(`${r.user_id}`, `${r.account_id}`);
        const existing = navByPair.get(key);
        const arr = existing.some ? existing.value : [];
        if (!existing.some) navByPair.set(key, arr);
        arr.push({ date: toDateStr(r.date), nav_usd: num(r.nav_usd, 0) });
      }

      const flowsByPair = new SafeMap<string, Row[]>();
      for (const r of flowRows) {
        const key = pairKey(`${r.user_id}`, `${r.account_id}`);
        const existing = flowsByPair.get(key);
        const arr = existing.some ? existing.value : [];
        if (!existing.some) flowsByPair.set(key, arr);
        arr.push(r);
      }

      for (const pair of pairPage) {
        const key = pairKey(pair.userId, pair.accountId);
        const navOpt = navByPair.get(key);
        if (!navOpt.some || navOpt.value.length === 0) {
          // Pair has only dirty/forward-filled/non-positive NAV days — no clean
          // series to compute from.
          numSkipped++;
          continue;
        }
        const navByDate = navOpt.value;

        // Build the signed net external flow per RAW calendar date in USD via
        // the pure flow-assembly helper. The stored `amount` is ALREADY signed by
        // the provider (deposits +, withdrawals -), so the helper sums each
        // recognized flow's NATIVE-signed USD value and uses the TYPE only as a
        // whitelist gate — it never derives a sign from the type (that would
        // invert outflows). NOTE: keying is intentionally by the flow's true date
        // (which may be a weekend / holiday / any non-NAV day); compute.ts then
        // attributes each flow to the (prev_clean_date, curr_clean_date] return
        // interval, so a deposit settling on a non-NAV gap day is still stripped
        // and never leaks in as a phantom return. Do NOT pre-snap flows to NAV
        // dates here — that would defeat the gap-agnostic stripping.
        const pairFlowsOpt = flowsByPair.get(key);
        const pairFlows = pairFlowsOpt.some ? pairFlowsOpt.value : [];
        let netFlowUsdByDate = new SafeMap<string, number>();
        if (pairFlows.length > 0) {
          const first = pairFlows[0];
          const seed = first ? toDateStr(first.date) : (minFlowDate ?? "1900-01-01");
          const cursor = makeFxCursor(fxByDate, seed);
          const assembled = assembleNetFlowUsdByDate(pairFlows, cursor);
          netFlowUsdByDate = assembled.netFlowUsdByDate;
          numFlowsSkipped += assembled.numFlowsSkipped;
        }

        const computed = computeAccountDrawdownSeries({
          navByDate,
          netFlowUsdByDate,
          benchmarkLevelByDate,
        });
        if (!computed.ok) {
          log(LogLevel.WARN, "Skipping pair: drawdown compute failed", {
            error: computed.error.message,
          });
          numSkipped++;
          continue;
        }

        const pairRows: AccountDrawdownDailyRow[] = computed.data.map((p) => ({
          user_id: pair.userId,
          account_id: pair.accountId,
          date: p.date,
          daily_return: p.daily_return,
          wealth_index: p.wealth_index,
          peak_wealth: p.peak_wealth,
          drawdown: p.drawdown,
          benchmark_drawdown: p.benchmark_drawdown,
          rolling_vol_21d: p.rolling_vol_21d,
          rolling_vol_63d: p.rolling_vol_63d,
        }));
        await upserter.add(pairRows);
        numComputed++;
      }
    }

    // 4. Flush the remaining tail.
    await upserter.flush();

    log(LogLevel.INFO, "=== account_drawdown_daily job complete ===", {
      numComputed,
      numSkipped,
      numFlowsSkipped,
      numRows: upserter.count(),
      durationMs: Math.round(performance.now() - startedAt),
    });
  } finally {
    await closePostgres();
  }
}

// runTelemeteredJob wraps main in a root span, emits job run/duration metrics,
// flushes telemetry, and exits non-zero on failure. OTel is a no-op unless
// OTEL_ENABLED is "true" (set in the Cloud Run job env).
await runTelemeteredJob(
  { serviceName: SERVICE_NAME, gcpProjectId: env.GOOGLE_CLOUD_PROJECT },
  main,
);

// deno-lint-ignore-file safe-ts/no-try-catch
// Entrypoint for Substrate I2 — the per-day per-name weight panel
// (account_position_weight_daily) compute / refresh job.
//
// For every (user, account) pair with any stored snapshot, this job reuses the
// SnapTrade daily-value engine's bulk fetch (fetchPortfolioValueInputs) and the
// PURE per-name weight compute (computePositionWeightDaily), reading the
// canonical clean-day invested_usd denominators from account_portfolio_value_daily,
// then UPSERTs one row per (user, account, date, ticker_id) over the trailing
// 365-calendar-day window. Idempotent: a re-run overwrites existing rows.
//
// DATA SUBSTRATE ONLY: no label scoring here.
//
// Usage: deno run --allow-net --allow-env --allow-read src/main.ts

import { otelLog as log, OtelLogLevel as LogLevel, runTelemeteredJob } from "@castello/otel";
import { closePostgres, initPostgres } from "@castello/safe-postgres";
import { SafeMap, toNumber } from "@castello/safe-core";
import { toDateStr } from "@castello/utils";
import { fetchPortfolioValueInputs, type Pair, pairKey } from "@castello/snaptrade";
import {
  type AccountPositionWeightDailyRow,
  queryInvestedUsdByPairDate,
  queryWeightPanelUniverse,
  upsertAccountPositionWeightDaily,
} from "./sql.ts";
import { makeBatchUpserter } from "../../../services/backend/snaptrade/batch-upserter.ts";
import { computePositionWeightDaily } from "./compute.ts";
import { loadEnv } from "./env.ts";
import { CHUNK, PAIR_PAGE_SIZE, SERVICE_NAME, WINDOW_DAYS } from "./constants.ts";

const env = loadEnv();

async function main(): Promise<void> {
  const startedAt = performance.now();
  log(LogLevel.INFO, "=== account_position_weight_daily job starting ===", {});

  // Direct connection: keep server-side prepared statements for plan caching
  // across the long-lived pool (matches the sibling Cloud Run jobs).
  initPostgres({ databaseUrl: env.DATABASE_URL, prepare: true });
  try {
    // 1. Resolve the (user, account) universe from stored snapshots.
    const universeRows = await queryWeightPanelUniverse();
    const pairs: Pair[] = universeRows.map((r) => ({
      userId: `${r.user_id}`,
      accountId: `${r.account_id}`,
    }));
    log(LogLevel.INFO, `Resolved ${pairs.length} (user, account) pairs`, {
      numPairs: pairs.length,
    });

    if (pairs.length === 0) {
      log(LogLevel.WARN, "No pairs with stored snapshots; nothing to compute", {});
      return;
    }

    // 2. Process the universe in bounded PAGES of pairs. Fetching inputs +
    //    denominators per page keeps READ memory bounded on a large panel; the
    //    chunked upsert below bounds WRITE memory. The row buffer + flush span
    //    pages so partial pages still batch fully.
    const upserter = makeBatchUpserter(CHUNK, upsertAccountPositionWeightDaily);
    let numComputed = 0;
    let numSkipped = 0;

    for (let offset = 0; offset < pairs.length; offset += PAIR_PAGE_SIZE) {
      const pairPage = pairs.slice(offset, offset + PAIR_PAGE_SIZE);

      // includeUnsupportedInRange: this substrate values unsupported holdings, so
      // an account whose earliest snapshot is unsupported must get its true
      // inception (mirrors the daily-value job).
      const inputsMap = await fetchPortfolioValueInputs(pairPage, {
        includeUnsupportedInRange: true,
      });

      // Clean-day invested_usd denominators for the page, grouped per pair.
      const denomRows = await queryInvestedUsdByPairDate(
        pairPage.map((p) => p.userId),
        pairPage.map((p) => p.accountId),
      );
      const denomByPair = new SafeMap<string, SafeMap<string, number>>();
      for (const r of denomRows) {
        const k = `${r.user_id}:${r.account_id}`;
        const existing = denomByPair.get(k);
        const m = existing.some ? existing.value : new SafeMap<string, number>();
        if (!existing.some) denomByPair.set(k, m);
        const invested = toNumber(r.invested_usd);
        // r.date is a postgres DATE (OID 1082) that deserializes to a JS Date;
        // toDateStr normalizes it to YYYY-MM-DD so the key matches the
        // generateDateRange keys the pure compute looks up against. Without
        // this, every apvd-denominator lookup misses and weights silently fall
        // back to summedPriced, defeating the canonical invested_usd mandate.
        if (invested.some) m.set(toDateStr(r.date), invested.value);
      }

      for (const pair of pairPage) {
        const key = pairKey(pair);
        const inputsResult = inputsMap.get(key);
        if (!inputsResult || !inputsResult.ok) {
          // Do NOT log raw user/account identifiers; the aggregate skip count is
          // logged at completion (mirrors the sibling jobs' count-only logging).
          log(LogLevel.WARN, "Skipping pair: inputs unavailable", {
            error: inputsResult?.ok === false ? inputsResult.error.message : "missing",
          });
          numSkipped++;
          continue;
        }

        const denomOpt = denomByPair.get(`${pair.userId}:${pair.accountId}`);
        const denom = denomOpt.some ? denomOpt.value : new SafeMap<string, number>();
        const computed = computePositionWeightDaily(inputsResult.data, denom, {
          windowDays: WINDOW_DAYS,
        });
        if (!computed.ok) {
          log(LogLevel.WARN, "Skipping pair: compute failed", {
            error: computed.error.message,
          });
          numSkipped++;
          continue;
        }

        const pairRows: AccountPositionWeightDailyRow[] = computed.data.map((p) => ({
          user_id: pair.userId,
          account_id: pair.accountId,
          date: p.date,
          ticker_id: p.ticker_id,
          symbol: p.symbol,
          weight: p.weight,
          position_value_usd: p.position_value_usd,
          target_weight: p.target_weight,
        }));
        await upserter.add(pairRows);
        numComputed++;
      }
    }

    // 3. Flush the remaining tail (rows still below the chunk threshold).
    await upserter.flush();

    log(LogLevel.INFO, "=== account_position_weight_daily job complete ===", {
      numComputed,
      numSkipped,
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
  {
    serviceName: SERVICE_NAME,
    gcpProjectId: env.GOOGLE_CLOUD_PROJECT,
  },
  main,
);

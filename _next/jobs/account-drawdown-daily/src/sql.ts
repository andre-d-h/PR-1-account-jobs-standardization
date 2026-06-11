// SQL queries for the account-drawdown-daily compute job.
//
// Each read function returns raw postgres.js rows; the caller coerces and
// assembles the per-pair Maps. The bulk reads accept parallel-array
// (user_id, account_id) inputs and filter via
// `(user_id, account_id) IN (unnest(uuid[], text[]))` — the canonical bulk-read
// shape used across @castello/snaptrade. The FX read is reused directly from the
// snaptrade sql module (queryFxRates).

import { getSql } from "@castello/safe-postgres";
import { traceDbInsert } from "@castello/otel";
import type { Row } from "./types.ts";

/**
 * The (user_id, account_id) universe to compute drawdown for: every pair that
 * has any dense daily NAV row. Consumes account_portfolio_value_daily (the dense
 * series this substrate is derived from), NOT the raw snapshot tables. Two narrow
 * columns per pair — deliberately UNPAGED (cheap); only the per-pair INPUT reads
 * are paged for memory.
 */
export async function queryDrawdownUniverse(): Promise<Row[]> {
  const sql = getSql();
  return await sql`
    SELECT DISTINCT user_id, account_id FROM account_portfolio_value_daily
    ORDER BY user_id, account_id
  `;
}

/**
 * Clean daily NAV rows for the pairs, ascending by (user, account, date). CLEAN
 * = forward_filled = false AND had_unpriceable_leg = false AND nav_usd > 0, per
 * the substrate's definition of a usable NAV day.
 */
export async function queryCleanNav(
  userIds: string[],
  accountIds: string[],
): Promise<Row[]> {
  const sql = getSql();
  return await sql`
    SELECT user_id, account_id, date, nav_usd
    FROM account_portfolio_value_daily
    WHERE (user_id, account_id) IN (
      SELECT u, a FROM unnest(${userIds}::uuid[], ${accountIds}::text[]) AS t(u, a)
    )
      AND forward_filled = false
      AND had_unpriceable_leg = false
      AND nav_usd > 0
    ORDER BY user_id, account_id, date
  `;
}

/**
 * Recorded external cash flows used to FLOW-STRIP the daily returns, ascending
 * by (user, account, date). Excludes external_asset_transfer_in (an in-kind
 * security transfer that is not a USD cash flow) and zero-amount rows. `amount`
 * is ALREADY SIGNED by the provider (deposits +, withdrawals -); the caller sums
 * each row's native-signed amount and FX-converts to USD without re-signing.
 * `type` is returned so the caller can GATE on it (whitelist the six recognized
 * external-cash types) — NOT to derive a sign. See flows.ts for the assembly.
 */
export async function queryExternalCashFlowsForDrawdown(
  userIds: string[],
  accountIds: string[],
): Promise<Row[]> {
  const sql = getSql();
  return await sql`
    SELECT user_id, account_id, date, type, amount, currency_code
    FROM brokerage_external_cash_flows
    WHERE (user_id, account_id) IN (
      SELECT u, a FROM unnest(${userIds}::uuid[], ${accountIds}::text[]) AS t(u, a)
    )
      AND type != 'external_asset_transfer_in'
      AND amount <> 0
    ORDER BY user_id, account_id, date
  `;
}

/**
 * SP500TR total-return index levels over a date window, ascending by date. The
 * single benchmark for the per-account benchmark drawdown; the caller peak-
 * divides the levels on or before each NAV date.
 */
export async function queryBenchmarkLevels(
  fromDate: string,
  toDate: string,
): Promise<Row[]> {
  const sql = getSql();
  return await sql`
    SELECT trading_date, value
    FROM total_return_index_daily
    WHERE index_symbol = 'SP500TR'
      AND trading_date >= ${fromDate}
      AND trading_date <= ${toDate}
    ORDER BY trading_date
  `;
}

/** A single row destined for account_drawdown_daily. */
export interface AccountDrawdownDailyRow {
  user_id: string;
  account_id: string;
  date: string;
  daily_return: number | null;
  wealth_index: number | null;
  peak_wealth: number | null;
  drawdown: number;
  benchmark_drawdown: number | null;
  rolling_vol_21d: number | null;
  rolling_vol_63d: number | null;
}

/**
 * Bulk-upsert drawdown rows. Idempotent on the UNIQUE business key
 * (user_id, account_id, date): a re-run overwrites every value column. `id` is
 * omitted so gen_random_uuid() fires on insert; updated_at is left to the
 * BEFORE UPDATE trigger (account_drawdown_daily_updated_at_tr) and is NOT set
 * here. No-op when empty.
 */
export async function upsertAccountDrawdownDaily(
  rows: AccountDrawdownDailyRow[],
): Promise<void> {
  if (rows.length === 0) return;
  const sql = getSql();
  await traceDbInsert("account_drawdown_daily", () =>
    sql`
      INSERT INTO account_drawdown_daily ${
      sql(
        rows,
        "user_id",
        "account_id",
        "date",
        "daily_return",
        "wealth_index",
        "peak_wealth",
        "drawdown",
        "benchmark_drawdown",
        "rolling_vol_21d",
        "rolling_vol_63d",
      )
    }
      ON CONFLICT (user_id, account_id, date) DO UPDATE SET
        daily_return       = EXCLUDED.daily_return,
        wealth_index       = EXCLUDED.wealth_index,
        peak_wealth        = EXCLUDED.peak_wealth,
        drawdown           = EXCLUDED.drawdown,
        benchmark_drawdown = EXCLUDED.benchmark_drawdown,
        rolling_vol_21d    = EXCLUDED.rolling_vol_21d,
        rolling_vol_63d    = EXCLUDED.rolling_vol_63d
    `);
}

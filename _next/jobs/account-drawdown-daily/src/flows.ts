// SUBSTRATE I1 — pure, IO-free external-flow assembly for the drawdown compute.
//
// brokerage_external_cash_flows.amount is stored ALREADY SIGNED by the provider:
// deposits arrive positive, withdrawals negative. The canonical consumers honor
// that native sign directly (portfolio-daily.ts sums `amount` into flowsByDate;
// webhook.ts walks `currentCash += amountAcct`); NOTHING in _next re-signs these
// amounts by type or applies Math.abs. This module therefore does NOT derive a
// sign from the flow TYPE — doing so would invert every withdrawal/transfer_out/
// spend (amount=-500 -> +500), turning an outflow into a phantom inflow and
// corrupting the flow-stripped return, wealth index, drawdown, and rolling vol.
//
// The TYPE set is used ONLY as a whitelist GATE: a flow whose type is one of the
// six recognized external-cash types is summed (with its native sign); any other
// type (e.g. a new provider type, or the already SQL-excluded
// external_asset_transfer_in) is SKIPPED and counted, so an unrecognized type can
// never silently leak into the drawdown math.

import { numberIsFinite, SafeMap, toNumber } from "@castello/safe-core";
import { toDateStr } from "@castello/utils";

/**
 * The six recognized external-cash flow types that participate in flow-stripping.
 * Inflows (contribution / transfer_in / reimbursement) and outflows (withdrawal /
 * transfer_out / spend) are NOT distinguished by a derived sign here — the sign
 * already lives in the stored `amount`. This Set is purely a membership gate;
 * external_asset_transfer_in is intentionally absent (it is an in-kind security
 * transfer, not a USD cash flow, and is also excluded in SQL).
 */
export const RECOGNIZED_FLOW_TYPES: ReadonlySet<string> = new Set<string>([
  "contribution",
  "transfer_in",
  "reimbursement",
  "withdrawal",
  "transfer_out",
  "spend",
]);

/**
 * A raw external-cash-flow row, as read from brokerage_external_cash_flows. The
 * index signature mirrors the job's raw postgres.js Row shape
 * (Record<string, unknown>) so a bulk-read row is assignable without a cast; the
 * named fields document the columns this helper coerces.
 */
export interface ExternalFlowRow {
  /** Flow calendar date (any day; not snapped to a NAV date). */
  date?: unknown;
  /** Provider flow type; gated against RECOGNIZED_FLOW_TYPES. */
  type?: unknown;
  /** Provider-signed amount in `currency_code` (deposits +, withdrawals -). */
  amount?: unknown;
  /** ISO currency code of `amount`. */
  currency_code?: unknown;
  [key: string]: unknown;
}

/**
 * Minimal FX-conversion surface the flow assembly needs. Satisfied by
 * {@link makeFxCursor}'s FxCursor (advance + convert), but kept as a tiny local
 * interface so this module stays IO-free and unit-testable with a fake cursor.
 */
export interface FlowFxCursor {
  /** Pull in any rates published on `date`. Called in ascending date order. */
  advance(date: string): void;
  /** Convert `amount` between currencies via USD pivot; null when no rate. */
  convert(amount: number, fromCcy: string, toCcy: string): number | null;
}

/** Outcome of assembling one pair's flows into a net-USD-per-date map. */
export interface AssembledFlows {
  /** Signed net external flow per RAW calendar date, in USD (inflow +, outflow -). */
  netFlowUsdByDate: SafeMap<string, number>;
  /** Count of rows skipped: unrecognized type, non-numeric amount, OR unconvertible currency. */
  numFlowsSkipped: number;
}

/**
 * Assemble one pair's external-cash-flow rows (ascending by date) into the signed
 * net external flow per RAW calendar date, in USD.
 *
 * Sign handling: the stored `amount` is ALREADY SIGNED by the provider, so each
 * recognized flow contributes its NATIVE-signed USD value. We never multiply by a
 * type-derived sign (that would invert outflows). The flow TYPE is consulted only
 * to GATE: rows whose type is not in {@link RECOGNIZED_FLOW_TYPES} are skipped and
 * counted, and rows whose currency cannot be converted to USD are likewise skipped
 * and counted (cannot be stripped safely).
 *
 * Keying is intentionally by the flow's TRUE date (which may be a weekend /
 * holiday / any non-NAV day); the downstream compute attributes each flow to the
 * (prev_clean_date, curr_clean_date] return interval, so a flow on a non-NAV gap
 * day is still stripped. Do NOT pre-snap flows to NAV dates here.
 *
 * `cursor` must be seeded through (and advanced over) the same ascending date
 * order as `rows`; this function advances it once per row.
 */
export function assembleNetFlowUsdByDate(
  rows: ReadonlyArray<ExternalFlowRow>,
  cursor: FlowFxCursor,
): AssembledFlows {
  const netFlowUsdByDate = new SafeMap<string, number>();
  let numFlowsSkipped = 0;

  for (const f of rows) {
    const date = toDateStr(f.date);
    cursor.advance(date);

    const type = `${f.type}`;
    if (!RECOGNIZED_FLOW_TYPES.has(type)) {
      // Unrecognized type: skip rather than risk mis-attributing the flow.
      numFlowsSkipped++;
      continue;
    }

    const amountOpt = toNumber(f.amount);
    if (!amountOpt.some || !numberIsFinite(amountOpt.value)) {
      // Non-numeric / non-finite amount: cannot strip this flow safely. Skip and
      // count it rather than coercing it to a phantom zero flow.
      numFlowsSkipped++;
      continue;
    }
    const amount = amountOpt.value;
    const ccy = `${f.currency_code}`;
    // Convert the ALREADY-SIGNED amount; the sign rides through the FX pivot.
    const usd = cursor.convert(amount, ccy, "USD");
    if (usd === null || !numberIsFinite(usd)) {
      // No FX rate for this currency anywhere in the window — cannot strip this
      // flow safely; skip and count it.
      numFlowsSkipped++;
      continue;
    }

    const prior = netFlowUsdByDate.get(date);
    // Sum the NATIVE-signed USD amount directly — NO type-derived sign.
    netFlowUsdByDate.set(date, (prior.some ? prior.value : 0) + usd);
  }

  return { netFlowUsdByDate, numFlowsSkipped };
}

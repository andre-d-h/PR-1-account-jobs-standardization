// Substrate I2 — PURE per-day per-name weight + trailing-median target compute.
//
// REUSE MANDATE: forward-fill / pricing / FX are NOT reinvented. This mirrors
// computeDailyPortfolioValue's exact cursor seeding + daily walk
// (services/backend/snaptrade/portfolio-value-daily.ts) but RETAINS each name's
// USD value instead of summing into a scalar, then derives
//   weight_i,t       = position_value_i,t / invested_usd_t
//   target_weight_i  = trailing median of name i's in-window weight series.
//
// BOUND (SPEC SCALE): an N-name x M-day panel can be large, so emission is
// bounded to the trailing `windowDays` calendar days ending at the latest
// snapshot date (inputs.today). Cursors are STILL seeded from full pre-window
// history (prices, FX, holdings) so an illiquid name last quoted / snapshotted
// before the window still forward-fills into in-window rows. One row per
// (date, name).
//
// IO-free + read-only on `inputs`: forward-fill lives in local cursors, so the
// same bulk-shared input maps can be reused across many pairs in one batch, and
// the whole module is unit-testable with injected fixtures (no DB, no clock).

import { at, err, ok, SafeMap, toArray } from "@castello/safe-core";
import type { Failure, Result } from "@castello/safe-core";
import { generateDateRange, subtractIsoDays } from "@castello/utils";
// Import the specific snaptrade modules by direct path (NOT the @castello/snaptrade
// root): mod.ts re-exports client/accounts/backfill/... which transitively pull
// pre-existing type errors from unrelated modules (screener handler, price-target)
// into `deno test` type-checking. The direct paths keep the type-graph narrow.
import { makeFxCursor } from "../../../services/backend/snaptrade/portfolio-shared.ts";
import type { PortfolioValueInputs } from "../../../services/backend/snaptrade/portfolio-daily.ts";

/** One panel row: a single (date, name) weight observation. */
export interface PositionWeightPoint {
  date: string;
  /** ticker_list.id for supported names; null for unsupported instruments. */
  ticker_id: string | null;
  symbol: string;
  position_value_usd: number;
  weight: number;
  /** Trailing median of this name's in-window weight series; null if none. */
  target_weight: number | null;
}

export interface ComputeOpts {
  /** Trailing calendar-day window to EMIT, e.g. 365. */
  windowDays: number;
}

interface UnsupportedPriceRow {
  close: number;
  currency: string | null;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Ascending date-string comparator (fixed-width YYYY-MM-DD sorts lexically). */
const byDateAsc = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Median of a numeric array; null when empty. Does not mutate the input. */
function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  const hi = at(s, mid);
  if (!hi.some) return null;
  if (s.length % 2 === 1) return hi.value;
  const lo = at(s, mid - 1);
  return lo.some ? (lo.value + hi.value) / 2 : hi.value;
}

// A name is keyed by its ticker_id (supported) or "U:"+unsupportedTickerId
// (unsupported, which has no ticker_list row -> ticker_id stored as null). The
// key is internal to the compute; the persisted row carries ticker_id + symbol.
interface NameMeta {
  ticker_id: string | null;
  symbol: string;
}

// Interim point carries the internal `key` so pass 2 can attach the per-name
// trailing-median target; `key` is stripped from the returned PositionWeightPoint.
interface InterimPoint {
  key: string;
  date: string;
  ticker_id: string | null;
  symbol: string;
  position_value_usd: number;
  weight: number;
}

/**
 * Pure compute: forward-fill holdings / prices / FX across the trailing window
 * and emit a per-name weight vector per day, plus a trailing-median target per
 * name.
 *
 * `investedUsdByDate` is the clean-day apvd denominator for THIS pair
 * (date -> invested_usd). Days absent from the map fall back to the summed
 * priced-position value for that day, keeping weights consistent with the
 * canonical invested total when available.
 */
export function computePositionWeightDaily(
  inputs: PortfolioValueInputs,
  investedUsdByDate: SafeMap<string, number>,
  opts: ComputeOpts,
): Result<PositionWeightPoint[], Failure> {
  const {
    allStart,
    today,
    holdingsByDate,
    tickerIdToSymbol,
    tickerIdToCurrency,
    unsupportedHoldingsByDate,
    unsupportedTickerInfo,
    unsupportedPriceByDateId,
    priceByDateSymbol,
    fxByDate,
  } = inputs;

  // Trailing window: [max(allStart, today - (windowDays - 1)) .. today]. Never
  // emit before allStart (no information there) nor before the requested window.
  const windowEnd = today;
  const span = opts.windowDays >= 1 ? opts.windowDays : 1;
  const naiveStart = subtractIsoDays(windowEnd, span - 1);
  const windowStart = naiveStart < allStart ? allStart : naiveStart;

  const rangeResult = generateDateRange(windowStart, windowEnd);
  if (!rangeResult.ok) return err("INVALID_DATE_RANGE", rangeResult.error.message);
  const range = rangeResult.data;

  // --- Seed cursors from FULL pre-windowStart history (mirror the engine). ---
  // Walk ALL pre-windowStart dates in order (not just the latest snapshot): the
  // bulk-shared price map is keyed across every pair, so a single-date seed
  // would silently miss an illiquid symbol last quoted earlier.
  const lastGoodPrices = new SafeMap<string, number>();
  for (
    const d of toArray(priceByDateSymbol.keys()).filter((x) => x < windowStart).sort(byDateAsc)
  ) {
    const inner = priceByDateSymbol.get(d);
    if (!inner) continue;
    for (const [sym, px] of inner) lastGoodPrices.set(sym, px);
  }

  const lastGoodUnsupportedPrices = new SafeMap<string, UnsupportedPriceRow>();
  for (
    const d of toArray(unsupportedPriceByDateId.keys()).filter((x) => x < windowStart).sort(
      byDateAsc,
    )
  ) {
    const inner = unsupportedPriceByDateId.get(d);
    if (!inner) continue;
    for (const [id, row] of inner) lastGoodUnsupportedPrices.set(id, row);
  }

  // Seed holdings (supported AND unsupported) from the latest pre-window
  // snapshot so a clipped window still carries positions forward from day one.
  let lastKnownHoldings: Map<string, number> | null = null;
  {
    const ds = toArray(holdingsByDate.keys()).filter((x) => x < windowStart).sort(byDateAsc);
    const lastD = at(ds, ds.length - 1);
    if (lastD.some) lastKnownHoldings = holdingsByDate.get(lastD.value) ?? null;
  }
  let lastKnownUnsupportedHoldings: Map<string, number> | null = null;
  {
    const ds = toArray(unsupportedHoldingsByDate.keys()).filter((x) => x < windowStart).sort(
      byDateAsc,
    );
    const lastD = at(ds, ds.length - 1);
    if (lastD.some) {
      lastKnownUnsupportedHoldings = unsupportedHoldingsByDate.get(lastD.value) ?? null;
    }
  }

  // Stateful FX cursor seeded through windowStart; advance(date) per iteration.
  const fxCursor = makeFxCursor(fxByDate, windowStart);
  const toUsd = (amount: number, fromCcy: string): number | null =>
    fxCursor.convert(amount, fromCcy, "USD");

  // --- Pass 1: per-day per-name USD vectors + weights. ---
  const nameMeta = new SafeMap<string, NameMeta>();
  // Per-name weight series across the in-window days it was held (for median).
  const weightSeries = new SafeMap<string, number[]>();
  const interim: InterimPoint[] = [];

  for (const date of range) {
    const freshHoldings = holdingsByDate.get(date);
    if (freshHoldings !== undefined) lastKnownHoldings = freshHoldings;
    const freshUnsupported = unsupportedHoldingsByDate.get(date);
    if (freshUnsupported !== undefined) lastKnownUnsupportedHoldings = freshUnsupported;

    fxCursor.advance(date);

    const todayPrices = priceByDateSymbol.get(date);
    if (todayPrices && todayPrices.size > 0) {
      for (const [sym, px] of todayPrices) lastGoodPrices.set(sym, px);
    }
    const todayUP = unsupportedPriceByDateId.get(date);
    if (todayUP && todayUP.size > 0) {
      for (const [id, row] of todayUP) lastGoodUnsupportedPrices.set(id, row);
    }

    // Per-name USD values for the day (priceable legs only). Mirrors the
    // engine's per-leg pricing + FX, but kept per-name instead of summed.
    const dayValues: { key: string; meta: NameMeta; usd: number }[] = [];
    let summedPriced = 0;

    if (lastKnownHoldings) {
      for (const [tickerId, qty] of lastKnownHoldings) {
        // 0-qty divestiture markers are excluded from the fetched holdingsByDate
        // (only qty>0 is stored); a sold name drops out when a later snapshot
        // replaces the inner map. Guard anyway (read-only map, engine parity).
        if (qty <= 0) continue;
        const symbol = tickerIdToSymbol.get(tickerId);
        if (symbol === undefined) continue;
        const priceOpt = lastGoodPrices.get(symbol);
        const close = priceOpt.some ? priceOpt.value : 0;
        const holdingNative = qty * close;
        const tickerCurrency = tickerIdToCurrency.get(tickerId) ?? "USD";
        const usd = toUsd(holdingNative, tickerCurrency);
        if (usd === null) continue; // unpriceable leg excluded (engine parity)
        dayValues.push({ key: tickerId, meta: { ticker_id: tickerId, symbol }, usd });
        summedPriced += usd;
      }
    }

    if (lastKnownUnsupportedHoldings) {
      for (const [utId, qty] of lastKnownUnsupportedHoldings) {
        if (qty <= 0) continue;
        const priceRowOpt = lastGoodUnsupportedPrices.get(utId);
        const priceRow = priceRowOpt.some ? priceRowOpt.value : null;
        const close = priceRow?.close ?? 0;
        const holdingNative = qty * close;
        const info = unsupportedTickerInfo.get(utId);
        // Prefer the per-price-row currency (authoritative); fall back to the
        // ticker's stored currency, then CAD (engine parity).
        const tickerCurrency = priceRow?.currency ?? info?.currency ?? "CAD";
        const usd = toUsd(holdingNative, tickerCurrency);
        if (usd === null) continue;
        const symbol = info?.symbol ?? utId;
        dayValues.push({ key: `U:${utId}`, meta: { ticker_id: null, symbol }, usd });
        summedPriced += usd;
      }
    }

    // Denominator: clean apvd invested_usd for the day, else the summed priced
    // legs. Skip days with a non-positive denominator — no weight can form.
    const denomOpt = investedUsdByDate.get(date);
    const denom = denomOpt.some ? denomOpt.value : summedPriced;
    if (!(denom > 0)) continue;

    for (const dv of dayValues) {
      if (!nameMeta.get(dv.key).some) nameMeta.set(dv.key, dv.meta);
      const w = dv.usd / denom;
      const seriesOpt = weightSeries.get(dv.key);
      if (seriesOpt.some) seriesOpt.value.push(w);
      else weightSeries.set(dv.key, [w]);
      interim.push({
        key: dv.key,
        date,
        ticker_id: dv.meta.ticker_id,
        symbol: dv.meta.symbol,
        position_value_usd: round2(dv.usd),
        weight: w,
      });
    }
  }

  // --- Pass 2: attach each name's trailing-median target to every row. ---
  const targetByKey = new SafeMap<string, number | null>();
  for (const [key, series] of weightSeries.entries()) {
    targetByKey.set(key, median(series));
  }

  const out: PositionWeightPoint[] = interim.map((p) => {
    const tOpt = targetByKey.get(p.key);
    return {
      date: p.date,
      ticker_id: p.ticker_id,
      symbol: p.symbol,
      position_value_usd: p.position_value_usd,
      weight: p.weight,
      target_weight: tOpt.some ? tOpt.value : null,
    };
  });

  return ok(out);
}

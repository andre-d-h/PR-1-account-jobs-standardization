// SUBSTRATE I1 — pure, IO-free flow-stripped daily drawdown compute.
//
// Given a clean daily NAV series (forward_filled = false AND
// had_unpriceable_leg = false AND nav_usd > 0), the per-(account,date) signed
// net external flow (FX-converted to USD by the caller), and the SP500TR
// benchmark levels, this builds the per-day drawdown SERIES:
//   - flow-stripped daily return r_t = (nav_t - nav_{t-1} - net_flow_t) / nav_{t-1}
//   - chain-linked wealth index W_t = W_{t-1} * (1 + r_t), W_0 = 1
//   - running peak P_t = max(P_{t-1}, W_t)
//   - drawdown dd_t = W_t / P_t - 1 (<= 0, 0 at new highs, 0 on day 1)
//   - benchmark drawdown by peak-dividing the SP500TR levels over the same dates
//   - rolling annualized realized vol over trailing 21d / 63d windows
//
// REUSE NOTES (per the substrate's reuse mandate):
//   - Rolling vol REUSES calculateAnnualizedVolatility (portfolio-metrics
//     primitives.ts): sample stddev * sqrt(252), needs >= 2 returns; NaN -> null.
//   - The wealth-index / running-peak loop mirrors calculateMaxDrawdown
//     (primitives.ts) but EMITS dd_t per day rather than only the minimum — this
//     per-day SERIES is the substrate's explicitly authorized new code.
//   - r_t intentionally uses the SPEC's prior-day denominator (nav_{t-1}), NOT
//     buildPortfolioDailyReturnsUsd's GIPS midpoint denom (prev + 0.5*flow): the
//     flat-returns-with-deposits acceptance invariant (dd = 0 throughout) is
//     exact only against nav_{t-1}, and buildPortfolioDailyReturnsUsd also
//     requires a cumulative return_usd field that account_portfolio_value_daily
//     does not carry. The small flow-stripping r_t loop is the SPEC's carve-out.
//   - r_t is clamped at -1 to keep the wealth index physical, matching
//     buildPortfolioDailyReturnsUsd's clamp.
//   - GAP-AGNOSTIC FLOW ATTRIBUTION: the clean NAV series is NOT contiguous (the
//     substrate keeps only forward_filled = false AND had_unpriceable_leg = false
//     days, dropping weekends/holidays/unpriceable days), while a cash-flow DATE
//     can land on ANY calendar day. Each flow is therefore attributed to the
//     half-open interval (prev_clean_date, curr_clean_date]: the return between
//     two consecutive clean NAV days nets out EVERY external flow that settled in
//     that gap. This mirrors buildPortfolioDailyReturnsUsd deriving the implied
//     flow per interval rather than matching a flow to one exact date (which
//     would leak a deposit that settled on a non-NAV day in as a phantom return).

import { at, err, numberIsFinite, ok, SafeMap, toArray } from "@castello/safe-core";
import type { Failure, Result } from "@castello/safe-core";
import { calculateAnnualizedVolatility } from "@castello/portfolio-metrics";

/** Trailing windows (trading days) for the rolling realized-vol estimates. */
const VOL_WINDOW_21D = 21;
const VOL_WINDOW_63D = 63;

/** One clean daily NAV observation, ordered ascending by the caller. */
export interface NavObservation {
  date: string;
  nav_usd: number;
}

/** Inputs to the pure drawdown compute. All dates are ISO YYYY-MM-DD strings. */
export interface DrawdownComputeInput {
  /** Clean daily NAV series, ascending by date, contiguous as stored. */
  navByDate: ReadonlyArray<NavObservation>;
  /** Signed net external flow per date, in USD (inflow +, outflow -). */
  netFlowUsdByDate: SafeMap<string, number>;
  /** SP500TR levels keyed by date (used for the benchmark drawdown). */
  benchmarkLevelByDate: SafeMap<string, number>;
}

/** One output row of the drawdown series for a single date. */
export interface DrawdownPoint {
  date: string;
  daily_return: number | null;
  wealth_index: number | null;
  peak_wealth: number | null;
  drawdown: number;
  benchmark_drawdown: number | null;
  rolling_vol_21d: number | null;
  rolling_vol_63d: number | null;
}

/** Map a NaN volatility (window too short / undefined) to null. */
function volOrNull(vol: number): number | null {
  return numberIsFinite(vol) ? vol : null;
}

/** A benchmark date paired with the running peak of ALL levels up to it. */
interface BenchPeakPoint {
  date: string;
  /** Forward-fill level on this benchmark date (positive, finite). */
  level: number;
  /** Running max of every valid SP500TR level on or before this date. */
  runningPeak: number;
}

/**
 * Precompute, over the FULL SP500TR level series, the running peak of all levels
 * up to each benchmark trading date. Sampling the peak only at the account's
 * clean NAV dates would miss highs set on benchmark days that are not NAV days
 * (forward-filled / unpriceable account days, or days before the account's first
 * clean NAV day), understating the benchmark drawdown. Built once per run.
 *
 * Returns an ascending-by-date array; invalid (non-finite / non-positive) levels
 * are dropped so they never poison the running peak.
 */
function buildBenchmarkPeakSeries(
  benchmarkLevelByDate: SafeMap<string, number>,
): BenchPeakPoint[] {
  const sortedDates = toArray(benchmarkLevelByDate.keys()).sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0
  );
  const out: BenchPeakPoint[] = [];
  let runningPeak = -Infinity;
  for (const date of sortedDates) {
    const level = benchmarkLevelByDate.get(date);
    if (!level.some) continue;
    if (!numberIsFinite(level.value) || level.value <= 0) continue;
    if (level.value > runningPeak) runningPeak = level.value;
    out.push({ date, level: level.value, runningPeak });
  }
  return out;
}

/**
 * Resolve the SP500TR (level, runningPeak) on or before `date` (forward-fill),
 * so weekend / holiday NAV dates still get a benchmark drawdown and the peak
 * reflects every benchmark high through that date, not just the account's NAV
 * days. Returns null when no level exists on or before the date.
 * `benchPeakSeries` must be ascending by date.
 */
function benchmarkPeakOnOrBefore(
  date: string,
  benchPeakSeries: ReadonlyArray<BenchPeakPoint>,
): BenchPeakPoint | null {
  // Binary search for the rightmost benchmark date <= `date`.
  let lo = 0;
  let hi = benchPeakSeries.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const midPoint = at(benchPeakSeries, mid);
    if (!midPoint.some) break;
    if (midPoint.value.date <= date) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (found < 0) return null;
  const foundPoint = at(benchPeakSeries, found);
  return foundPoint.some ? foundPoint.value : null;
}

/**
 * Stateful cursor that attributes each signed net external flow to the half-open
 * interval (prevDate, currDate]: strictly after the previous clean NAV date and
 * on or before the current clean NAV date. This makes flow-stripping
 * gap-agnostic — a deposit that settled on a weekend / holiday between two clean
 * NAV days is netted out of the return that spans that gap, instead of leaking
 * in as a phantom return. The clean NAV dates are visited in ascending order, so
 * a single monotonic cursor over the ascending flow dates sums each interval in
 * total-linear time. Flows dated on or before the FIRST clean NAV day are never
 * attributed (they predate the series).
 */
function makeFlowIntervalCursor(
  sortedFlowDates: ReadonlyArray<string>,
  netFlowUsdByDate: SafeMap<string, number>,
): { netUpTo(currDate: string): number } {
  let idx = 0;
  return {
    netUpTo(currDate: string): number {
      let net = 0;
      while (idx < sortedFlowDates.length) {
        const fd = at(sortedFlowDates, idx);
        if (!fd.some) break;
        if (fd.value > currDate) break; // past this interval — leave for later
        const f = netFlowUsdByDate.get(fd.value);
        if (f.some && numberIsFinite(f.value)) net += f.value;
        idx++;
      }
      return net;
    },
  };
}

/**
 * Compute the per-(date) flow-stripped drawdown + rolling-vol series.
 *
 * Returns ok(points) ordered ascending by date, or err(...) if the wealth index
 * goes non-finite (a corrupt input). An empty NAV series yields ok([]).
 */
export function computeAccountDrawdownSeries(
  input: DrawdownComputeInput,
): Result<DrawdownPoint[], Failure> {
  const { navByDate, netFlowUsdByDate, benchmarkLevelByDate } = input;
  if (navByDate.length === 0) return ok([]);

  // Running peak of the FULL SP500TR series (not just at NAV dates) so the
  // benchmark drawdown reflects every market high through each date.
  const benchPeakSeries = buildBenchmarkPeakSeries(benchmarkLevelByDate);
  // Ascending flow dates, walked with a monotonic cursor so interval summation
  // stays total-linear across the whole NAV series.
  const sortedFlowDates = toArray(netFlowUsdByDate.keys()).sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0
  );
  const flowCursor = makeFlowIntervalCursor(sortedFlowDates, netFlowUsdByDate);

  const points: DrawdownPoint[] = [];
  const returns: number[] = [];

  let wealth = 1;
  let peak = 1;

  for (let i = 0; i < navByDate.length; i++) {
    const curr = at(navByDate, i);
    if (!curr.some) break;
    const { date, nav_usd } = curr.value;

    // Advance the cursor once per clean NAV day, in ascending order. On day 0
    // this consumes (and discards) any flows dated on/before the first clean NAV
    // day; on each later day it yields the net flow in (prevDate, date].
    const intervalNet = flowCursor.netUpTo(date);

    let dailyReturn: number | null = null;
    if (i > 0) {
      const prev = at(navByDate, i - 1);
      const prevNav = prev.some ? prev.value.nav_usd : 0;
      // The clean filter guarantees nav_usd > 0; guard defensively so a bad
      // input cannot produce a non-finite return rather than throwing.
      if (numberIsFinite(prevNav) && prevNav > 0) {
        // GAP-AGNOSTIC: strip ALL flows that settled in (prevDate, date], not
        // just those dated exactly on `date`, so a deposit on a non-NAV gap day
        // is still stripped from the return spanning that gap.
        const net = intervalNet;
        let r = (nav_usd - prevNav - net) / prevNav;
        if (!numberIsFinite(r)) {
          return err(
            "INTERNAL_ERROR",
            `Non-finite flow-stripped return computed on ${date}`,
          );
        }
        // Keep the wealth index physical (cannot lose more than 100% in a day);
        // mirrors buildPortfolioDailyReturnsUsd's clamp.
        if (r < -1) r = -1;
        dailyReturn = r;
      }
    }

    if (dailyReturn !== null) {
      wealth *= 1 + dailyReturn;
      if (!numberIsFinite(wealth)) {
        return err("INTERNAL_ERROR", `Non-finite wealth index on ${date}`);
      }
      if (wealth > peak) peak = wealth;
      returns.push(dailyReturn);
    }
    // dd_t = W_t / P_t - 1: naturally <= 0, exactly 0 at a new high and 0 on
    // day 1 (wealth == peak == 1). Mirrors calculateMaxDrawdown's per-step body.
    const drawdown = wealth / peak - 1;

    // Rolling annualized realized vol over the trailing windows. The window
    // counts EMITTED returns (day 1 contributes none), so a fresh series has
    // null vol until at least 2 returns exist.
    const vol21 = returns.length >= 2
      ? volOrNull(calculateAnnualizedVolatility(returns.slice(-VOL_WINDOW_21D)))
      : null;
    const vol63 = returns.length >= 2
      ? volOrNull(calculateAnnualizedVolatility(returns.slice(-VOL_WINDOW_63D)))
      : null;

    // Benchmark drawdown: peak-divide the SP500TR level on or before this date
    // by the running peak of the FULL benchmark series through that date (NOT a
    // peak sampled only at the account's NAV dates), so a market high set on a
    // non-NAV trading day still deepens the benchmark drawdown.
    let benchmarkDrawdown: number | null = null;
    const benchPoint = benchmarkPeakOnOrBefore(date, benchPeakSeries);
    if (benchPoint !== null && benchPoint.runningPeak > 0) {
      benchmarkDrawdown = benchPoint.level / benchPoint.runningPeak - 1;
    }

    points.push({
      date,
      daily_return: dailyReturn,
      wealth_index: wealth,
      peak_wealth: peak,
      drawdown,
      benchmark_drawdown: benchmarkDrawdown,
      rolling_vol_21d: vol21,
      rolling_vol_63d: vol63,
    });
  }

  return ok(points);
}

// Pure unit tests for the flow-stripped drawdown compute. No DB / network.
//
// Encodes the substrate's load-bearing acceptance invariants:
//   - flat-return series WITH deposits => drawdown 0 throughout (no phantom
//     drawdown from flows);
//   - dd <= 0 always, 0 at new highs, 0 on day 1;
//   - a deposit injected during a downturn does NOT mask the drawdown.

import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import type { Failure, Result } from "@castello/safe-core";
import { SafeMap } from "@castello/safe-core";
import { calculateAnnualizedVolatility } from "@castello/portfolio-metrics";
import {
  computeAccountDrawdownSeries,
  type DrawdownPoint,
  type NavObservation,
} from "../compute.ts";

function unwrap(r: Result<DrawdownPoint[], Failure>): DrawdownPoint[] {
  assert(r.ok, `expected ok, got ${r.ok === false ? r.error.message : ""}`);
  return r.ok ? r.data : [];
}

function byDate(points: DrawdownPoint[]): Map<string, DrawdownPoint> {
  const m = new Map<string, DrawdownPoint>();
  for (const p of points) m.set(p.date, p);
  return m;
}

/** Build ISO dates D+0..D+n-1 starting 2026-01-01 (calendar, gaps irrelevant). */
function dates(n: number): string[] {
  const out: string[] = [];
  const base = new Date(Date.UTC(2026, 0, 1));
  for (let i = 0; i < n; i++) {
    const d = new Date(base.getTime() + i * 86400000);
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

const EPS = 1e-12;

Deno.test("empty NAV series yields an empty series", () => {
  const out = unwrap(computeAccountDrawdownSeries({
    navByDate: [],
    netFlowUsdByDate: new SafeMap(),
    benchmarkLevelByDate: new SafeMap(),
  }));
  assertEquals(out.length, 0);
});

Deno.test("day 1: return null, wealth/peak 1, drawdown 0, vols null", () => {
  const d = dates(1);
  const out = unwrap(computeAccountDrawdownSeries({
    navByDate: [{ date: d[0]!, nav_usd: 1000 }],
    netFlowUsdByDate: new SafeMap(),
    benchmarkLevelByDate: new SafeMap(),
  }));
  assertEquals(out.length, 1);
  assertEquals(out[0]!.daily_return, null);
  assertEquals(out[0]!.wealth_index, 1);
  assertEquals(out[0]!.peak_wealth, 1);
  assertEquals(out[0]!.drawdown, 0);
  assertEquals(out[0]!.rolling_vol_21d, null);
  assertEquals(out[0]!.rolling_vol_63d, null);
});

Deno.test("INVARIANT: flat returns WITH deposits => drawdown 0 throughout", () => {
  // Each day NAV rises by exactly the deposit, so the flow-stripped return is 0
  // every day: r_t = (nav_t - nav_{t-1} - net_t)/nav_{t-1} = 0. No phantom dd.
  const d = dates(5);
  const nav: NavObservation[] = [];
  const flows = new SafeMap<string, number>();
  let v = 1000;
  nav.push({ date: d[0]!, nav_usd: v });
  for (let i = 1; i < 5; i++) {
    const deposit = 100 * i; // varying, still fully flow-stripped
    v += deposit;
    nav.push({ date: d[i]!, nav_usd: v });
    flows.set(d[i]!, deposit);
  }
  const out = unwrap(computeAccountDrawdownSeries({
    navByDate: nav,
    netFlowUsdByDate: flows,
    benchmarkLevelByDate: new SafeMap(),
  }));
  for (let i = 0; i < out.length; i++) {
    assertAlmostEquals(out[i]!.drawdown, 0, EPS, `drawdown at ${d[i]} not 0`);
    if (i > 0) assertAlmostEquals(out[i]!.daily_return!, 0, EPS);
    assertAlmostEquals(out[i]!.wealth_index!, 1, EPS);
  }
});

Deno.test("INVARIANT: dd <= 0 always, = 0 at new highs", () => {
  // Up, up (new high), down, down, recover to a new high.
  const d = dates(6);
  const navVals = [1000, 1100, 1210, 1100, 990, 1300];
  const nav: NavObservation[] = navVals.map((nav_usd, i) => ({ date: d[i]!, nav_usd }));
  const out = unwrap(computeAccountDrawdownSeries({
    navByDate: nav,
    netFlowUsdByDate: new SafeMap(),
    benchmarkLevelByDate: new SafeMap(),
  }));
  for (const p of out) assert(p.drawdown <= EPS, `dd > 0 at ${p.date}: ${p.drawdown}`);
  const m = byDate(out);
  // Day 1 is a new high (and the seed): dd = 0.
  assertAlmostEquals(m.get(d[0]!)!.drawdown, 0, EPS);
  // d[2] (1210) is a new high after rising: dd = 0.
  assertAlmostEquals(m.get(d[2]!)!.drawdown, 0, EPS);
  // d[3], d[4] are below the running peak: dd < 0.
  assert(m.get(d[3]!)!.drawdown < -EPS);
  assert(m.get(d[4]!)!.drawdown < -EPS);
  // d[5] (1300) exceeds the prior peak (1210): new high, dd = 0.
  assertAlmostEquals(m.get(d[5]!)!.drawdown, 0, EPS);
});

Deno.test("INVARIANT: a deposit during a downturn does NOT mask the drawdown", () => {
  // Baseline: -10%/day decline (no deposit). Then the SAME underlying daily
  // returns, but with a deposit injected mid-series. The with-deposit NAV is
  // built by applying the deposit at the injection point and then evolving NAV
  // by the SAME daily returns afterward (the financially correct construction:
  // the deposited capital declines with the market too). Because the deposit is
  // recorded as a flow, the flow-stripped returns — and thus the drawdown
  // series — must be IDENTICAL to the baseline. A naive raw-NAV drawdown would
  // instead be "healed" by the deposit.
  const d = dates(5);
  const dailyRets = [-0.1, -0.1, -0.1, -0.1]; // 4 returns over 5 days
  const start = 1000;

  const baseNav: number[] = [start];
  for (let i = 0; i < dailyRets.length; i++) {
    baseNav.push(baseNav[baseNav.length - 1]! * (1 + dailyRets[i]!));
  }
  const baseOut = unwrap(computeAccountDrawdownSeries({
    navByDate: baseNav.map((nav_usd, i) => ({ date: d[i]!, nav_usd })),
    netFlowUsdByDate: new SafeMap(),
    benchmarkLevelByDate: new SafeMap(),
  }));

  // Inject a 500 deposit on day 3 (index 2). The deposit lands AFTER that day's
  // market return is applied, then evolves with subsequent returns.
  const deposit = 500;
  const injectIndex = 2;
  const withDepNav: number[] = [start];
  for (let i = 0; i < dailyRets.length; i++) {
    let next = withDepNav[withDepNav.length - 1]! * (1 + dailyRets[i]!);
    if (i + 1 === injectIndex) next += deposit;
    withDepNav.push(next);
  }
  const flows = new SafeMap<string, number>([[d[injectIndex]!, deposit]]);
  const depOut = unwrap(computeAccountDrawdownSeries({
    navByDate: withDepNav.map((nav_usd, i) => ({ date: d[i]!, nav_usd })),
    netFlowUsdByDate: flows,
    benchmarkLevelByDate: new SafeMap(),
  }));

  assertEquals(depOut.length, baseOut.length);
  for (let i = 0; i < depOut.length; i++) {
    assertAlmostEquals(
      depOut[i]!.drawdown,
      baseOut[i]!.drawdown,
      1e-9,
      `drawdown diverged at ${d[i]} (deposit masked the drawdown)`,
    );
    if (i > 0) {
      assertAlmostEquals(depOut[i]!.daily_return!, baseOut[i]!.daily_return!, 1e-9);
    }
  }
  // And the drawdown is genuinely deep through the downturn (4 x -10%).
  assert(depOut[4]!.drawdown < -0.3);
  // The raw with-deposit NAV actually RISES on the injection day (810 -> ~1229),
  // so a naive raw-NAV drawdown would have shown 0 there; the flow-stripped one
  // stays negative — proving the deposit did not mask the drawdown.
  assert(withDepNav[injectIndex]! > withDepNav[injectIndex - 1]!);
  assert(depOut[injectIndex]!.drawdown < -0.1);
});

Deno.test("INVARIANT: a deposit on a NON-NAV gap day still strips the drawdown", () => {
  // The clean NAV series is NOT contiguous: a deposit can settle on a calendar
  // day that has no clean NAV row (weekend / holiday) between two clean NAV
  // days. The flow-stripping must attribute it to the (prev, curr] interval, not
  // require an exact date match — otherwise the deposit leaks in as a phantom
  // return on the next NAV day and masks the drawdown.
  //
  // Clean NAV days are d[0], d[1], then a GAP at d[2], then d[3], d[4]. Baseline
  // is a -10%/day decline across the clean days; a deposit settles on the gap
  // day d[2] and is reflected in the d[3] NAV (which is post-return + deposit).
  const d = dates(5);
  const dailyRets = [-0.1, -0.1, -0.1]; // returns across clean days d0->d1->d3->d4
  const start = 1000;

  // Baseline (no deposit): clean days are d[0], d[1], d[3], d[4].
  const cleanDates = [d[0]!, d[1]!, d[3]!, d[4]!];
  const baseNav: number[] = [start];
  for (let i = 0; i < dailyRets.length; i++) {
    baseNav.push(baseNav[baseNav.length - 1]! * (1 + dailyRets[i]!));
  }
  const baseOut = unwrap(computeAccountDrawdownSeries({
    navByDate: baseNav.map((nav_usd, i) => ({ date: cleanDates[i]!, nav_usd })),
    netFlowUsdByDate: new SafeMap(),
    benchmarkLevelByDate: new SafeMap(),
  }));

  // With-deposit: same underlying returns, but a 500 deposit settles on the GAP
  // day d[2] and shows up in the d[3] clean NAV. The flow is keyed to d[2],
  // which is NOT a clean NAV date.
  const deposit = 500;
  const injectCleanIdx = 2; // the d[3] clean day spans the gap that holds d[2]
  const withDepNav: number[] = [start];
  for (let i = 0; i < dailyRets.length; i++) {
    let next = withDepNav[withDepNav.length - 1]! * (1 + dailyRets[i]!);
    if (i + 1 === injectCleanIdx) next += deposit;
    withDepNav.push(next);
  }
  const flows = new SafeMap<string, number>([[d[2]!, deposit]]); // gap-day flow
  const depOut = unwrap(computeAccountDrawdownSeries({
    navByDate: withDepNav.map((nav_usd, i) => ({ date: cleanDates[i]!, nav_usd })),
    netFlowUsdByDate: flows,
    benchmarkLevelByDate: new SafeMap(),
  }));

  assertEquals(depOut.length, baseOut.length);
  for (let i = 0; i < depOut.length; i++) {
    assertAlmostEquals(
      depOut[i]!.drawdown,
      baseOut[i]!.drawdown,
      1e-9,
      `gap-day deposit masked the drawdown at ${cleanDates[i]}`,
    );
    if (i > 0) {
      assertAlmostEquals(depOut[i]!.daily_return!, baseOut[i]!.daily_return!, 1e-9);
    }
  }
  // The drawdown stays genuinely deep through the downturn (3 x -10%).
  assert(depOut[depOut.length - 1]!.drawdown < -0.25);
  // The clean NAV on the spanning day RISES vs the prior clean day (decline +
  // deposit), so a naive raw / exact-date-match drawdown would heal here; the
  // gap-aware flow-stripping keeps it negative.
  assert(withDepNav[injectCleanIdx]! > withDepNav[injectCleanIdx - 1]!);
  assert(depOut[injectCleanIdx]!.drawdown < -0.1);
});

Deno.test("flows BEFORE the first clean NAV day are not attributed", () => {
  // A flow dated on/before the first clean NAV day predates the series and must
  // not bleed into the first computed return (the d[1] interval is (d[0], d[1]]).
  const d = dates(3);
  const nav: NavObservation[] = [
    { date: d[0]!, nav_usd: 1000 },
    { date: d[1]!, nav_usd: 1100 },
    { date: d[2]!, nav_usd: 1210 },
  ];
  const flows = new SafeMap<string, number>([[d[0]!, 999999]]); // on day 0
  const out = unwrap(computeAccountDrawdownSeries({
    navByDate: nav,
    netFlowUsdByDate: flows,
    benchmarkLevelByDate: new SafeMap(),
  }));
  // Pre-series flow ignored => pure +10%/day, monotonic new highs, dd == 0.
  assertAlmostEquals(out[1]!.daily_return!, 0.1, 1e-12);
  assertAlmostEquals(out[2]!.daily_return!, 0.1, 1e-12);
  for (const p of out) assertAlmostEquals(p.drawdown, 0, EPS);
});

Deno.test("benchmark drawdown: a high on a NON-NAV benchmark day deepens the dd", () => {
  // The benchmark running peak must come from the FULL SP500TR series, not be
  // sampled only at the account's NAV dates. Here the market sets its all-time
  // high on a benchmark trading day that is NOT one of the account's clean NAV
  // dates; the benchmark drawdown on the later NAV day must reflect that peak.
  const d = dates(5);
  // Account has clean NAV only on d[0] and d[4].
  const nav: NavObservation[] = [
    { date: d[0]!, nav_usd: 1000 },
    { date: d[4]!, nav_usd: 1000 },
  ];
  // SP500TR levels: 100 on d[0], a HIGH of 130 on d[2] (a non-NAV day), then 90
  // on d[4]. If the peak were sampled only at NAV dates it would be 100 and the
  // dd would be 90/100-1 = -0.10; the true market dd is 90/130-1 ≈ -0.3077.
  const bench = new SafeMap<string, number>([
    [d[0]!, 100],
    [d[2]!, 130],
    [d[4]!, 90],
  ]);
  const out = unwrap(computeAccountDrawdownSeries({
    navByDate: nav,
    netFlowUsdByDate: new SafeMap(),
    benchmarkLevelByDate: bench,
  }));
  assertAlmostEquals(out[0]!.benchmark_drawdown!, 0, EPS); // 100/100 - 1
  assertAlmostEquals(out[1]!.benchmark_drawdown!, 90 / 130 - 1, 1e-12);
  // Sanity: it is the deeper, true-market drawdown, not the NAV-sampled -0.10.
  assert(out[1]!.benchmark_drawdown! < -0.3);
});

Deno.test("benchmark drawdown: a high BEFORE the first NAV day is still the peak", () => {
  // A market high set on benchmark days strictly before the account's first
  // clean NAV day must still anchor the running peak.
  const d = dates(4);
  const nav: NavObservation[] = [
    { date: d[2]!, nav_usd: 1000 },
    { date: d[3]!, nav_usd: 1000 },
  ];
  // Benchmark high of 200 on d[0] (before any NAV day), then 150 on d[2].
  const bench = new SafeMap<string, number>([
    [d[0]!, 200],
    [d[2]!, 150],
  ]);
  const out = unwrap(computeAccountDrawdownSeries({
    navByDate: nav,
    netFlowUsdByDate: new SafeMap(),
    benchmarkLevelByDate: bench,
  }));
  // Peak is 200 (set pre-NAV) => 150/200 - 1 = -0.25 on the first NAV day.
  assertAlmostEquals(out[0]!.benchmark_drawdown!, -0.25, 1e-12);
});

Deno.test("rolling vol: null until >= 2 returns, then matches stddev * sqrt(252)", () => {
  const d = dates(4);
  // Returns: day1 +1%, day2 -2%, day3 +3% (derived from NAV with no flows).
  const r = [0.01, -0.02, 0.03];
  const nav: NavObservation[] = [{ date: d[0]!, nav_usd: 1000 }];
  let v = 1000;
  for (let i = 0; i < r.length; i++) {
    v = v * (1 + r[i]!);
    nav.push({ date: d[i + 1]!, nav_usd: v });
  }
  const out = unwrap(computeAccountDrawdownSeries({
    navByDate: nav,
    netFlowUsdByDate: new SafeMap(),
    benchmarkLevelByDate: new SafeMap(),
  }));
  // Day 0: no returns -> null. Day 1: only 1 return -> null.
  assertEquals(out[0]!.rolling_vol_21d, null);
  assertEquals(out[1]!.rolling_vol_21d, null);
  assertEquals(out[1]!.rolling_vol_63d, null);
  // Day 2: 2 returns. Day 3: 3 returns. Compare to the package primitive.
  const expect2 = calculateAnnualizedVolatility(r.slice(0, 2));
  const expect3 = calculateAnnualizedVolatility(r.slice(0, 3));
  assertAlmostEquals(out[2]!.rolling_vol_21d!, expect2, 1e-12);
  assertAlmostEquals(out[3]!.rolling_vol_21d!, expect3, 1e-12);
  assertAlmostEquals(out[3]!.rolling_vol_63d!, expect3, 1e-12);
});

Deno.test("rolling vol: 21d window trails, 63d window keeps the longer history", () => {
  // 65 days => 64 returns. The 21d vol uses the last 21 returns; the 63d vol
  // uses the last 63. Use a deterministic varying return series.
  const n = 65;
  const d = dates(n);
  const nav: NavObservation[] = [{ date: d[0]!, nav_usd: 1000 }];
  const allReturns: number[] = [];
  let v = 1000;
  for (let i = 1; i < n; i++) {
    const ret = ((i % 7) - 3) / 100; // deterministic in [-0.03, 0.03]
    allReturns.push(ret);
    v = v * (1 + ret);
    nav.push({ date: d[i]!, nav_usd: v });
  }
  const out = unwrap(computeAccountDrawdownSeries({
    navByDate: nav,
    netFlowUsdByDate: new SafeMap(),
    benchmarkLevelByDate: new SafeMap(),
  }));
  const last = out[out.length - 1]!;
  const expect21 = calculateAnnualizedVolatility(allReturns.slice(-21));
  const expect63 = calculateAnnualizedVolatility(allReturns.slice(-63));
  assertAlmostEquals(last.rolling_vol_21d!, expect21, 1e-12);
  assertAlmostEquals(last.rolling_vol_63d!, expect63, 1e-12);
  // The two windows differ on this varying series (sanity that windowing works).
  assert(Math.abs(last.rolling_vol_21d! - last.rolling_vol_63d!) > 1e-9);
});

Deno.test("benchmark drawdown: declining levels => negative; forward-filled on/before", () => {
  const d = dates(4);
  const nav: NavObservation[] = d.map((date) => ({ date, nav_usd: 1000 }));
  // SP500TR levels exist only on d[0] and d[2]; d[1]/d[3] forward-fill from the
  // most recent on-or-before level.
  const bench = new SafeMap<string, number>([
    [d[0]!, 100],
    [d[2]!, 80],
  ]);
  const out = unwrap(computeAccountDrawdownSeries({
    navByDate: nav,
    netFlowUsdByDate: new SafeMap(),
    benchmarkLevelByDate: bench,
  }));
  // d[0]: level 100 is the peak => 0.
  assertAlmostEquals(out[0]!.benchmark_drawdown!, 0, EPS);
  // d[1]: forward-fill 100, still peak => 0.
  assertAlmostEquals(out[1]!.benchmark_drawdown!, 0, EPS);
  // d[2]: level 80, peak 100 => 80/100 - 1 = -0.2.
  assertAlmostEquals(out[2]!.benchmark_drawdown!, -0.2, EPS);
  // d[3]: forward-fill 80 => still -0.2.
  assertAlmostEquals(out[3]!.benchmark_drawdown!, -0.2, EPS);
});

Deno.test("benchmark drawdown: null when no level exists on or before the date", () => {
  const d = dates(3);
  const nav: NavObservation[] = d.map((date) => ({ date, nav_usd: 1000 }));
  // Benchmark only starts on d[2]; d[0], d[1] have no level on-or-before.
  const bench = new SafeMap<string, number>([[d[2]!, 50]]);
  const out = unwrap(computeAccountDrawdownSeries({
    navByDate: nav,
    netFlowUsdByDate: new SafeMap(),
    benchmarkLevelByDate: bench,
  }));
  assertEquals(out[0]!.benchmark_drawdown, null);
  assertEquals(out[1]!.benchmark_drawdown, null);
  assertAlmostEquals(out[2]!.benchmark_drawdown!, 0, EPS);
});

Deno.test("withdrawal during an upswing is flow-stripped (no phantom gain)", () => {
  // NAV falls by exactly a withdrawal each day => flow-stripped return 0 =>
  // wealth flat => drawdown 0. The outflow is signed negative by the caller, so
  // here we model the net flow map directly (negative for a withdrawal).
  const d = dates(4);
  const nav: NavObservation[] = [];
  const flows = new SafeMap<string, number>();
  let v = 1000;
  nav.push({ date: d[0]!, nav_usd: v });
  for (let i = 1; i < 4; i++) {
    const withdrawal = 50;
    v -= withdrawal;
    nav.push({ date: d[i]!, nav_usd: v });
    flows.set(d[i]!, -withdrawal); // outflow is negative net flow
  }
  const out = unwrap(computeAccountDrawdownSeries({
    navByDate: nav,
    netFlowUsdByDate: flows,
    benchmarkLevelByDate: new SafeMap(),
  }));
  for (const p of out) {
    assertAlmostEquals(p.drawdown, 0, EPS);
    assertAlmostEquals(p.wealth_index!, 1, EPS);
  }
});

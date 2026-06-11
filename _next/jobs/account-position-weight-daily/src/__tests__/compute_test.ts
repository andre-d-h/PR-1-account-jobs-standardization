import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import { SafeMap } from "@castello/safe-core";
import type { Failure, Result } from "@castello/safe-core";
import type { PortfolioValueInputs } from "../../../../services/backend/snaptrade/portfolio-daily.ts";
import { computePositionWeightDaily, type PositionWeightPoint } from "../compute.ts";
// REUSE-MANDATE drift guard: import the REAL value engine by DIRECT file path
// (not the @castello/snaptrade barrel, whose transitive re-exports carry
// pre-existing type errors from unrelated modules). compute.ts deliberately
// re-implements the same forward-fill + per-leg price + FX walk that
// computeDailyPortfolioValue performs (it keeps the per-name vector instead of
// summing into invested_usd). This test pins the two cloned walks together: on
// a shared fixture, the sum of position_value_usd for a clean day MUST equal the
// value engine's invested_usd for that day, so any future pricing/FX-semantics
// fix to one walk that is not mirrored in the other is caught.
import { computeDailyPortfolioValue } from "../../../../services/backend/snaptrade/portfolio-value-daily.ts";

// Clean-day apvd denominator map (date -> invested_usd). computePositionWeightDaily
// takes a SafeMap; this wraps test entries into one.
function denomMap(entries: Iterable<[string, number]> = []): SafeMap<string, number> {
  return new SafeMap<string, number>(entries);
}

// --- Test fixture builder --------------------------------------------------
// computePositionWeightDaily reads only a subset of PortfolioValueInputs; the
// rest are filled with empty defaults to satisfy the type. Every map default is
// a fresh instance so cases don't alias shared state.

interface FixtureOverrides {
  allStart?: string;
  today?: string;
  holdingsByDate?: Map<string, Map<string, number>>;
  tickerIdToSymbol?: Map<string, string>;
  tickerIdToCurrency?: Map<string, string>;
  unsupportedHoldingsByDate?: Map<string, Map<string, number>>;
  unsupportedTickerInfo?: Map<string, { symbol: string; name: string | null; currency: string }>;
  unsupportedPriceByDateId?: Map<string, Map<string, { close: number; currency: string | null }>>;
  priceByDateSymbol?: Map<string, Map<string, number>>;
  fxByDate?: Map<string, ReadonlyMap<string, number>>;
}

function makeInputs(o: FixtureOverrides): PortfolioValueInputs {
  return {
    accountCurrency: "USD",
    inceptionDate: o.allStart ?? "2026-01-01",
    allStart: o.allStart ?? "2026-01-01",
    today: o.today ?? "2026-01-05",
    wallClockEtYear: 2026,
    balanceByDate: new Map(),
    holdingsByDate: o.holdingsByDate ?? new Map(),
    tickerIdToSymbol: o.tickerIdToSymbol ?? new Map(),
    tickerIdToCurrency: o.tickerIdToCurrency ?? new Map(),
    unsupportedHoldingsByDate: o.unsupportedHoldingsByDate ?? new Map(),
    unsupportedTickerInfo: o.unsupportedTickerInfo ?? new Map(),
    unsupportedPriceByDateId: o.unsupportedPriceByDateId ?? new Map(),
    priceByDateSymbol: o.priceByDateSymbol ?? new Map(),
    fxByDate: o.fxByDate ?? new Map(),
    flowsByDate: new Map(),
    txnAmountByDate: new Map(),
    inferMissingFlows: false,
  };
}

function unwrap(r: Result<PositionWeightPoint[], Failure>): PositionWeightPoint[] {
  assert(r.ok, `expected ok, got ${r.ok === false ? r.error.message : ""}`);
  return r.ok ? r.data : [];
}

function key(p: PositionWeightPoint): string {
  return `${p.date}|${p.ticker_id ?? "U:" + p.symbol}`;
}

function byKey(rows: PositionWeightPoint[]): Map<string, PositionWeightPoint> {
  const m = new Map<string, PositionWeightPoint>();
  for (const r of rows) m.set(key(r), r);
  return m;
}

const OPTS = { windowDays: 365 };

// --- 1. Basic weights: per-name weight = value / denom; sum ~ 1 ------------

Deno.test("weights: per-name weight = position_value / denom, fully-priced day sums to ~1", () => {
  // Two names, prices flat across days, no apvd denom -> denominator = summed
  // priced legs, so weights must sum to exactly 1 each day.
  const rows = unwrap(computePositionWeightDaily(
    makeInputs({
      allStart: "2026-01-01",
      today: "2026-01-02",
      holdingsByDate: new Map([
        ["2026-01-01", new Map([["t1", 100], ["t2", 50]])],
      ]),
      tickerIdToSymbol: new Map([["t1", "AAPL"], ["t2", "MSFT"]]),
      tickerIdToCurrency: new Map([["t1", "USD"], ["t2", "USD"]]),
      priceByDateSymbol: new Map([
        ["2026-01-01", new Map([["AAPL", 80], ["MSFT", 40]])],
      ]),
    }),
    denomMap(), // no apvd denom -> fallback to summed priced legs
    OPTS,
  ));

  // 2 names x 2 days = 4 rows.
  assertEquals(rows.length, 4);
  const m = byKey(rows);

  // Day 1: AAPL = 100*80 = 8000; MSFT = 50*40 = 2000; total = 10000.
  const aapl = m.get("2026-01-01|t1")!;
  const msft = m.get("2026-01-01|t2")!;
  assertEquals(aapl.position_value_usd, 8000);
  assertEquals(msft.position_value_usd, 2000);
  assertAlmostEquals(aapl.weight, 0.8, 1e-9);
  assertAlmostEquals(msft.weight, 0.2, 1e-9);
  // Fully-priced day with fallback denom -> weights sum to 1.
  assertAlmostEquals(aapl.weight + msft.weight, 1.0, 1e-9);

  // Day 2 forward-fills both at the same flat prices.
  assertAlmostEquals(m.get("2026-01-02|t1")!.weight, 0.8, 1e-9);
  assertAlmostEquals(m.get("2026-01-02|t2")!.weight, 0.2, 1e-9);
});

// --- 2. apvd denominator vs fallback --------------------------------------

Deno.test("denominator: clean apvd invested_usd is used when present; fallback otherwise", () => {
  // Single name worth 8000 USD/day. Day 1 has an apvd denom of 16000 (so the
  // name is half the canonical invested total); day 2 has no apvd row, so the
  // denominator falls back to the summed priced legs (8000) -> weight 1.0.
  const rows = unwrap(computePositionWeightDaily(
    makeInputs({
      allStart: "2026-01-01",
      today: "2026-01-02",
      holdingsByDate: new Map([["2026-01-01", new Map([["t1", 100]])]]),
      tickerIdToSymbol: new Map([["t1", "AAPL"]]),
      tickerIdToCurrency: new Map([["t1", "USD"]]),
      priceByDateSymbol: new Map([["2026-01-01", new Map([["AAPL", 80]])]]),
    }),
    denomMap([["2026-01-01", 16000]]), // apvd denom for day 1 only
    OPTS,
  ));

  const m = byKey(rows);
  // Day 1: 8000 / 16000 (apvd) = 0.5.
  assertAlmostEquals(m.get("2026-01-01|t1")!.weight, 0.5, 1e-9);
  // Day 2: no apvd row -> fallback denom = summed priced (8000) -> 1.0.
  assertAlmostEquals(m.get("2026-01-02|t1")!.weight, 1.0, 1e-9);
});

// --- 3. trailing-median target (odd and even series) ----------------------

Deno.test("target_weight: trailing median of the name's weight series (odd length)", () => {
  // Single name, denom fixed per day by apvd so the weight series is exactly
  // [0.2, 0.5, 0.8] (3 obs -> median = 0.5).
  const rows = unwrap(computePositionWeightDaily(
    makeInputs({
      allStart: "2026-01-01",
      today: "2026-01-03",
      holdingsByDate: new Map([["2026-01-01", new Map([["t1", 1]])]]),
      tickerIdToSymbol: new Map([["t1", "AAPL"]]),
      tickerIdToCurrency: new Map([["t1", "USD"]]),
      priceByDateSymbol: new Map([
        ["2026-01-01", new Map([["AAPL", 100]])],
        ["2026-01-02", new Map([["AAPL", 100]])],
        ["2026-01-03", new Map([["AAPL", 100]])],
      ]),
    }),
    // value = 100 each day; denom: 500 -> 0.2, 200 -> 0.5, 125 -> 0.8.
    denomMap([
      ["2026-01-01", 500],
      ["2026-01-02", 200],
      ["2026-01-03", 125],
    ]),
    OPTS,
  ));

  const m = byKey(rows);
  // All three rows of the name carry the SAME trailing median = 0.5.
  for (const d of ["2026-01-01", "2026-01-02", "2026-01-03"]) {
    assertAlmostEquals(m.get(`${d}|t1`)!.target_weight!, 0.5, 1e-9);
  }
});

Deno.test("target_weight: trailing median of an even-length series averages the middle two", () => {
  // Weight series [0.2, 0.4, 0.6, 0.8] -> median = (0.4 + 0.6) / 2 = 0.5.
  const rows = unwrap(computePositionWeightDaily(
    makeInputs({
      allStart: "2026-01-01",
      today: "2026-01-04",
      holdingsByDate: new Map([["2026-01-01", new Map([["t1", 1]])]]),
      tickerIdToSymbol: new Map([["t1", "AAPL"]]),
      tickerIdToCurrency: new Map([["t1", "USD"]]),
      priceByDateSymbol: new Map([
        ["2026-01-01", new Map([["AAPL", 100]])],
        ["2026-01-02", new Map([["AAPL", 100]])],
        ["2026-01-03", new Map([["AAPL", 100]])],
        ["2026-01-04", new Map([["AAPL", 100]])],
      ]),
    }),
    // denom: 500->0.2, 250->0.4, 166.6667->0.6, 125->0.8.
    denomMap([
      ["2026-01-01", 500],
      ["2026-01-02", 250],
      ["2026-01-03", 100 / 0.6],
      ["2026-01-04", 125],
    ]),
    OPTS,
  ));

  const m = byKey(rows);
  assertAlmostEquals(m.get("2026-01-01|t1")!.target_weight!, 0.5, 1e-9);
});

// --- 4. window bound + seed-from-history ----------------------------------

Deno.test("window bound: rows before today-(windowDays-1) are NOT emitted, but pre-window snapshot still forward-fills in", () => {
  // Snapshot ONLY on 2025-01-01 (well before the window). today = 2026-06-06,
  // windowDays = 365 -> windowStart = 2025-06-07. The name must forward-fill
  // into the window (seeded from history), and NO row may predate 2025-06-07.
  const rows = unwrap(computePositionWeightDaily(
    makeInputs({
      allStart: "2025-01-01",
      today: "2026-06-06",
      holdingsByDate: new Map([["2025-01-01", new Map([["t1", 10]])]]),
      tickerIdToSymbol: new Map([["t1", "AAPL"]]),
      tickerIdToCurrency: new Map([["t1", "USD"]]),
      // Price published BEFORE the window only -> must be carried in via the seed.
      priceByDateSymbol: new Map([["2025-01-01", new Map([["AAPL", 50]])]]),
    }),
    denomMap(),
    OPTS,
  ));

  assert(rows.length > 0, "expected forward-filled in-window rows");
  // No row before the window start.
  for (const r of rows) {
    assert(r.date >= "2025-06-07", `unexpected pre-window row at ${r.date}`);
    assert(r.date <= "2026-06-06", `unexpected post-today row at ${r.date}`);
    // Value carried forward from the pre-window seed: 10 * 50 = 500.
    assertEquals(r.position_value_usd, 500);
    assertAlmostEquals(r.weight, 1.0, 1e-9);
  }
  // First emitted row is exactly the window start.
  assertEquals(rows[0]!.date, "2025-06-07");
});

// --- 5. non-positive denominator day produces no rows ---------------------

Deno.test("non-positive denominator: a day whose apvd denom is 0 emits no rows", () => {
  const rows = unwrap(computePositionWeightDaily(
    makeInputs({
      allStart: "2026-01-01",
      today: "2026-01-02",
      holdingsByDate: new Map([["2026-01-01", new Map([["t1", 10]])]]),
      tickerIdToSymbol: new Map([["t1", "AAPL"]]),
      tickerIdToCurrency: new Map([["t1", "USD"]]),
      priceByDateSymbol: new Map([["2026-01-01", new Map([["AAPL", 50]])]]),
    }),
    denomMap([["2026-01-01", 0]]), // explicit non-positive denom on day 1
    OPTS,
  ));

  // Day 1 (denom 0) -> skipped; day 2 (no apvd row -> fallback summed) -> kept.
  const m = byKey(rows);
  assert(!m.has("2026-01-01|t1"), "day with denom 0 must not emit");
  assert(m.has("2026-01-02|t1"), "day with fallback denom must emit");
});

// --- 6. unsupported name -> ticker_id null + its symbol -------------------

Deno.test("unsupported name: emits ticker_id null with its symbol", () => {
  const rows = unwrap(computePositionWeightDaily(
    makeInputs({
      allStart: "2026-01-01",
      today: "2026-01-01",
      unsupportedHoldingsByDate: new Map([["2026-01-01", new Map([["u1", 10]])]]),
      unsupportedTickerInfo: new Map([
        ["u1", { symbol: "BTC", name: "Bitcoin", currency: "USD" }],
      ]),
      unsupportedPriceByDateId: new Map([
        ["2026-01-01", new Map([["u1", { close: 50, currency: "USD" }]])],
      ]),
    }),
    denomMap(),
    OPTS,
  ));

  assertEquals(rows.length, 1);
  const r = rows[0]!;
  assertEquals(r.ticker_id, null);
  assertEquals(r.symbol, "BTC");
  assertEquals(r.position_value_usd, 500);
  assertAlmostEquals(r.weight, 1.0, 1e-9);
});

// --- 7. FX conversion to USD for a non-USD leg ----------------------------

Deno.test("FX: a CAD-priced supported leg is converted to USD via fx_rates_daily", () => {
  // 1 USD = 1.25 CAD. Holding: 100 shares @ 50 CAD = 5000 CAD = 4000 USD.
  const rows = unwrap(computePositionWeightDaily(
    makeInputs({
      allStart: "2026-01-01",
      today: "2026-01-01",
      holdingsByDate: new Map([["2026-01-01", new Map([["t1", 100]])]]),
      tickerIdToSymbol: new Map([["t1", "SHOP"]]),
      tickerIdToCurrency: new Map([["t1", "CAD"]]),
      priceByDateSymbol: new Map([["2026-01-01", new Map([["SHOP", 50]])]]),
      fxByDate: new Map([["2026-01-01", new Map([["CAD", 1.25]])]]),
    }),
    denomMap(),
    OPTS,
  ));

  assertEquals(rows.length, 1);
  // 5000 CAD / 1.25 = 4000 USD.
  assertEquals(rows[0]!.position_value_usd, 4000);
  assertAlmostEquals(rows[0]!.weight, 1.0, 1e-9);
});

// --- 8. REUSE-MANDATE drift guard: per-name USD sum reconciles with invested_usd

Deno.test("reuse-mandate: sum(position_value_usd) on a clean day equals computeDailyPortfolioValue's invested_usd", () => {
  // One shared fixture exercising ALL THREE pricing paths the two cloned walks
  // share: a supported USD leg, a supported non-USD (CAD->USD via FX) leg, and
  // an unsupported leg priced from its own feed. Both engines forward-fill the
  // same holdings/prices/FX over the same dates; the per-name weight compute
  // keeps the vector, the value engine sums into invested_usd. Their totals must
  // match leg-for-leg, or the panel silently diverges from the canonical
  // invested_usd the value engine produces.
  const shared = makeInputs({
    allStart: "2026-01-01",
    today: "2026-01-03",
    // Supported holdings: t1 = USD name, t2 = CAD name. Snapshot on day 1, then
    // forward-filled across days 2-3 (no fresh snapshot) so the walk's
    // carry-forward is also under test.
    holdingsByDate: new Map([
      ["2026-01-01", new Map([["t1", 10], ["t2", 20]])],
    ]),
    tickerIdToSymbol: new Map([["t1", "AAPL"], ["t2", "SHOP"]]),
    tickerIdToCurrency: new Map([["t1", "USD"], ["t2", "CAD"]]),
    // Unsupported leg u1, priced from its own (USD) feed.
    unsupportedHoldingsByDate: new Map([
      ["2026-01-01", new Map([["u1", 5]])],
    ]),
    unsupportedTickerInfo: new Map([
      ["u1", { symbol: "BTC", name: "Bitcoin", currency: "USD" }],
    ]),
    unsupportedPriceByDateId: new Map([
      ["2026-01-01", new Map([["u1", { close: 100, currency: "USD" }]])],
    ]),
    priceByDateSymbol: new Map([
      ["2026-01-01", new Map([["AAPL", 50], ["SHOP", 40]])],
    ]),
    // 1 USD = 1.25 CAD across the window (forward-filled by the FX cursor).
    fxByDate: new Map([["2026-01-01", new Map([["CAD", 1.25]])]]),
  });

  // Value engine: invested_usd per day. (cash is 0 here, so invested == nav.)
  const valueResult = computeDailyPortfolioValue(shared);
  assert(valueResult.ok, "value engine should succeed");
  const investedByDate = new Map<string, number>();
  if (valueResult.ok) {
    for (const p of valueResult.data) investedByDate.set(p.date, p.invested_usd);
  }

  // Weight compute: per-name position_value_usd. The denom is irrelevant to this
  // reconciliation (it only scales the weight, not position_value_usd), so pass
  // an empty denom map (fallback to summed priced legs).
  const weightRows = unwrap(computePositionWeightDaily(shared, denomMap(), OPTS));
  const sumByDate = new Map<string, number>();
  for (const r of weightRows) {
    sumByDate.set(r.date, (sumByDate.get(r.date) ?? 0) + r.position_value_usd);
  }

  // Expected leg values: t1 = 10*50 = 500 USD; t2 = 20*40 = 800 CAD / 1.25 =
  // 640 USD; u1 = 5*100 = 500 USD. Total = 1640 USD on every (forward-filled)
  // day in the window.
  for (const d of ["2026-01-01", "2026-01-02", "2026-01-03"]) {
    const invested = investedByDate.get(d);
    const summed = sumByDate.get(d);
    assert(invested !== undefined, `value engine missing day ${d}`);
    assert(summed !== undefined, `weight compute missing day ${d}`);
    assertAlmostEquals(summed!, 1640, 1e-9, `unexpected per-name sum on ${d}`);
    // The core invariant: the two cloned walks agree on the priced total.
    assertAlmostEquals(
      summed!,
      invested!,
      1e-6,
      `position_value_usd sum diverged from invested_usd on ${d}`,
    );
  }
});

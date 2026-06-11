// Pure unit tests for the external-flow assembly (the type->sign / FX path that
// main.ts wires up). No DB / network: a fake FxCursor stands in for makeFxCursor.
//
// These lock the data's SIGNED-AMOUNT convention: brokerage_external_cash_flows.
// amount is stored ALREADY SIGNED by the provider (deposits +, withdrawals -), so
// the assembly must sum the native-signed USD amount directly and use the flow
// TYPE only as a whitelist gate. A regression that re-derives a sign from the type
// would invert every withdrawal/transfer_out/spend; the compute-level tests feed
// pre-signed flows and so cannot catch that — these do.

import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import {
  assembleNetFlowUsdByDate,
  type ExternalFlowRow,
  type FlowFxCursor,
  RECOGNIZED_FLOW_TYPES,
} from "../flows.ts";

/**
 * A fake FxCursor: USD passes through (rate 1); a single non-USD currency uses a
 * fixed USD-pivot rate (pair = USD/<ccy>, so usd = amount / rate). advance() is a
 * no-op (rates are static); any unknown currency returns null (unconvertible).
 */
function fakeCursor(
  rates: Record<string, number> = {},
): FlowFxCursor {
  return {
    advance: (_date: string) => {},
    convert: (amount: number, fromCcy: string, toCcy: string): number | null => {
      if (fromCcy === toCcy) return amount;
      // Mirror makeFxCursor's USD-pivot: convert(amount, C, "USD") = amount / rate
      // where rate is the USD/C quote (units of C per USD).
      if (toCcy === "USD") {
        const rate = rates[fromCcy];
        if (rate === undefined) return null;
        return amount / rate;
      }
      return null;
    },
  };
}

Deno.test("BLOCKER GUARD: a negative withdrawal stays a NEGATIVE net flow", () => {
  // amount is stored already-signed: a withdrawal is amount = -500. The assembly
  // must NOT re-sign by type (which would yield +500); it must keep -500.
  const rows: ExternalFlowRow[] = [
    { date: "2026-01-02", type: "withdrawal", amount: -500, currency_code: "USD" },
  ];
  const { netFlowUsdByDate, numFlowsSkipped } = assembleNetFlowUsdByDate(rows, fakeCursor());
  const net = netFlowUsdByDate.get("2026-01-02");
  assert(net.some, "expected a net flow on the withdrawal date");
  assertAlmostEquals(net.value, -500, 1e-12, "withdrawal must stay negative (no type re-sign)");
  assertEquals(numFlowsSkipped, 0);
});

Deno.test("a positive contribution stays a POSITIVE net flow", () => {
  const rows: ExternalFlowRow[] = [
    { date: "2026-01-02", type: "contribution", amount: 1000, currency_code: "USD" },
  ];
  const { netFlowUsdByDate, numFlowsSkipped } = assembleNetFlowUsdByDate(rows, fakeCursor());
  const net = netFlowUsdByDate.get("2026-01-02");
  assert(net.some);
  assertAlmostEquals(net.value, 1000, 1e-12);
  assertEquals(numFlowsSkipped, 0);
});

Deno.test("each recognized type keeps the stored sign (no type-derived sign)", () => {
  // Drive every recognized type with BOTH sign conventions and assert the stored
  // sign is preserved verbatim. This is the direct anti-regression for the
  // sign-inversion blocker across all six types.
  for (const type of RECOGNIZED_FLOW_TYPES) {
    for (const amount of [+250, -250]) {
      const rows: ExternalFlowRow[] = [
        { date: "2026-03-01", type, amount, currency_code: "USD" },
      ];
      const { netFlowUsdByDate } = assembleNetFlowUsdByDate(rows, fakeCursor());
      const net = netFlowUsdByDate.get("2026-03-01");
      assert(net.some, `expected net flow for type ${type}`);
      assertAlmostEquals(
        net.value,
        amount,
        1e-12,
        `type ${type} amount ${amount} must keep its native sign`,
      );
    }
  }
});

Deno.test("an unrecognized type is SKIPPED and counted, not summed", () => {
  const rows: ExternalFlowRow[] = [
    { date: "2026-01-02", type: "dividend", amount: 99, currency_code: "USD" },
    { date: "2026-01-02", type: "external_asset_transfer_in", amount: 5, currency_code: "USD" },
  ];
  const { netFlowUsdByDate, numFlowsSkipped } = assembleNetFlowUsdByDate(rows, fakeCursor());
  assertEquals(netFlowUsdByDate.size, 0, "no recognized flow should be recorded");
  assertEquals(numFlowsSkipped, 2);
});

Deno.test("same-day flows of mixed sign net together", () => {
  // A contribution and a withdrawal on the same date net to their signed sum.
  const rows: ExternalFlowRow[] = [
    { date: "2026-02-10", type: "contribution", amount: 1000, currency_code: "USD" },
    { date: "2026-02-10", type: "withdrawal", amount: -300, currency_code: "USD" },
  ];
  const { netFlowUsdByDate, numFlowsSkipped } = assembleNetFlowUsdByDate(rows, fakeCursor());
  const net = netFlowUsdByDate.get("2026-02-10");
  assert(net.some);
  assertAlmostEquals(net.value, 700, 1e-12);
  assertEquals(numFlowsSkipped, 0);
});

Deno.test("non-USD amount is FX-converted via the USD pivot, sign preserved", () => {
  // EUR rate 0.5 means 0.5 EUR per USD => 100 EUR / 0.5 = 200 USD (sign rides
  // through). A negative EUR withdrawal converts to a negative USD net flow.
  const rows: ExternalFlowRow[] = [
    { date: "2026-04-01", type: "contribution", amount: 100, currency_code: "EUR" },
    { date: "2026-04-02", type: "withdrawal", amount: -50, currency_code: "EUR" },
  ];
  const { netFlowUsdByDate, numFlowsSkipped } = assembleNetFlowUsdByDate(
    rows,
    fakeCursor({ EUR: 0.5 }),
  );
  const apr1 = netFlowUsdByDate.get("2026-04-01");
  const apr2 = netFlowUsdByDate.get("2026-04-02");
  assert(apr1.some && apr2.some, "expected both converted flows");
  assertAlmostEquals(apr1.value, 200, 1e-12);
  assertAlmostEquals(apr2.value, -100, 1e-12);
  assertEquals(numFlowsSkipped, 0);
});

Deno.test("an unconvertible currency is SKIPPED and counted", () => {
  // No rate for ZZZ anywhere in the window => the flow cannot be stripped safely.
  const rows: ExternalFlowRow[] = [
    { date: "2026-05-01", type: "contribution", amount: 100, currency_code: "ZZZ" },
  ];
  const { netFlowUsdByDate, numFlowsSkipped } = assembleNetFlowUsdByDate(rows, fakeCursor());
  assertEquals(netFlowUsdByDate.size, 0);
  assertEquals(numFlowsSkipped, 1);
});

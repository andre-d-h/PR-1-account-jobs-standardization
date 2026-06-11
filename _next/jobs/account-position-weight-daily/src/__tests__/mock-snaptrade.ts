// Mock @castello/snaptrade for the account-position-weight-daily compute test.
// Replace via --import-map=src/__tests__/test-import-map.json when running tests.
//
// The real @castello/snaptrade mod.ts re-exports the full SnapTrade domain
// (client.ts, accounts.ts, the @castello/api graph, ...), so type-checking it
// drags in pre-existing errors from unrelated modules (screener handler,
// price-target forecast). The pure weight compute only needs the dependency-free
// FX cursor and the PortfolioValueInputs shape, so this mock re-exports the REAL
// makeFxCursor / FxCursor (from the import-free portfolio-shared.ts, keeping the
// FX math under test genuine) and mirrors PortfolioValueInputs as a standalone
// type. Keep this interface in sync with portfolio-daily.ts.

export {
  type FxCursor,
  makeFxCursor,
} from "../../../../services/backend/snaptrade/portfolio-shared.ts";

export interface PortfolioValueInputs {
  accountCurrency: string;
  inceptionDate: string;
  allStart: string;
  today: string;
  wallClockEtYear: number;
  balanceByDate: Map<string, number>;
  holdingsByDate: Map<string, Map<string, number>>;
  tickerIdToSymbol: Map<string, string>;
  tickerIdToCurrency: Map<string, string>;
  unsupportedHoldingsByDate: Map<string, Map<string, number>>;
  unsupportedTickerInfo: Map<string, { symbol: string; name: string | null; currency: string }>;
  unsupportedPriceByDateId: Map<string, Map<string, { close: number; currency: string | null }>>;
  priceByDateSymbol: Map<string, Map<string, number>>;
  fxByDate: Map<string, ReadonlyMap<string, number>>;
  flowsByDate: Map<string, number>;
  txnAmountByDate: Map<string, number>;
  inferMissingFlows: boolean;
}

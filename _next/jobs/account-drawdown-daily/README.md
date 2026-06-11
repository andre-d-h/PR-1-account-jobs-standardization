# account-drawdown-daily (Substrate I1)

Cloud Run Job that computes and upserts the flow-stripped daily drawdown and rolling-volatility series
(`account_drawdown_daily`) for every `(user, account)` pair with a dense daily NAV row.

## What it does

For each pair it reads:
- **Clean daily NAV** from `account_portfolio_value_daily` (`forward_filled = false`, `had_unpriceable_leg = false`, `nav_usd > 0`)
- **External cash flows** from `brokerage_external_cash_flows` (FX-converted to USD)
- **SP500TR benchmark levels** from `total_return_index_daily`

It then computes per-day: flow-stripped daily return, chain-linked wealth index, running peak, drawdown,
benchmark drawdown, and 21d/63d rolling annualized vol. Results are batch-upserted into
`account_drawdown_daily`. Idempotent: re-runs overwrite existing rows.

## Schedule

Daily at **20:00 America/New_York**, after `portfolio-value-daily` (19:00) which writes the NAV series
this job consumes.

## Env vars

- `DATABASE_URL` — Postgres connection string
- `GOOGLE_CLOUD_PROJECT` — GCP project ID for Cloud Monitoring / OTel

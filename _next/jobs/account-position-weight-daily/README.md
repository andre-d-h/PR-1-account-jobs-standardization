# account-position-weight-daily (Substrate I2)

Cloud Run Job that computes and upserts the trailing-365-day per-day per-name weight panel
(`account_position_weight_daily`) for every `(user, account)` pair with stored snapshots.

## What it does

Reuses the SnapTrade daily-value engine's bulk fetch (`fetchPortfolioValueInputs`) and the pure
per-name weight compute (`computePositionWeightDaily`). For each pair it:
- Forward-fills holdings, prices, and FX over the trailing 365 calendar days
- Derives `weight_i,t = position_value_i,t / invested_usd_t` (denominator from `account_portfolio_value_daily`)
- Computes a trailing-median `target_weight` per name over the window
- Upserts one row per `(user, account, date, ticker_id)` into `account_position_weight_daily`

Idempotent: re-runs overwrite existing rows. No label scoring — data substrate only.

## Schedule

Daily at **20:00 America/New_York**, after `portfolio-value-daily` (19:00) which writes the
`invested_usd` denominator this job reads.

## Env vars

- `DATABASE_URL` — Postgres connection string
- `GOOGLE_CLOUD_PROJECT` — GCP project ID for Cloud Monitoring / OTel

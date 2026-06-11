/** Number of (user, account) pairs processed per DB read page. */
export const PAIR_PAGE_SIZE = 500;

/** Max rows per upsert chunk (10 cols x 1000 = 10,000 bind params, well under Postgres' 65,535 cap). */
export const CHUNK = 1000;

export const SERVICE_NAME = "account-drawdown-daily";

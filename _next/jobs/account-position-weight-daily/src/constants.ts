export const SERVICE_NAME = "account-position-weight-daily";

/** Trailing calendar-day window to emit per pair. */
export const WINDOW_DAYS = 365;

/** Number of (user, account) pairs processed per DB read page. */
export const PAIR_PAGE_SIZE = 500;

/** Max rows per upsert chunk (8 cols x 1000 = 8,000 bind params, well under Postgres' 65,535 cap). */
export const CHUNK = 1000;

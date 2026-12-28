export interface Env {
  INDEX: R2Bucket;
  DB: D1Database;
  INDEX_QUEUE: Queue<IndexJob>;
  ORIGIN: string;
  /** Path prefix -> origin that serves the files under it. */
  EXTRA_ORIGINS?: Record<string, string>;
  PATH_PREFIXES: string;
  CRAWL_ROOT: string;
  AUTO_INDEX_DAYS: string;
  SEGMENT_SECONDS: string;
  ADMIN_PATH?: string;
  ADMIN_PASSWORD?: string;
}

export interface IndexJob {
  path: string;
  reason: string;
}

export const origin = (env: Env) => env.ORIGIN.replace(/\/+$/, "");
export const prefixes = (env: Env) =>
  env.PATH_PREFIXES.split(",")
    .map((p) => p.trim())
    .filter(Boolean);

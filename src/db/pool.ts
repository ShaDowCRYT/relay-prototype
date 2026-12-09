import pg from "pg";
import { describeError } from "../lib/errors.js";
import { logger } from "../lib/logger.js";

// One shared pool per process. Connections are reused instead of opened per query.
// 10 is small on purpose: the local Postgres allows 100 connections in total, and
// the API, outbox relay, and delivery workers will each hold their own pool.
const DEFAULT_POOL_SIZE = 10;

// Give up on getting a connection after this long, so a request fails fast (503)
// instead of hanging while the database is down.
const CONNECT_TIMEOUT_MS = 3000;

export function createPool(databaseUrl: string, max = DEFAULT_POOL_SIZE): pg.Pool {
  const pool = new pg.Pool({ connectionString: databaseUrl, max, connectionTimeoutMillis: CONNECT_TIMEOUT_MS });
  // When Postgres stops, it closes idle pooled connections and the pool emits "error".
  // With no listener, Node treats that as fatal and the whole process exits (the
  // Phase 5b "before" check crashed the API exactly this way). Log it instead: the
  // broken connection is dropped and the next query opens a new one.
  pool.on("error", (error) => {
    logger.warn("Database connection lost (idle connection dropped)", describeError(error));
  });
  return pool;
}

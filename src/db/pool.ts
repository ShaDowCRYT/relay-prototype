import pg from "pg";

// One shared pool per process. Connections are reused instead of opened per query.
// 10 is small on purpose: the local Postgres allows 100 connections in total, and
// the API, outbox relay, and delivery workers will each hold their own pool.
const DEFAULT_POOL_SIZE = 10;

export function createPool(databaseUrl: string, max = DEFAULT_POOL_SIZE): pg.Pool {
  return new pg.Pool({ connectionString: databaseUrl, max });
}

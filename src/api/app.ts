import express, { type Express } from "express";
import type { BreakerState } from "../domain/circuit-breaker.js";
import type { DeadLetterStore } from "../domain/dead-letters.js";
import type { ClientStore, NotificationStore } from "../domain/notifications.js";
import type { DeliveryPublisher } from "../workers/delivery-queue.js";
import { deadLettersRouter } from "./dead-letters-routes.js";
import { errorHandler, notFound, rememberMountPath, requestLogger, requireApiKey } from "./middleware.js";
import { notificationsRouter } from "./notifications-routes.js";

export type AppDeps = {
  clients: ClientStore;
  notifications: NotificationStore;
  deadLetters: DeadLetterStore;
  publisher: DeliveryPublisher;
  /** Resolves if the database answers; rejects otherwise. */
  checkDatabase: () => Promise<void>;
  /** Circuit breaker state per provider (read from Redis); rejects if Redis is unreachable. */
  readBreakers: () => Promise<Record<string, BreakerState>>;
  /**
   * The API's database connection pool right now. "waiting" = requests queued for a free
   * connection: the first sign the pool, not Postgres itself, is the bottleneck.
   */
  poolStats: () => { size: number; max: number; idle: number; waiting: number };
};

// Builds the Express app without starting it, so tests can pass in fake stores.
export function createApp(deps: AppDeps): Express {
  const app = express();
  app.disable("x-powered-by");
  app.use(requestLogger());
  app.use(express.json({ limit: "100kb" }));

  // Pool numbers only, with no database or Redis call, so it still answers while every
  // pooled connection is busy (/health itself has to wait for a connection to check the DB).
  app.get("/health/pool", (_req, res) => {
    res.json(deps.poolStats());
  });

  app.get("/health", async (_req, res) => {
    const dbPool = deps.poolStats(); // read before waiting on the database check
    const [database, breakers] = await Promise.allSettled([deps.checkDatabase(), deps.readBreakers()]);
    // Only the database decides up/down: without Redis the API still accepts
    // notifications (they wait safely in the outbox).
    res.status(database.status === "fulfilled" ? 200 : 503).json({
      status: database.status === "fulfilled" ? "ok" : "unavailable",
      database: database.status === "fulfilled" ? "ok" : "down",
      dbPool,
      breakers:
        breakers.status === "fulfilled"
          ? Object.fromEntries(
              Object.entries(breakers.value).map(([provider, b]) => [
                provider,
                {
                  state: b.state,
                  failuresInARow: b.failures,
                  openUntil: b.state === "closed" ? null : new Date(b.openUntil).toISOString(),
                },
              ]),
            )
          : "unavailable",
    });
  });

  app.use(
    "/v1/notifications",
    rememberMountPath(),
    requireApiKey(deps.clients),
    notificationsRouter(deps.notifications),
  );
  app.use(
    "/v1/dead-letters",
    rememberMountPath(),
    requireApiKey(deps.clients),
    deadLettersRouter(deps.deadLetters, deps.publisher),
  );

  app.use(notFound());
  app.use(errorHandler());
  return app;
}

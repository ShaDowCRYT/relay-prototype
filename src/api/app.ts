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
};

// Builds the Express app without starting it, so tests can pass in fake stores.
export function createApp(deps: AppDeps): Express {
  const app = express();
  app.disable("x-powered-by");
  app.use(requestLogger());
  app.use(express.json({ limit: "100kb" }));

  app.get("/health", async (_req, res) => {
    const [database, breakers] = await Promise.allSettled([deps.checkDatabase(), deps.readBreakers()]);
    // Only the database decides up/down: without Redis the API still accepts
    // notifications (they wait safely in the outbox).
    res.status(database.status === "fulfilled" ? 200 : 503).json({
      status: database.status === "fulfilled" ? "ok" : "unavailable",
      database: database.status === "fulfilled" ? "ok" : "down",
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

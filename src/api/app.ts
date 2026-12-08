import express, { type Express } from "express";
import type { ClientStore, NotificationStore } from "../domain/notifications.js";
import { errorHandler, notFound, rememberMountPath, requestLogger, requireApiKey } from "./middleware.js";
import { notificationsRouter } from "./notifications-routes.js";

export type AppDeps = {
  clients: ClientStore;
  notifications: NotificationStore;
  /** Resolves if the database answers; rejects otherwise. */
  checkDatabase: () => Promise<void>;
};

// Builds the Express app without starting it, so tests can pass in fake stores.
export function createApp(deps: AppDeps): Express {
  const app = express();
  app.disable("x-powered-by");
  app.use(requestLogger());
  app.use(express.json({ limit: "100kb" }));

  app.get("/health", async (_req, res) => {
    try {
      await deps.checkDatabase();
      res.json({ status: "ok" });
    } catch {
      res.status(503).json({ status: "unavailable" });
    }
  });

  app.use(
    "/v1/notifications",
    rememberMountPath(),
    requireApiKey(deps.clients),
    notificationsRouter(deps.notifications),
  );

  app.use(notFound());
  app.use(errorHandler());
  return app;
}

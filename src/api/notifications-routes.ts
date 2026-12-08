import { Router } from "express";
import { z } from "zod";
import type { NotificationStore } from "../domain/notifications.js";
import { HttpError } from "./http-error.js";
import { currentClient } from "./middleware.js";

const createBody = z
  .object({
    userId: z.string().trim().min(1).max(128),
    title: z.string().trim().min(1).max(200),
    body: z.string().trim().min(1).max(2000),
    data: z.record(z.string().max(100), z.string().max(1000)).optional(),
  })
  .strict();

// Printable ASCII, no spaces. Clients usually send a UUID.
const idempotencyKey = z.string().regex(/^[\x21-\x7E]{1,255}$/);

const idParam = z.object({ id: z.uuid() });

function validationError(issues: z.core.$ZodIssue[]): HttpError {
  return new HttpError(
    400,
    "validation_failed",
    "Request is not valid",
    issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
  );
}

export function notificationsRouter(store: NotificationStore): Router {
  const router = Router();

  router.post("/", async (req, res) => {
    const client = currentClient(res);

    const key = idempotencyKey.safeParse(req.get("idempotency-key"));
    if (!key.success) {
      throw new HttpError(
        400,
        "idempotency_key_required",
        "Send an Idempotency-Key header (1-255 printable characters, for example a UUID)",
      );
    }
    const body = createBody.safeParse(req.body);
    if (!body.success) {
      throw validationError(body.error.issues);
    }

    const { userId, title, body: text, data } = body.data;
    const result = await store.accept({
      clientId: client.id,
      userId,
      idempotencyKey: key.data,
      payload: data ? { title, body: text, data } : { title, body: text },
    });

    if (result.kind === "mismatch") {
      throw new HttpError(
        422,
        "idempotency_key_reused",
        "This Idempotency-Key was already used for a different request",
      );
    }

    // A replay gets exactly the same response as the first call, plus a header saying so.
    if (result.kind === "replayed") {
      res.setHeader("Idempotent-Replayed", "true");
    }
    res.status(202).json({
      id: result.notification.id,
      status: "accepted",
      createdAt: result.notification.createdAt.toISOString(),
    });
  });

  router.get("/:id", async (req, res) => {
    const client = currentClient(res);
    const params = idParam.safeParse(req.params);
    if (!params.success) {
      throw validationError(params.error.issues);
    }

    // Filtered by client: another client's notification looks exactly like a missing one.
    const notification = await store.findForClient(client.id, params.data.id);
    if (!notification) {
      throw new HttpError(404, "not_found", "Notification not found");
    }
    res.json({
      id: notification.id,
      userId: notification.userId,
      status: notification.status,
      createdAt: notification.createdAt.toISOString(),
      deliveries: notification.deliveries.map((d) => ({
        channel: d.channel,
        status: d.status,
        attempts: d.attempts,
        lastError: d.lastError,
        updatedAt: d.updatedAt.toISOString(),
      })),
    });
  });

  return router;
}

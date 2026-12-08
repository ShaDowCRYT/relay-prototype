import { randomUUID } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import type { DeadLetterStore } from "../domain/dead-letters.js";
import type { DeliveryPublisher } from "../workers/delivery-queue.js";
import { HttpError } from "./http-error.js";
import { currentClient } from "./middleware.js";

const listQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) }).strict();
const idParam = z.object({ id: z.uuid() });

function validationError(issues: z.core.$ZodIssue[]): HttpError {
  return new HttpError(
    400,
    "validation_failed",
    "Request is not valid",
    issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
  );
}

export function deadLettersRouter(store: DeadLetterStore, publisher: DeliveryPublisher): Router {
  const router = Router();

  router.get("/", async (req, res) => {
    const client = currentClient(res);
    const query = listQuery.safeParse(req.query);
    if (!query.success) throw validationError(query.error.issues);

    const items = await store.listForClient(client.id, query.data.limit);
    res.json({
      items: items.map((d) => ({
        id: d.id,
        deliveryId: d.deliveryId,
        notificationId: d.notificationId,
        channel: d.channel,
        reason: d.reason,
        createdAt: d.createdAt.toISOString(),
        retriedAt: d.retriedAt?.toISOString() ?? null,
      })),
    });
  });

  router.post("/:id/retry", async (req, res) => {
    const client = currentClient(res);
    const params = idParam.safeParse(req.params);
    if (!params.success) throw validationError(params.error.issues);

    const result = await store.requeueForClient(client.id, params.data.id);
    if (result.kind === "not_found") throw new HttpError(404, "not_found", "Dead letter not found");
    if (result.kind === "already_retried") {
      throw new HttpError(409, "already_retried", "This dead letter was already retried");
    }

    // A NEW job id: the notification's original job (id = notification id) may still be
    // kept by BullMQ, and adding that id again would be silently ignored. If this publish
    // fails, the delivery is still pending and the worker's recovery sweep re-queues it.
    await publisher.publish(
      { notificationId: result.notificationId },
      { jobId: `${result.notificationId}-retry-${randomUUID()}` },
    );
    res.status(202).json({
      deadLetterId: result.deadLetterId,
      deliveryId: result.deliveryId,
      notificationId: result.notificationId,
      status: "requeued",
    });
  });

  return router;
}

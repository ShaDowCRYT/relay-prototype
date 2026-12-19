import { randomUUID } from "node:crypto";
import type { ErrorRequestHandler, NextFunction, Request, RequestHandler, Response } from "express";
import { z } from "zod";
import type { Client, ClientStore } from "../domain/notifications.js";
import { hashApiKey } from "../lib/api-key.js";
import { isDatabaseUnavailable } from "../lib/db-errors.js";
import { describeError } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import { HttpError } from "./http-error.js";

// Values we attach to each request as it moves through the middleware.
type Locals = { requestId: string; client?: Client; mountPath?: string };

export function locals(res: Response): Locals {
  return res.locals as Locals;
}

/** The authenticated client. Only call this in routes behind requireApiKey. */
export function currentClient(res: Response): Client {
  const client = locals(res).client;
  if (!client) {
    throw new HttpError(401, "unauthorized", "Missing API key");
  }
  return client;
}

// A caller may send its own request ID so logs can be matched across systems.
// We only accept a short, safe value; otherwise we make our own.
const incomingRequestId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);

/** Gives every request an ID and logs one line when it finishes (rule 11). */
export function requestLogger(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const parsed = incomingRequestId.safeParse(req.get("x-request-id"));
    const requestId = parsed.success ? parsed.data : randomUUID();
    locals(res).requestId = requestId;
    res.setHeader("X-Request-Id", requestId);

    const started = process.hrtime.bigint();
    // "close" fires for EVERY request: after a normal finish, and also when the client
    // hangs up first ("finish" never fires then). Logging on "finish" missed those: the
    // Phase 5a load test found thousands of saved notifications with no log line.
    res.on("close", () => {
      const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
      // Route pattern (e.g. /v1/notifications/:id), never the raw URL, so IDs and
      // query strings stay out of the logs.
      const mountPath = locals(res).mountPath ?? req.baseUrl;
      const routePath = req.route ? String(req.route.path) : "";
      const route = req.route ? (routePath === "/" && mountPath ? mountPath : `${mountPath}${routePath}`) : "unmatched";
      const completed = res.writableFinished;
      logger.info("request", {
        requestId,
        method: req.method,
        route,
        // A client that hung up never received a status; its work may still finish later
        // (a notification can still be saved; a retry with the same key gets it back).
        status: completed ? res.statusCode : null,
        result: completed ? "completed" : "client_closed",
        durationMs: Math.round(durationMs * 10) / 10,
        clientId: locals(res).client?.id,
      });
    });
    next();
  };
}

/**
 * Remembers where a router is mounted (e.g. /v1/notifications). Express resets
 * req.baseUrl once the router finishes, which is before the request log is written.
 */
export function rememberMountPath(): RequestHandler {
  return (req, res, next) => {
    locals(res).mountPath = req.baseUrl;
    next();
  };
}

const bearer = z.string().regex(/^Bearer [A-Za-z0-9_-]{32,256}$/);

/** Checks "Authorization: Bearer <key>" against the stored key hashes. */
export function requireApiKey(clients: ClientStore): RequestHandler {
  return async (req, res, next) => {
    const header = bearer.safeParse(req.get("authorization"));
    if (!header.success) {
      throw new HttpError(401, "unauthorized", "Missing or malformed API key");
    }
    const client = await clients.findByApiKeyHash(hashApiKey(header.data.slice("Bearer ".length)));
    if (!client) {
      throw new HttpError(401, "unauthorized", "Invalid API key");
    }
    locals(res).client = client;
    next();
  };
}

export function notFound(): RequestHandler {
  return () => {
    throw new HttpError(404, "not_found", "Route not found");
  };
}

/** Turns any error into JSON. Unknown errors become 500 and are logged without secrets. */
export function errorHandler(): ErrorRequestHandler {
  return (error: unknown, _req, res, _next) => {
    const requestId = locals(res).requestId;

    if (error instanceof HttpError) {
      res.status(error.status).json({
        error: { code: error.code, message: error.message, details: error.details, requestId },
      });
      return;
    }

    // express.json() reports a broken JSON body as a 400 error with type "entity.parse.failed".
    const bodyError = error as { type?: unknown; status?: unknown };
    if (bodyError?.type === "entity.parse.failed" || bodyError?.type === "entity.too.large") {
      const status = typeof bodyError.status === "number" ? bodyError.status : 400;
      res.status(status).json({
        error: { code: "invalid_body", message: "Request body is not valid JSON or is too large", requestId },
      });
      return;
    }

    // The database is down or unreachable: a clean "try again later", not a crash or a 500.
    // Safe for clients to retry with the same Idempotency-Key.
    if (isDatabaseUnavailable(error)) {
      logger.warn("Database unavailable", { requestId, ...describeError(error) });
      res.setHeader("Retry-After", "5");
      res.status(503).json({
        error: { code: "database_unavailable", message: "Temporarily unavailable, please retry", requestId },
      });
      return;
    }

    logger.error("Unhandled error", { requestId, ...describeError(error) });
    res.status(500).json({ error: { code: "internal_error", message: "Something went wrong", requestId } });
  };
}

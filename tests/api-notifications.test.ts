import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/api/app.js";
import type {
  AcceptInput,
  AcceptResult,
  Client,
  ClientStore,
  NotificationStore,
  NotificationView,
} from "../src/domain/notifications.js";
import type { BreakerState } from "../src/domain/circuit-breaker.js";
import type { DeadLetterStore, DeadLetterView, RequeueResult } from "../src/domain/dead-letters.js";
import { hashApiKey } from "../src/lib/api-key.js";
import type { DeliveryJob, PublishOptions } from "../src/workers/delivery-queue.js";

// Fake stores: same contract as the Postgres ones, kept in memory. The real
// Postgres behaviour (one transaction, ON CONFLICT) is proven separately in
// docs/proofs/phase-2-accept-outbox.txt.
const API_KEY_A = "a".repeat(40);
const API_KEY_B = "b".repeat(40);
const CLIENT_A: Client = { id: "00000000-0000-4000-8000-00000000000a", name: "A" };
const CLIENT_B: Client = { id: "00000000-0000-4000-8000-00000000000b", name: "B" };

class FakeClients implements ClientStore {
  private readonly byHash = new Map([
    [hashApiKey(API_KEY_A), CLIENT_A],
    [hashApiKey(API_KEY_B), CLIENT_B],
  ]);
  async findByApiKeyHash(hash: string) {
    return this.byHash.get(hash) ?? null;
  }
}

class FakeNotifications implements NotificationStore {
  saved = new Map<string, { input: AcceptInput; id: string; createdAt: Date }>();
  outboxRows = 0;
  /** Makes accept() slow, to simulate a busy database. */
  delayMs = 0;
  /** Makes accept() throw, to simulate the database failing. */
  failWith: Error | null = null;
  private nextId = 1;

  async accept(input: AcceptInput): Promise<AcceptResult> {
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    if (this.failWith) throw this.failWith;
    const key = `${input.clientId}|${input.idempotencyKey}`;
    const existing = this.saved.get(key);
    if (existing) {
      const same =
        existing.input.userId === input.userId &&
        JSON.stringify(existing.input.payload) === JSON.stringify(input.payload);
      return same
        ? { kind: "replayed", notification: { id: existing.id, createdAt: existing.createdAt } }
        : { kind: "mismatch" };
    }
    const id = `10000000-0000-4000-8000-${String(this.nextId++).padStart(12, "0")}`;
    const record = { input, id, createdAt: new Date("2026-12-08T10:00:00Z") };
    this.saved.set(key, record);
    this.outboxRows += 1;
    return { kind: "created", notification: { id, createdAt: record.createdAt } };
  }

  async findForClient(clientId: string, id: string): Promise<NotificationView | null> {
    for (const record of this.saved.values()) {
      if (record.id === id && record.input.clientId === clientId) {
        return {
          id,
          userId: record.input.userId,
          status: "accepted",
          createdAt: record.createdAt,
          deliveries: [],
        };
      }
    }
    return null;
  }
}

// Dead letters: one for client A. The real Postgres version (joins up to the
// notification's client, FOR UPDATE) is proven in docs/proofs/phase-3b-retry-and-dead-letters.txt.
const DEAD_LETTER_A = "20000000-0000-4000-8000-00000000000a";

class FakeDeadLetters implements DeadLetterStore {
  retried = new Set<string>();
  async listForClient(clientId: string, limit: number): Promise<DeadLetterView[]> {
    if (clientId !== CLIENT_A.id) return [];
    return [
      {
        id: DEAD_LETTER_A,
        deliveryId: "30000000-0000-4000-8000-00000000000a",
        notificationId: "10000000-0000-4000-8000-00000000000a",
        channel: "push",
        reason: "ProviderError: fake-push: rejected",
        createdAt: new Date("2026-12-08T10:00:00Z"),
        retriedAt: this.retried.has(DEAD_LETTER_A) ? new Date("2026-12-08T10:05:00Z") : null,
      },
    ].slice(0, limit);
  }
  async requeueForClient(clientId: string, id: string): Promise<RequeueResult> {
    if (clientId !== CLIENT_A.id || id !== DEAD_LETTER_A) return { kind: "not_found" };
    if (this.retried.has(id)) return { kind: "already_retried" };
    this.retried.add(id);
    return { kind: "requeued", deadLetterId: id, deliveryId: "30000000-0000-4000-8000-00000000000a", notificationId: "10000000-0000-4000-8000-00000000000a" };
  }
}

let server: Server;
let baseUrl: string;
let notifications: FakeNotifications;
let deadLetters: FakeDeadLetters;
let databaseUp = true;
let redisUp = true;
const published: Array<{ job: DeliveryJob; options?: PublishOptions }> = [];
const breakerStates: Record<string, BreakerState> = {
  "fake-push": { state: "open", failures: 0, openUntil: Date.parse("2026-12-08T10:00:10Z") },
  "fake-email": { state: "closed", failures: 2, openUntil: 0 },
};

beforeAll(async () => {
  notifications = new FakeNotifications();
  deadLetters = new FakeDeadLetters();
  const app = createApp({
    clients: new FakeClients(),
    notifications: {
      accept: (input) => notifications.accept(input),
      findForClient: (clientId, id) => notifications.findForClient(clientId, id),
    },
    deadLetters: {
      listForClient: (clientId, limit) => deadLetters.listForClient(clientId, limit),
      requeueForClient: (clientId, id) => deadLetters.requeueForClient(clientId, id),
    },
    publisher: {
      publish: async (job, options) => {
        published.push({ job, options });
      },
    },
    checkDatabase: async () => {
      if (!databaseUp) throw new Error("down");
    },
    poolStats: () => ({ size: 3, max: 10, idle: 2, waiting: 0 }),
    readBreakers: async () => {
      if (!redisUp) throw new Error("redis down");
      return breakerStates;
    },
  });
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  notifications.saved.clear();
  notifications.outboxRows = 0;
  notifications.delayMs = 0;
  notifications.failWith = null;
  deadLetters.retried.clear();
  published.length = 0;
  databaseUp = true;
  redisUp = true;
});

const validBody = { userId: "user-0001", title: "Hi", body: "Your order shipped" };

// The fields these tests read from API responses.
type ApiJson = { id?: string; status?: string; error?: { code: string } };

async function readJson(res: Response): Promise<ApiJson> {
  return (await res.json()) as ApiJson;
}

function post(body: unknown, headers: Record<string, string> = {}) {
  return fetch(`${baseUrl}/v1/notifications`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${API_KEY_A}`,
      "idempotency-key": "key-1",
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("POST /v1/notifications", () => {
  it("accepts a valid request with 202 and an id", async () => {
    const res = await post(validBody);
    expect(res.status).toBe(202);
    const json = await readJson(res);
    expect(json).toMatchObject({ status: "accepted" });
    expect(json.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.headers.get("x-request-id")).toBeTruthy();
    expect(notifications.outboxRows).toBe(1);
  });

  it("returns the original response for a repeated key, and saves nothing new", async () => {
    const first = await post(validBody);
    const second = await post(validBody);
    expect(second.status).toBe(202);
    expect(await readJson(second)).toEqual(await readJson(first));
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    expect(notifications.saved.size).toBe(1);
    expect(notifications.outboxRows).toBe(1);
  });

  it("a replay returns the original createdAt too, not a new time (added in Phase 4)", async () => {
    const first = (await (await post(validBody)).json()) as Record<string, unknown>;
    const again = (await (await post(validBody)).json()) as Record<string, unknown>;
    expect(again.createdAt).toBe(first.createdAt);
  });

  it("same key with a different userId (same text) is also 422 (added in Phase 4)", async () => {
    await post(validBody);
    const res = await post({ ...validBody, userId: "user-0002" });
    expect(res.status).toBe(422);
    expect(notifications.saved.size).toBe(1);
  });

  it("surrounding spaces in the text are trimmed, so the repeat counts as the same request (added in Phase 4)", async () => {
    const first = await readJson(await post(validBody));
    const res = await post({ ...validBody, title: `  ${validBody.title}  ` });
    expect(res.status).toBe(202);
    expect((await readJson(res)).id).toBe(first.id);
  });

  it.each([
    ["a key with a space", "key 1"],
    ["a key longer than 255 characters", "k".repeat(256)],
  ])("returns 400 for %s (added in Phase 4)", async (_label, key) => {
    const res = await post(validBody, { "idempotency-key": key });
    expect(res.status).toBe(400);
    expect(notifications.saved.size).toBe(0);
  });

  it("accepts a key of exactly 255 characters (added in Phase 4)", async () => {
    expect((await post(validBody, { "idempotency-key": "k".repeat(255) })).status).toBe(202);
  });

  it("rejects the same key reused for a different request with 422", async () => {
    await post(validBody);
    const res = await post({ ...validBody, body: "Something else" });
    expect(res.status).toBe(422);
    expect((await readJson(res)).error?.code).toBe("idempotency_key_reused");
  });

  it("lets two different clients use the same key independently", async () => {
    const a = await readJson(await post(validBody));
    const b = await readJson(await post(validBody, { authorization: `Bearer ${API_KEY_B}` }));
    expect(a.id).not.toBe(b.id);
  });

  it.each([
    ["no Authorization header", { authorization: "" }],
    ["a malformed header", { authorization: "Token abc" }],
    ["an unknown key", { authorization: `Bearer ${"z".repeat(40)}` }],
  ])("returns 401 for %s", async (_label, headers) => {
    const res = await post(validBody, headers);
    expect(res.status).toBe(401);
    expect(notifications.saved.size).toBe(0);
  });

  it("returns 400 without an Idempotency-Key header", async () => {
    const res = await post(validBody, { "idempotency-key": "" });
    expect(res.status).toBe(400);
    expect((await readJson(res)).error?.code).toBe("idempotency_key_required");
  });

  it.each([
    ["missing userId", { title: "Hi", body: "x" }],
    ["empty title", { ...validBody, title: "" }],
    ["unknown field", { ...validBody, priority: "high" }],
    ["non-string data value", { ...validBody, data: { orderId: 5 } }],
  ])("returns 400 for %s", async (_label, body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect((await readJson(res)).error?.code).toBe("validation_failed");
    expect(notifications.saved.size).toBe(0);
  });

  it("returns a clean 503 with Retry-After when the database is down (added in Phase 5b)", async () => {
    // The real error Postgres sends when it is stopped (seen in the Phase 5b check).
    notifications.failWith = Object.assign(new Error("terminating connection due to administrator command"), {
      code: "57P01",
      severity: "FATAL",
    });
    const res = await post(validBody);
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("5");
    expect((await readJson(res)).error?.code).toBe("database_unavailable");
  });

  it("still returns 500 for an error that is not an outage (added in Phase 5b)", async () => {
    notifications.failWith = new TypeError("Cannot read properties of undefined");
    const res = await post(validBody);
    expect(res.status).toBe(500);
    expect((await readJson(res)).error?.code).toBe("internal_error");
  });

  it("returns 400 for a body that is not JSON", async () => {
    const res = await post("{not json");
    expect(res.status).toBe(400);
    expect((await readJson(res)).error?.code).toBe("invalid_body");
  });
});

describe("GET /v1/notifications/:id", () => {
  it("returns the client's own notification with its deliveries", async () => {
    const { id } = await readJson(await post(validBody));
    const res = await fetch(`${baseUrl}/v1/notifications/${id}`, {
      headers: { authorization: `Bearer ${API_KEY_A}` },
    });
    expect(res.status).toBe(200);
    expect(await readJson(res)).toMatchObject({ id, userId: "user-0001", status: "accepted", deliveries: [] });
  });

  it("returns 404 for another client's notification", async () => {
    const { id } = await readJson(await post(validBody));
    const res = await fetch(`${baseUrl}/v1/notifications/${id}`, {
      headers: { authorization: `Bearer ${API_KEY_B}` },
    });
    expect(res.status).toBe(404);
  });

  it("returns 400 for an id that is not a UUID", async () => {
    const res = await fetch(`${baseUrl}/v1/notifications/not-a-uuid`, {
      headers: { authorization: `Bearer ${API_KEY_A}` },
    });
    expect(res.status).toBe(400);
  });
});

describe("request logging when the client hangs up (found by the Phase 5a load test)", () => {
  it("still logs the request, as client_closed with no status, and the work still finishes", async () => {
    notifications.delayMs = 300; // a slow database
    const lines: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    try {
      const res = fetch(`${baseUrl}/v1/notifications`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY_A}`, "idempotency-key": "hang-up" },
        body: JSON.stringify(validBody),
        signal: AbortSignal.timeout(50), // the client gives up long before the 300 ms answer
      });
      await expect(res).rejects.toThrow();
      await new Promise((resolve) => setTimeout(resolve, 450));
    } finally {
      spy.mockRestore();
    }
    const logged = lines
      .filter((l) => l.includes('"message":"request"'))
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(logged).toContainEqual(
      expect.objectContaining({ route: "/v1/notifications", status: null, result: "client_closed", clientId: CLIENT_A.id }),
    );
    // The client never heard back, but the notification was saved; a retry with the same key gets it.
    expect([...notifications.saved.keys()]).toContain(`${CLIENT_A.id}|hang-up`);
  });
});

describe("request logging", () => {
  it("logs one line per request with request id, route pattern, status, and client, but no key", async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    try {
      const { id } = await readJson(await post(validBody));
      await fetch(`${baseUrl}/v1/notifications/${id}`, { headers: { authorization: `Bearer ${API_KEY_A}` } });
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      spy.mockRestore();
    }
    const logged = lines
      .filter((l) => l.includes('"message":"request"'))
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(logged.map((l) => l.route)).toEqual(["/v1/notifications", "/v1/notifications/:id"]);
    expect(logged[0]).toMatchObject({ method: "POST", status: 202, result: "completed", clientId: CLIENT_A.id });
    expect(typeof logged[0]?.requestId).toBe("string");
    expect(typeof logged[0]?.durationMs).toBe("number");
    expect(lines.join("")).not.toContain(API_KEY_A);
  });
});

describe("GET /health", () => {
  it("returns 200 when the database answers and 503 when it does not", async () => {
    expect((await fetch(`${baseUrl}/health`)).status).toBe(200);
    databaseUp = false;
    expect((await fetch(`${baseUrl}/health`)).status).toBe(503);
  });

  it("GET /health/pool returns only the pool numbers, without touching the database (added in Phase 5a)", async () => {
    databaseUp = false; // still answers: it never calls the database
    const res = await fetch(`${baseUrl}/health/pool`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ size: 3, max: 10, idle: 2, waiting: 0 });
  });

  it("shows each provider's circuit breaker state", async () => {
    const body = (await (await fetch(`${baseUrl}/health`)).json()) as Record<string, unknown>;
    expect(body).toEqual({
      status: "ok",
      database: "ok",
      dbPool: { size: 3, max: 10, idle: 2, waiting: 0 },
      breakers: {
        "fake-push": { state: "open", failuresInARow: 0, openUntil: "2026-12-08T10:00:10.000Z" },
        "fake-email": { state: "closed", failuresInARow: 2, openUntil: null },
      },
    });
  });

  it("stays 200 when Redis is down (accepting still works through the outbox), breakers unavailable", async () => {
    redisUp = false;
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as Record<string, unknown>).breakers).toBe("unavailable");
  });
});

describe("dead letters", () => {
  const as = (key: string) => ({ authorization: `Bearer ${key}` });

  it("GET /v1/dead-letters lists the client's own dead letters", async () => {
    const res = await fetch(`${baseUrl}/v1/dead-letters`, { headers: as(API_KEY_A) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: Array<Record<string, unknown>> };
    expect(body.items).toEqual([
      expect.objectContaining({ id: DEAD_LETTER_A, channel: "push", reason: "ProviderError: fake-push: rejected", retriedAt: null }),
    ]);
  });

  it("another client sees none of them", async () => {
    const res = await fetch(`${baseUrl}/v1/dead-letters`, { headers: as(API_KEY_B) });
    expect(((await res.json()) as { items: unknown[] }).items).toEqual([]);
  });

  it("needs an API key, and validates limit", async () => {
    expect((await fetch(`${baseUrl}/v1/dead-letters`)).status).toBe(401);
    expect((await fetch(`${baseUrl}/v1/dead-letters?limit=0`, { headers: as(API_KEY_A) })).status).toBe(400);
  });

  it("POST retry requeues it and queues a job with a NEW job id", async () => {
    const res = await fetch(`${baseUrl}/v1/dead-letters/${DEAD_LETTER_A}/retry`, { method: "POST", headers: as(API_KEY_A) });
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ deadLetterId: DEAD_LETTER_A, status: "requeued" });
    expect(published).toHaveLength(1);
    expect(published[0]?.job).toEqual({ notificationId: "10000000-0000-4000-8000-00000000000a" });
    expect(published[0]?.options?.jobId).toMatch(/^10000000-0000-4000-8000-00000000000a-retry-/);
  });

  it("another client's dead letter id returns 404 and queues nothing", async () => {
    const res = await fetch(`${baseUrl}/v1/dead-letters/${DEAD_LETTER_A}/retry`, { method: "POST", headers: as(API_KEY_B) });
    expect(res.status).toBe(404);
    expect(published).toHaveLength(0);
  });

  it("retrying the same dead letter twice returns 409", async () => {
    await fetch(`${baseUrl}/v1/dead-letters/${DEAD_LETTER_A}/retry`, { method: "POST", headers: as(API_KEY_A) });
    const again = await fetch(`${baseUrl}/v1/dead-letters/${DEAD_LETTER_A}/retry`, { method: "POST", headers: as(API_KEY_A) });
    expect(again.status).toBe(409);
    expect(published).toHaveLength(1);
  });

  it("a non-UUID id returns 400", async () => {
    expect((await fetch(`${baseUrl}/v1/dead-letters/nope/retry`, { method: "POST", headers: as(API_KEY_A) })).status).toBe(400);
  });
});

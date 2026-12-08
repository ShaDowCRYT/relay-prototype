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
import { hashApiKey } from "../src/lib/api-key.js";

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
  private nextId = 1;

  async accept(input: AcceptInput): Promise<AcceptResult> {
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

let server: Server;
let baseUrl: string;
let notifications: FakeNotifications;
let databaseUp = true;

beforeAll(async () => {
  notifications = new FakeNotifications();
  const app = createApp({
    clients: new FakeClients(),
    notifications: {
      accept: (input) => notifications.accept(input),
      findForClient: (clientId, id) => notifications.findForClient(clientId, id),
    },
    checkDatabase: async () => {
      if (!databaseUp) throw new Error("down");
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
  databaseUp = true;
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
    expect(logged[0]).toMatchObject({ method: "POST", status: 202, clientId: CLIENT_A.id });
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
});

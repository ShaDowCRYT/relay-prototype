import type pg from "pg";
import type { Client, ClientStore } from "../domain/notifications.js";

// PATTERN: Repository. All SQL for the clients table lives here.
export class PgClientStore implements ClientStore {
  constructor(private readonly pool: pg.Pool) {}

  async findByApiKeyHash(apiKeyHash: string): Promise<Client | null> {
    const { rows } = await this.pool.query<Client>(
      "SELECT id, name FROM clients WHERE api_key_hash = $1",
      [apiKeyHash],
    );
    return rows[0] ?? null;
  }
}

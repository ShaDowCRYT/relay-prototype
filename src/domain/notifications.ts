// Shapes and storage contracts for notifications.
// The API depends on these interfaces, not on Postgres, so route tests can use fakes.

export const NOTIFICATION_STATUSES = [
  "accepted",
  "queued",
  "delivered",
  "partially_delivered",
  "failed",
  "no_channels",
] as const;
export type NotificationStatus = (typeof NOTIFICATION_STATUSES)[number];

export type NotificationPayload = {
  title: string;
  body: string;
  data?: Record<string, string>;
};

export type AcceptInput = {
  clientId: string;
  userId: string;
  idempotencyKey: string;
  payload: NotificationPayload;
};

export type AcceptedNotification = { id: string; createdAt: Date };

/**
 * created:  a new notification (and its outbox row) was saved.
 * replayed: this client already sent this key with the same request; here is the original.
 * mismatch: this client already used this key for a DIFFERENT request.
 */
export type AcceptResult =
  | { kind: "created"; notification: AcceptedNotification }
  | { kind: "replayed"; notification: AcceptedNotification }
  | { kind: "mismatch" };

export type DeliveryView = {
  channel: string;
  status: string;
  attempts: number;
  lastError: string | null;
  updatedAt: Date;
};

export type NotificationView = {
  id: string;
  userId: string;
  status: NotificationStatus;
  createdAt: Date;
  deliveries: DeliveryView[];
};

export interface NotificationStore {
  /** Saves the notification and its outbox row in ONE transaction, or returns the original. */
  accept(input: AcceptInput): Promise<AcceptResult>;
  /** Only returns the notification if it belongs to this client. */
  findForClient(clientId: string, notificationId: string): Promise<NotificationView | null>;
}

export type Client = { id: string; name: string };

export interface ClientStore {
  findByApiKeyHash(apiKeyHash: string): Promise<Client | null>;
}

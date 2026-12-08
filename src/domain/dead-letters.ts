// A dead letter is a delivery that failed every allowed attempt. It is kept so a
// person can see why and retry it once the problem (often the provider) is fixed.

export type DeadLetterView = {
  id: string;
  deliveryId: string;
  notificationId: string;
  channel: string;
  reason: string;
  createdAt: Date;
  retriedAt: Date | null;
};

/**
 * requeued:        the delivery is pending again; the caller must queue a job for it
 * not_found:       no such dead letter for THIS client (another client's looks the same)
 * already_retried: this dead letter was retried before
 */
export type RequeueResult =
  | { kind: "requeued"; deadLetterId: string; deliveryId: string; notificationId: string }
  | { kind: "not_found" }
  | { kind: "already_retried" };

export interface DeadLetterStore {
  /** Newest first, only this client's. */
  listForClient(clientId: string, limit: number): Promise<DeadLetterView[]>;
  /** Marks the dead letter retried and resets its delivery to pending, in one transaction. */
  requeueForClient(clientId: string, deadLetterId: string): Promise<RequeueResult>;
}

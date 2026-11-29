import { randomUUID } from "node:crypto";
import { db } from "./db";
import { SLOT_LEASE_MS, type Slot } from "./monitor-drain";

// ponytail: a slot is freed by its holder or by its lease. If every holder dies at once, for example
// one instance killed for memory, wakes are dropped for up to the 840 s lease, and the cron or the
// next wake after it recovers. Shorten the lease with a heartbeat if that window ever matters.
// The lowest free slot, taken in one statement: a locked row is skipped, so concurrent drains take
// different slots and the fifth finds none. An expired lease is free.
export async function acquireSlot(): Promise<Slot | null> {
  const token = randomUUID();
  const {
    rows: [row],
  } = await db.query<{ slot: number }>(
    `UPDATE ctf.worker_slots SET lease_until=now()+$2*interval '1 millisecond', token=$1
     WHERE slot=(SELECT slot FROM ctf.worker_slots WHERE lease_until<=now()
       ORDER BY slot LIMIT 1 FOR UPDATE SKIP LOCKED)
     RETURNING slot`,
    [token, SLOT_LEASE_MS],
  );
  return row ? { slot: row.slot, token } : null;
}

// Only the holder's token frees a slot: a drain whose lease expired must not free its successor's.
export async function releaseSlot({ slot, token }: Slot) {
  await db.query(
    `UPDATE ctf.worker_slots SET lease_until='-infinity', token=NULL WHERE slot=$1 AND token=$2`,
    [slot, token],
  );
}

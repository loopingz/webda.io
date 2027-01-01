import { diff, merge3 } from "@webda/versioning";
import { BUSY, refId, type Mutation, type MutationResult, type SyncedObject, type SyncRef } from "../protocol/index.js";
import type { OfflineClient } from "./client.js";
import { rebase } from "./conflicts.js";
import { clone, deepEqual, type LocalRecord } from "./record.js";

const PUSH_ROUNDS = 3;
const REBASE_RETRIES = 3;
const BUSY_ATTEMPTS = 5;
/**
 * Longest time (ms) a change waits because the server asked the caller to come back later, whatever delay it gave
 */
export const REFUSAL_WAIT_MAX = 15 * 60 * 1000;

/**
 * Time left before a change the server refused for now is sent again
 * @param record - the local record
 * @param now - the current time
 * @returns the time left in ms, 0 when it can be sent
 */
function refusalWait(record: LocalRecord, now: number): number {
  const wait = (record.retryAt ?? 0) - now;
  // Further than a refusal can ask for: the clock went back, the change is not held on its word
  return wait > REFUSAL_WAIT_MAX ? 0 : Math.max(0, wait);
}

/**
 * The server asked for a second resync within one pull: the cursor it handed back with the first one is itself
 * below its retention horizon, so pulling again would snapshot every scope forever
 */
export class ResyncLoopError extends Error {
  /**
   * A server fault, not a network failure: `OfflineClient` reports it as the `error` status and backs off
   */
  readonly status = 500;

  /**
   * Create a new ResyncLoopError instance
   * @param cursor - the cursor the server answered the first resync with
   */
  constructor(cursor: string | undefined) {
    super(`Server requested a second resync in one pull: its resync cursor ${JSON.stringify(cursor)} is too old`);
    this.name = "ResyncLoopError";
  }
}

/**
 * The server answered none of the mutations of a push: sending them again at once would never end
 */
export class PushStalledError extends Error {
  /**
   * A server fault, not a network failure: `OfflineClient` reports it as the `error` status and backs off
   */
  readonly status = 500;

  /**
   * Create a new PushStalledError instance
   * @param mutations - the number of mutations sent
   */
  constructor(mutations: number) {
    super(`Server answered none of the ${mutations} mutations of a push`);
    this.name = "PushStalledError";
  }
}

/**
 * The server was too busy to apply some changes: they are kept, and sent again by a later sync
 */
export class ServerBusyError extends Error {
  /**
   * Not a network failure: `OfflineClient` reports it as the `error` status and backs off
   */
  readonly status = 503;

  /**
   * Create a new ServerBusyError instance
   * @param changes - the number of changes kept
   * @param retryAfter - time in ms before any of them can be sent again, 0 when the server did not tell
   */
  constructor(
    changes: number,
    readonly retryAfter: number = 0
  ) {
    super(`Server is too busy to apply ${changes} change(s): they are kept for a later sync`);
    this.name = "ServerBusyError";
  }
}

/**
 * Push / pull / resync logic of an OfflineClient
 */
export class SyncEngine {
  /**
   * Create a new SyncEngine instance
   * @param client - the client
   */
  constructor(protected client: OfflineClient) {}

  /**
   * Get the client storage
   * @returns the client storage
   */
  protected get storage() {
    return this.client.storage;
  }

  /**
   * Get the client transport
   * @returns the client transport
   */
  protected get transport() {
    return this.client.options.transport;
  }

  /**
   * Return its mutation
   * @param record - a pending record
   * @returns its mutation
   */
  protected mutation(record: LocalRecord): Mutation {
    const base = { mutationId: record.pendingMutationId!, ref: record.ref, baseRev: record.baseRev };
    // Never confirmed by the server: always a create, whatever the local state
    // Always built from `sent`: a retry carries the exact payload the mutation id was first used with
    if (record.base === null) return { ...base, op: "create", baseRev: 0, patch: record.sent };
    if (record.sent === null) return { ...base, op: "delete" };
    return { ...base, op: "patch", patch: diff(record.base, record.sent, this.client.options.versioning) };
  }

  /**
   * Push the pending records, re-pushing clean rebases up to PUSH_ROUNDS times
   *
   * The server can leave the last mutations of a batch without a result: they are sent again before the next batch. The
   * changes it is too busy to apply wait for a later sync, once the others are sent. So do the ones whose model
   * operation asked the caller to come back later: they are not sent before the time it gave.
   * @throws PushStalledError when it answers none of them
   * @throws ServerBusyError when changes wait for a later sync
   */
  async push(): Promise<void> {
    const busy = new Map<string, number>();
    await this.pushRounds(busy);
    if (busy.size > 0) throw new ServerBusyError(busy.size, Math.min(...busy.values()));
  }

  /**
   * Push the pending records but the ones the server is too busy to apply, or asked to send later
   * @param busy - collects the ids of these ones, with the time in ms each one waits (0 when the server did not tell)
   * @throws PushStalledError when the server answers none of the mutations of a push
   */
  protected async pushRounds(busy: Map<string, number>): Promise<void> {
    for (let round = 0; round < PUSH_ROUNDS;) {
      const now = Date.now();
      const pending = (await this.storage.scanPending()).filter(r => {
        if (r.state === "conflict" || r.state === "error" || busy.has(r.id)) return false;
        const wait = refusalWait(r, now);
        if (wait > 0) busy.set(r.id, wait);
        return wait === 0;
      });
      if (pending.length === 0) return;
      let again = false;
      let unanswered = false;
      let settled = false;
      const size = Math.max(1, this.client.options.pushBatchSize);
      for (let i = 0; i < pending.length; i += size) {
        const batch = await this.prepare(pending.slice(i, i + size));
        if (batch.length === 0) continue;
        const res = await this.transport.push({ mutations: batch.map(r => this.mutation(r)) });
        const answered = new Set<string>();
        for (const result of res.results) {
          const sent = batch.find(r => r.pendingMutationId === result.mutationId);
          if (!sent) continue;
          answered.add(sent.id);
          if (await this.settle(sent, result)) again = true;
          // Edited during the push, it can still be pending
          const latest = await this.storage.getRecord(sent.id);
          if (latest && (latest.busy || latest.retryAt !== undefined)) {
            busy.set(sent.id, refusalWait(latest, Date.now()));
          }
          settled ||= !latest || busy.has(sent.id) || ["synced", "conflict", "error"].includes(latest.state);
        }
        if (answered.size === 0) throw new PushStalledError(batch.length);
        if (answered.size < batch.length) {
          unanswered = true;
          break;
        }
      }
      if (!again && !unanswered) return;
      // The mutations without a result do not count as a round, as long as fewer records are pending each time
      if (!unanswered || !settled) round++;
    }
  }

  /**
   * Prepare the records of a batch, as they are now: the ones read before the previous batches can have changed
   *
   * The mutation ids are stored before sending: a retry after a lost response reuses them.
   * @param records - the records, as they were read
   * @returns the ones still to send
   */
  protected prepare(records: LocalRecord[]): Promise<LocalRecord[]> {
    return this.client.exclusive(async () => {
      const batch: LocalRecord[] = [];
      for (const { id } of records) {
        const record = await this.storage.getRecord(id);
        if (!record || record.state === "synced" || record.state === "conflict" || record.state === "error") continue;
        if (record.pendingMutationId === undefined) {
          record.pendingMutationId = globalThis.crypto.randomUUID();
          record.sent = clone(record.current);
        }
        batch.push(record);
      }
      await this.storage.putRecords(batch);
      return batch;
    });
  }

  /**
   * Apply one push result to the record as it is now: the app may have changed it while the push was in flight
   * @param sent - the record, as it was sent
   * @param result - the server answer
   * @returns true when the record needs another push
   */
  protected async settle(sent: LocalRecord, result: MutationResult): Promise<boolean> {
    if (result.status !== "conflict") {
      return this.client.exclusive(async () => {
        const latest = await this.storage.getRecord(sent.id);
        if (latest) return this.settleAnswer(latest, result);
        if (sent.base !== null || result.status !== "ok") return false;
        // Forgotten or discarded while its create was in flight: the server has it, so delete it there too
        const server = result.object ?? sent.sent;
        await this.storage.putRecords([
          { id: sent.id, ref: sent.ref, base: server, baseRev: result.rev, current: null, state: "deleted" }
        ]);
        return true;
      });
    }
    // A conflict answer settles the mutation (it was not applied): a delete or discard made while the strategy
    // awaits is then a plain local change, not a tombstone of a create the server may hold
    const answered = await this.client.exclusive(async () => {
      const latest = await this.storage.getRecord(sent.id);
      // Settled or discarded meanwhile
      if (latest?.pendingMutationId !== result.mutationId) return undefined;
      const record = { ...latest, pendingMutationId: undefined, sent: undefined, busy: undefined, retryAt: undefined };
      await this.storage.putRecords([record]);
      return record;
    });
    if (!answered) return false;
    const rebased = await this.rebaseAndApply(answered, result.object ?? null, result.rev);
    return (
      rebased !== null && (rebased.state === "dirty" || rebased.state === "created" || rebased.state === "deleted")
    );
  }

  /**
   * Apply the answer to a mutation that is not in conflict
   * @param record - the latest local record
   * @param result - the server answer
   * @returns true when the record needs another push
   */
  protected async settleAnswer(
    record: LocalRecord,
    result: Exclude<MutationResult, { status: "conflict" }>
  ): Promise<boolean> {
    // Settled or discarded meanwhile
    if (record.pendingMutationId !== result.mutationId) return false;
    const editedMeanwhile = !deepEqual(record.current, record.sent);
    const settled = {
      pendingMutationId: undefined,
      sent: undefined,
      error: undefined,
      busy: undefined,
      retryAt: undefined
    };
    if (result.status === "ok") {
      if (record.sent === null) {
        // A delete was acknowledged
        if (record.current === null) {
          await this.storage.deleteRecords([record.id]);
          return false;
        }
        // Re-created while the delete was in flight: a new object for the server
        await this.storage.putRecords([{ ...record, ...settled, base: null, baseRev: 0, state: "created" }]);
        return true;
      }
      const server = result.object ?? record.sent;
      if (editedMeanwhile && record.current === null) {
        // Deleted while the change was in flight: the delete is pushed next
        await this.storage.putRecords([{ ...record, ...settled, base: server, baseRev: result.rev, state: "deleted" }]);
        return true;
      }
      let current = server;
      let state: LocalRecord["state"] = "synced";
      if (editedMeanwhile) {
        current = merge3(record.sent, record.current, server, this.client.options.versioning).merged;
        state = deepEqual(current, server) ? "synced" : "dirty";
      }
      await this.storage.putRecords([{ ...record, ...settled, base: server, baseRev: result.rev, current, state }]);
      if (!deepEqual(current, record.current))
        this.client.notify({ ref: record.ref, object: clone(current), origin: "remote" });
      return false;
    }
    if (editedMeanwhile) {
      // The refusal is about what was sent, not about what the record holds now
      if (record.base === null && record.current === null) {
        await this.storage.deleteRecords([record.id]);
        return false;
      }
      await this.storage.putRecords([{ ...record, ...settled }]);
      return true;
    }
    if (result.error.code === BUSY && result.error.refused) {
      // The caller is asked to come back later, whatever the change is: it is not an attempt of the change
      const wait = Math.min(Math.max(0, Number(result.error.retryAfter) || 0) * 1000, REFUSAL_WAIT_MAX);
      await this.storage.putRecords([{ ...record, ...settled, busy: record.busy, retryAt: Date.now() + wait }]);
      return false;
    }
    const attempts = (record.busy ?? 0) + 1;
    if (result.error.code === BUSY && attempts < BUSY_ATTEMPTS) {
      await this.storage.putRecords([{ ...record, ...settled, busy: attempts }]);
      return false;
    }
    await this.storage.putRecords([{ ...record, ...settled, state: "error", error: result.error }]);
    return false;
  }

  /**
   * Apply one server object
   * @param synced - the server object
   * @param seen - ids collected during a resync
   */
  protected async upsert(synced: SyncedObject, seen?: Set<string>): Promise<void> {
    const id = refId(synced.ref);
    seen?.add(id);
    const pending = await this.client.exclusive(async () => {
      const record = await this.storage.getRecord(id);
      // No `rev < baseRev` guard: pulls and snapshots always load the current object, and a key deleted then
      // re-created on the server restarts at _rev 1
      if (record && record.state !== "synced") return record;
      if (record && record.baseRev === synced.rev && deepEqual(record.current, synced.object)) return undefined;
      await this.storage.putRecords([
        {
          id,
          ref: synced.ref,
          base: synced.object,
          baseRev: synced.rev,
          current: clone(synced.object),
          state: "synced"
        }
      ]);
      this.client.notify({ ref: synced.ref, object: clone(synced.object), origin: "remote" });
      return undefined;
    });
    if (!pending || (pending.baseRev === synced.rev && deepEqual(pending.base, synced.object))) return;
    await this.rebaseAndApply(pending, synced.object, synced.rev);
  }

  /**
   * Rebase a record on a server value and store the outcome (strategy applied), removing it when rebase says so
   * @param record - the local record
   * @param theirs - the server value, null when deleted
   * @param theirsRev - the server revision
   * @returns the stored record, null when removed
   */
  protected async rebaseAndApply(
    record: LocalRecord,
    theirs: any | null,
    theirsRev: number
  ): Promise<LocalRecord | null> {
    let current = record;
    for (let attempt = 0; attempt < REBASE_RETRIES; attempt++) {
      const rebased = rebase(current, theirs, theirsRev, this.client.options.versioning);
      // The strategy may await (UI, network): the app can edit the record meanwhile
      const out = await this.client.resolveStrategy(rebased);
      const stored = await this.client.exclusive(async () => {
        const latest = await this.storage.getRecord(current.id);
        // Removed meanwhile (forgotten by the app): it stays removed
        if (!latest) return { record: null };
        if (!deepEqual(latest.current, current.current)) return { changed: latest };
        return { record: await this.client.storeOutcome(rebased ?? current, out) };
      });
      if (!stored.changed) return stored.record;
      current = stored.changed;
    }
    // Always edited during the strategy: it is not asked again, a conflict stays open
    return this.client.exclusive(async () => {
      const latest = await this.storage.getRecord(current.id);
      if (!latest) return null;
      const rebased = rebase(latest, theirs, theirsRev, this.client.options.versioning);
      return this.client.storeOutcome(rebased ?? latest, await this.client.resolveStrategy(rebased, false));
    });
  }

  /**
   * Evict operation
   * @param ref - evicted reference
   */
  protected async evict(ref: SyncRef): Promise<void> {
    const id = refId(ref);
    await this.client.exclusive(async () => {
      const record = await this.storage.getRecord(id);
      if (record?.state !== "synced") return;
      await this.storage.deleteRecords([id]);
      this.client.notify({ ref, object: null, origin: "remote" });
    });
  }

  /**
   * Snapshot every scope, drop synced records no scope returned
   */
  protected async resync(): Promise<void> {
    const scopes = await this.client.getScopes();
    const seen = new Set<string>();
    for (const scope of scopes) {
      let continuationToken: string | undefined;
      do {
        const page = await this.transport.snapshot({ scope, continuationToken });
        for (const object of page.objects) await this.upsert(object, seen);
        continuationToken = page.continuationToken;
      } while (continuationToken);
    }
    for (const model of new Set(scopes.map(s => s.model))) {
      for (const record of await this.storage.scan(model)) {
        if (record.state === "synced" && !seen.has(record.id)) await this.evict(record.ref);
      }
    }
  }

  /**
   * Pull until the server has nothing more
   */
  async pull(): Promise<void> {
    const scopes = await this.client.getScopes();
    if (scopes.length === 0) return;
    const epoch = (await this.storage.getMeta<number>("scopesEpoch")) ?? 0;
    /**
     * Documentation summary
     * @returns true when setScopes ran since this pull started
     */
    const changed = async () => ((await this.storage.getMeta<number>("scopesEpoch")) ?? 0) !== epoch;
    // A null cursor persisted by an older version is sent as an absent one
    let cursor = (await this.storage.getMeta<string>("cursor")) ?? undefined;
    let resynced = false;
    for (let page = 0; page < 10000; page++) {
      const res = await this.transport.pull({ scopes, cursor });
      if (await changed()) return;
      if (res.resync) {
        // One resync per pull: a server whose resync cursor is itself too old must not make us snapshot forever
        if (resynced) throw new ResyncLoopError(cursor);
        resynced = true;
        await this.resync();
        if (await changed()) return;
        cursor = res.cursor;
        await this.storage.setMeta("cursor", cursor);
        continue;
      }
      for (const synced of res.upserts) await this.upsert(synced);
      for (const ref of res.evicts) await this.evict(ref);
      if (await changed()) return;
      cursor = res.cursor;
      await this.storage.setMeta("cursor", cursor);
      if (!res.hasMore) return;
    }
  }
}

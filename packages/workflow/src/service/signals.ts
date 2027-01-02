import { isUserGone, runAsSystem, useContext, useSystem, WebdaError, type OperationContext } from "@webda/core";
import { collect } from "@webda/models";
import { Duration } from "@webda/utils";
import { WorkflowInstance } from "../models/workflowinstance.model.js";
import { WorkflowSignal } from "../models/workflowsignal.model.js";
import { WorkflowTask } from "../models/workflowtask.model.js";
import { isActive, isNamed, isReached, type SignalTarget, WAITS } from "./types.js";

/**
 * Deliver a signal: resolve the waits on `(event, key)` whose instance accepts the caller, or buffer it when there is
 * none
 *
 * A user chooses the input of the flow it launches, so the key of its waits: name the `instance` or the `launcher` the
 * signal is for. Without them, it only resolves the waits of the instances launched by the system or by the sender.
 * @param event - event name
 * @param key - business key
 * @param payload - the result of the waits
 * @param instance - uuid of the only instance it is for
 * @param launcher - user id of the only launcher it is for
 * @returns the number of waits resolved; `needsName` when only waits that accept the sender but need a name are left
 */
export async function signal(
  this: any,
  event: string,
  key: string,
  payload?: any,
  instance?: string,
  launcher?: string
): Promise<{ delivered: number; needsName?: boolean }> {
  const context = useContext<OperationContext>();
  if (!context.isGlobalContext() && !context.getCurrentUserId()) {
    throw new WebdaError.Unauthorized("Workflow.Signal needs an authenticated caller");
  }
  if (Buffer.byteLength(JSON.stringify(payload ?? null)) > this.parameters.maxSignalPayload) {
    throw new WebdaError.BadRequest(`Workflow.Signal payload is over ${this.parameters.maxSignalPayload} bytes`);
  }
  if (instance === "" || launcher === "") {
    throw new WebdaError.BadRequest("Workflow.Signal: the name of the instance or of the launcher is empty");
  }
  const target: SignalTarget = { instance: instance ?? undefined, launcher: launcher ?? undefined };
  const waits = await this.acceptedWaits(context, event, key, target);
  let delivered = 0;
  let needsName = false;
  if (waits.length === 0) {
    // Waits that refuse the sender change nothing for it: its signal is kept for the wait it is for, and the pending
    // waits cannot be probed
    const buffered = await this.bufferSignal(context, event, key, payload, target);
    // A wait created meanwhile looked for buffered signals before this one was saved
    if (await this.deliverBuffered(buffered)) {
      delivered++;
    } else if (!isNamed(target)) {
      needsName = await this.waitsNeedName(context, event, key);
    }
  }
  // Resolved by a concurrent signal: not delivered, not buffered
  for (const wait of waits) {
    if (await runAsSystem(() => this.resolveWait(wait.task, payload))) delivered++;
  }
  if (needsName) {
    this.log(
      "WARN",
      `Workflow.Signal ${event}/${key} is not delivered: only instances launched by a user wait for it, name the launcher or the instance`
    );
  }
  return { delivered, ...(needsName ? { needsName } : {}) };
}

/**
 * Whether waits would take a signal of this sender if it named them
 *
 * The waits that refuse it are not told: it must not learn that somebody waits.
 * @param context - the sender
 * @param event - event name
 * @param key - business key
 * @returns true when there is one
 */
export async function waitsNeedName(
  this: any,
  context: OperationContext,
  event: string,
  key: string
): Promise<boolean> {
  const userId = context.isGlobalContext() ? undefined : context.getCurrentUserId();
  return runAsSystem(async () => {
    for await (const task of WorkflowTask.iterate(WAITS, [event, key]) as AsyncIterable<WorkflowTask>) {
      if (userId && !task.allow?.includes(userId)) continue;
      if (isActive((await WorkflowInstance.ref(task.instance).get()) as WorkflowInstance)) return true;
    }
    return false;
  });
}

/**
 * The waits on `(event, key)` a signal may resolve
 * @param context - the sender
 * @param event - event name
 * @param key - business key
 * @param target - what the sender named
 * @returns the waits that accept the sender, among the instances the signal is for
 * @throws Conflict when they are of the system and of the sender: it has to name one
 */
export async function acceptedWaits(
  this: any,
  context: OperationContext,
  event: string,
  key: string,
  target: SignalTarget
): Promise<{ instance: WorkflowInstance; task: WorkflowTask }[]> {
  const accepted: { instance: WorkflowInstance; task: WorkflowTask }[] = [];
  const sender = context.isGlobalContext() ? undefined : context.getCurrentUserId();
  for (const wait of await runAsSystem(() => this.waitsFor(event, key, target, sender))) {
    if (isReached(wait.instance, target, sender) && (await this.canSignal(context, wait.instance, wait.task))) {
      accepted.push(wait);
    }
  }
  if (new Set(accepted.map(wait => !!wait.instance.launcher?.system)).size > 1) {
    throw new WebdaError.Conflict(
      `Workflow.Signal: instances of the system and yours wait for ${event}/${key}, name the instance or the launcher`
    );
  }
  return accepted;
}

/**
 * The waits on `(event, key)` of the active instances a signal may be for
 *
 * What the signal is for is in the query: the waits of the others, whatever their number, are not read.
 * @param event - event name
 * @param key - business key
 * @param target - what the sender named
 * @param sender - user id of the sender, undefined for the system
 * @returns the waits and their instance
 */
export async function waitsFor(
  this: any,
  event: string,
  key: string,
  target: SignalTarget,
  sender?: string
): Promise<{ instance: WorkflowInstance; task: WorkflowTask }[]> {
  const params: string[] = [event, key];
  let query = WAITS;
  if (target.instance !== undefined) {
    query += " AND instance = ?";
    params.push(target.instance);
  }
  if (target.launcher !== undefined) {
    query += " AND launcherId = ?";
    params.push(target.launcher);
  }
  if (!isNamed(target)) {
    query += sender ? " AND (launcherId IS NULL OR launcherId = ?)" : " AND launcherId IS NULL";
    if (sender) params.push(sender);
  }
  // Every page is read before the first wait is resolved
  const tasks = (await collect(WorkflowTask.iterate(query, params))) as WorkflowTask[];
  const waits: { instance: WorkflowInstance; task: WorkflowTask }[] = [];
  for (const task of tasks) {
    const instance = (await WorkflowInstance.ref(task.instance).get()) as WorkflowInstance;
    if (isActive(instance)) waits.push({ instance, task });
  }
  return waits;
}

/**
 * Whether a sender may signal a wait: the system, and the users in the `allow` of the wait, or the launcher when the
 * wait has none
 * @param context - the sender
 * @param instance - the instance waiting
 * @param task - the wait
 * @returns true when allowed
 */
export async function canSignal(
  this: any,
  context: OperationContext,
  instance: WorkflowInstance,
  task: WorkflowTask
): Promise<boolean> {
  if (context.isGlobalContext()) return true;
  if (!task.allow) return (await instance.canAct(context, "signal")) === true;
  return task.allow.includes(context.getCurrentUserId() as string);
}

/**
 * Save a signal nothing waits for yet
 * @param context - the sender
 * @param event - event name
 * @param key - business key
 * @param payload - the payload
 * @param target - what the sender named
 * @returns the buffered signal
 */
export async function bufferSignal(
  this: any,
  context: OperationContext,
  event: string,
  key: string,
  payload: any,
  target: SignalTarget
): Promise<WorkflowSignal> {
  const now = Date.now();
  const system = context.isGlobalContext();
  const pending = await runAsSystem(
    async () =>
      (
        await WorkflowSignal.query(
          `event = ? AND key = ? AND expiresAt > ? AND ${system ? "system = TRUE" : "senderId = ?"} LIMIT ${this.parameters.maxBufferedSignals}`,
          [event, key, now, ...(system ? [] : [context.getCurrentUserId()])]
        )
      ).results.length
  );
  if (pending >= this.parameters.maxBufferedSignals) {
    // Refused rather than dropping an older one: an accepted signal is never lost
    throw new WebdaError.TooManyRequests(`Too many buffered signals for ${event}/${key}`);
  }
  return runAsSystem(
    () =>
      WorkflowSignal.create({
        event,
        key,
        payload,
        senderId: system ? undefined : context.getCurrentUserId(),
        senderIdent: system ? undefined : context.getSession()?.identUsed,
        senderHadUser: system ? undefined : context.getSession()?.hadUser,
        system: system || undefined,
        targetInstance: target.instance,
        targetLauncher: target.launcher,
        createdAt: now,
        expiresAt: now + new Duration(this.parameters.signalTtl).toMs()
      } as any) as Promise<WorkflowSignal>
  );
}

/**
 * Deliver a just buffered signal to a wait created while it was being saved
 * @param signal - the buffered signal
 * @returns true when a wait consumed it
 * @throws Conflict when the system and the sender wait for it now: it is not kept
 */
export async function deliverBuffered(this: any, signal: WorkflowSignal): Promise<boolean> {
  const target = { instance: signal.targetInstance, launcher: signal.targetLauncher };
  return runAsSystem(async () => {
    const waits = await this.acceptedWaits(this.senderContext(signal), signal.event, signal.key, target).catch(
      async (err: any) => {
        await WorkflowSignal.ref(signal.uuid).delete();
        throw err;
      }
    );
    for (const { instance, task } of waits) {
      if (await this.consumeSignal(signal, instance, task, true)) return true;
    }
    return false;
  });
}

/**
 * Resolve a new wait with the oldest unexpired buffered signal its instance accepts
 * @param instance - the instance
 * @param task - the wait
 * @returns true when a signal was consumed
 */
export async function consumeBuffered(this: any, instance: WorkflowInstance, task: WorkflowTask): Promise<boolean> {
  // Only the senders `canSignal` accepts, and the signals that are for this instance: the others are not read
  const launcher = instance.launcher?.userId;
  const senders = [...new Set(task.allow ?? [launcher])].filter(id => id) as string[];
  const named = launcher
    ? "((targetInstance = ? AND (targetLauncher IS NULL OR targetLauncher = ?)) OR (targetInstance IS NULL AND targetLauncher = ?))"
    : "(targetInstance = ? AND targetLauncher IS NULL)";
  const names = launcher ? [instance.uuid, launcher, launcher] : [instance.uuid];
  const unnamed = "(targetInstance IS NULL AND targetLauncher IS NULL)";
  const search = (filter: string, ...values: unknown[]) =>
    WorkflowSignal.iterate(`event = ? AND key = ? AND expiresAt > ? AND ${filter}`, [
      task.event,
      task.eventKey,
      Date.now(),
      ...values
    ]);
  // Every page: the oldest signal can be in the last one
  const read = (filter: string, ...values: unknown[]): Promise<WorkflowSignal[]> =>
    collect(search(filter, ...values)) as Promise<WorkflowSignal[]>;
  const mine = (own: boolean) => `(${named}${own ? ` OR ${unnamed}` : ""})`;
  const system = !!instance.launcher?.system;
  const tried = new Set<string>();
  for (;;) {
    const pages = await Promise.all([
      read(`system = TRUE AND ${mine(system)}`, ...names),
      ...senders.map(id => read(`senderId = ? AND ${mine(system || id === launcher)}`, id, ...names))
    ]);
    const signals = pages.flat().filter(({ uuid }) => !tried.has(uuid));
    if (!signals.length) break;
    for (const signal of signals.sort((a, b) => a.createdAt - b.createdAt)) {
      // Advanced by the caller (advance)
      if (await this.consumeSignal(signal, instance, task, false)) return true;
      // Consumed by another instance: ask again once these are tried
      tried.add(signal.uuid);
    }
  }
  if (!system) {
    const others = senders.filter(id => id !== launcher);
    const accepted = ["system = TRUE", ...others.map(() => "senderId = ?")].join(" OR ");
    for await (const _signal of search(`${unnamed} AND (${accepted}) LIMIT 1`, ...others)) {
      this.log(
        "WARN",
        `The signal ${task.event}/${task.eventKey} sent before is not given to the instance ${instance.uuid}: it names neither its launcher nor the instance`
      );
      break;
    }
  }
  return false;
}

/**
 * The sender of a buffered signal
 * @param signal - the buffered signal
 * @returns its context
 */
export function senderContext(this: any, signal: WorkflowSignal): OperationContext {
  return signal.system
    ? useSystem()
    : this.launcherContext(
        { userId: signal.senderId, identId: signal.senderIdent, hadUser: signal.senderHadUser },
        null
      );
}

/**
 * Consume a buffered signal for a wait: its sender is checked now, against this instance
 * @param signal - the buffered signal
 * @param instance - the instance waiting
 * @param task - the wait
 * @param advance - advance the instance once the payload is journaled
 * @returns true when consumed and delivered
 */
export async function consumeSignal(
  this: any,
  signal: WorkflowSignal,
  instance: WorkflowInstance,
  task: WorkflowTask,
  advance: boolean
): Promise<boolean> {
  if (signal.expiresAt <= Date.now()) return false;
  const target = { instance: signal.targetInstance, launcher: signal.targetLauncher };
  if (!isReached(instance, target, signal.senderId)) return false;
  const sender = this.senderContext(signal);
  if (!(await this.canSignal(sender, instance, task))) return false;
  if (!signal.system && (await isUserGone(sender.getSession()))) return false;
  try {
    // Consumed once: a concurrent consumer fails the condition
    await WorkflowSignal.ref(signal.uuid).delete("expiresAt" as any, signal.expiresAt as any);
  } catch {
    return false;
  }
  if (await this.resolveWait(task, signal.payload, advance)) return true;
  // The wait timed out or another signal resolved it first: the signal stays buffered
  const { uuid, event, key, payload, senderId, senderIdent, senderHadUser, system, createdAt, expiresAt } = signal;
  const { targetInstance, targetLauncher } = signal;
  await WorkflowSignal.create({
    uuid,
    event,
    key,
    payload,
    senderId,
    senderIdent,
    senderHadUser,
    system,
    targetInstance,
    targetLauncher,
    createdAt,
    expiresAt
  } as any);
  return false;
}

/**
 * Resolve a wait with a payload: claimed like a task, so it resolves once
 * @param task - the wait
 * @param payload - its result
 * @param advance - advance the instance once the payload is journaled
 * @returns false when the wait was already resolved or timed out
 */
export async function resolveWait(
  this: any,
  task: WorkflowTask,
  payload: any,
  advance: boolean = true
): Promise<boolean> {
  if (!(await this.claim(task, { signaled: true, output: payload }))) return false;
  await this.execute(task, advance);
  return true;
}

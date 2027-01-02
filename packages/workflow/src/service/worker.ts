import {
  callOperation,
  isUserGone,
  runAsSystem,
  Session,
  SimpleOperationContext,
  useSystem,
  WebdaError,
  type OperationContext
} from "@webda/core";
import { Duration } from "@webda/utils";
import { randomUUID } from "node:crypto";
import { BUILTINS, type FlowError, type JournalEntry } from "../graph.js";
import { WorkflowInstance, type WorkflowLauncher } from "../models/workflowinstance.model.js";
import { WorkflowSignal } from "../models/workflowsignal.model.js";
import { WorkflowTask } from "../models/workflowtask.model.js";
import { DROPPED, isActive, NOT_RETRYABLE_STATUS, TaskError, taskUuid } from "./types.js";

/**
 * Start the worker loop
 */
export function startWorker(this: any): void {
  if (this.timer) return;
  this.timer = setInterval(() => this.poll(), this.parameters.pollInterval);
  this.timer.unref?.();
}

/**
 * One iteration of the worker loop: claim due tasks and run them in the background
 * @returns the poll in progress, it ends when the tasks are claimed and started
 */
export function poll(this: any): Promise<void> {
  if (this.pollPromise) return this.pollPromise;
  if (this.stopping) return Promise.resolve();
  this.pollPromise = this.claimDue()
    .then((tasks: WorkflowTask[]) => {
      for (const task of tasks) {
        const execution = this.execute(task)
          .catch((err: any) => this.log("ERROR", "Workflow task failed", task.uuid, err))
          .finally(() => this.executions.delete(execution));
        this.executions.add(execution);
      }
    })
    .then(() => this.maybeSweep())
    .catch((err: any) => this.log("ERROR", "Workflow poll failed", err))
    .finally(() => {
      this.pollPromise = undefined;
    });
  return this.pollPromise;
}

/**
 * Run the recovery sweep when `sweepInterval` passed since the last one
 */
export async function maybeSweep(this: any): Promise<void> {
  if (this.stopping || Date.now() - this.lastSweep < this.parameters.sweepInterval) return;
  this.lastSweep = Date.now();
  await this.sweep();
}

/**
 * Replay the stranded instances: active, not updated for `sweepInterval`, without a PENDING or RUNNING task
 *
 * A crash between two steps leaves such an instance: replay is idempotent, and the revision CAS of
 * {@link advance} guards against a concurrent writer.
 * @returns the number of instances replayed
 */
export async function sweep(this: any): Promise<number> {
  return runAsSystem(async () => {
    const before = Date.now() - this.parameters.sweepInterval;
    let count = 0;
    for (const status of ["RUNNING", "WAITING"]) {
      const { results } = await WorkflowInstance.query(`status = ? AND updatedAt < ? LIMIT 100`, [status, before]);
      for (const instance of results as WorkflowInstance[]) {
        const live = (
          await WorkflowTask.query(
            `instance = ? AND (status = 'PENDING' OR status = 'RUNNING' OR status = 'WAITING_EVENT' OR status = 'WAITING_CHILD') LIMIT 1`,
            [instance.uuid]
          )
        ).results;
        if (live.length) continue;
        await this.advance(instance.uuid);
        count++;
      }
    }
    // Buffered signals nobody consumed in time
    const expired = (await WorkflowSignal.query(`expiresAt <= ? LIMIT 100`, [Date.now()])).results;
    for (const signal of expired) {
      await WorkflowSignal.ref(signal.uuid)
        .delete()
        .catch(() => {});
    }
    return count;
  });
}

/**
 * One poll: claim the due tasks and run them
 * @returns the number of tasks claimed
 */
export async function tick(this: any): Promise<number> {
  const tasks = await this.claimDue();
  await Promise.all(tasks.map((task: WorkflowTask) => this.execute(task)));
  return tasks.length;
}

/**
 * Claim the due tasks, up to the free slots of this replica
 *
 * The PENDING tasks due now, and the RUNNING ones whose lease expired (their worker crashed)
 * @returns the tasks claimed
 */
export async function claimDue(this: any): Promise<WorkflowTask[]> {
  const slots = this.parameters.concurrency - this.running.size;
  if (slots <= 0) return [];
  return runAsSystem(async () => {
    const now = Date.now();
    const candidates = [
      ...(await WorkflowTask.query(`status = 'PENDING' AND runAt <= ${now} LIMIT ${slots}`)).results,
      ...(await WorkflowTask.query(`status = 'RUNNING' AND leaseUntil < ${now} LIMIT ${slots}`)).results,
      // Waits whose timeout passed
      ...(await WorkflowTask.query(`status = 'WAITING_EVENT' AND runAt <= ${now} LIMIT ${slots}`)).results
    ] as WorkflowTask[];
    const claimed: WorkflowTask[] = [];
    for (const task of candidates) {
      if (claimed.length >= slots || this.stopping) break;
      if (await this.claim(task)) {
        claimed.push(task);
      }
    }
    return claimed;
  });
}

/**
 * Claim a task with a lease: a conditional patch on its `leaseUntil`
 *
 * Reclaiming an expired lease counts as a new attempt.
 * @param task - the task, as queried
 * @param extra - other fields to set with the claim
 * @returns true when this worker holds the task
 */
export async function claim(this: any, task: WorkflowTask, extra: Partial<WorkflowTask> = {}): Promise<boolean> {
  const now = Date.now();
  const patch: Partial<WorkflowTask> = {
    ...extra,
    status: "RUNNING",
    owner: this.workerId,
    leaseUntil: now + this.parameters.leaseDuration,
    startedAt: now
  };
  const reclaim = task.status === "RUNNING";
  if (reclaim) {
    patch.attempt = task.attempt + 1;
  }
  const previous = task.leaseUntil;
  try {
    await WorkflowTask.ref(task.uuid).patch(patch as any, "leaseUntil", previous);
  } catch (err) {
    const current = (await WorkflowTask.ref(task.uuid).get()) as WorkflowTask;
    if (current && current.leaseUntil === previous) throw err;
    // Another worker has it
    return false;
  }
  Object.assign(task, patch);
  // A crash recovery gets one more attempt than the retries: past it the task keeps killing its workers
  if (reclaim && task.attempt - 1 > (task.options?.retries ?? 0) + 1) {
    this.crashed.add(task);
  }
  return true;
}

/**
 * Run a claimed task, write its outcome and advance its instance
 *
 * Every write of the attempt is conditional on the lease this worker holds: an attempt whose lease was lost (its
 * worker was too slow and another one reclaimed it) drops its outcome.
 * @param task - the task
 * @param advance - advance the instance after the outcome is journaled
 */
export async function execute(this: any, task: WorkflowTask, advance: boolean = true): Promise<void> {
  const instance = await runAsSystem(() => WorkflowInstance.ref(task.instance).get() as Promise<WorkflowInstance>);
  if (!isActive(instance) || instance.journal?.[task.key]) {
    // Cancelled, or its outcome is already journaled (a crash before the row was finished): never run it again
    await this.finishTask(task, { status: "CANCELLED" });
    return;
  }
  const controller = new AbortController();
  this.running.set(task.uuid, { task, controller });
  const renew = setInterval(() => this.renewLease(task), Math.max(this.parameters.leaseDuration / 2, 1));
  renew.unref?.();
  let entry: JournalEntry;
  let retryable = false;
  try {
    if (this.crashed.has(task)) {
      throw new TaskError("Crashed", `${task.operation} was abandoned by its worker ${task.attempt - 1} times`, false);
    }
    if (task.signaled) {
      // Resolved by a signal or a child: the outcome is on the row
      entry = task.error ? { error: task.error } : { result: task.output };
    } else {
      entry = { result: await this.runTask(task, instance, controller) };
    }
  } catch (err) {
    const error = this.toFlowError(err, task.operation);
    if (task.options?.useSystem) error.system = true;
    retryable =
      !(err instanceof TaskError && !err.retryable) && !Object.values(NOT_RETRYABLE_STATUS).includes(error.code);
    entry = { error };
  } finally {
    clearInterval(renew);
    this.running.delete(task.uuid);
  }
  if (controller.signal.reason === DROPPED || !(await this.holdsLease(task))) {
    this.log("DEBUG", "Workflow task attempt dropped", task.uuid);
    return;
  }
  if ("error" in entry) {
    const retries = task.options?.retries ?? 0;
    if (retryable && task.attempt <= retries) {
      await this.scheduleRetry(task);
      await this.finishTask(task, { status: "ERROR", error: entry.error });
      return;
    }
  }
  if (await this.writeJournal(task.instance, task.key, entry)) {
    await this.finishTask(
      task,
      "error" in entry ? { status: "ERROR", error: entry.error } : { status: "SUCCESS", output: entry.result }
    );
  } else {
    // Too large for the instance, or the instance ended meanwhile: the outcome is not stored on the row either
    await this.finishTask(task, { status: "CANCELLED" });
  }
  if (advance) {
    await this.advance(task.instance);
  }
}

/**
 * Conditional patch of a task row on the lease this worker holds
 * @param task - the task, with the lease this worker holds
 * @param data - the changes
 * @returns false when another worker holds the lease now
 */
export async function patchLeased(this: any, task: WorkflowTask, data: Partial<WorkflowTask>): Promise<boolean> {
  return runAsSystem(async () => {
    try {
      await WorkflowTask.ref(task.uuid).patch(data as any, "leaseUntil", task.leaseUntil);
    } catch (err) {
      const current = (await WorkflowTask.ref(task.uuid).get()) as WorkflowTask;
      if (current && current.leaseUntil === task.leaseUntil) throw err;
      return false;
    }
    Object.assign(task, data);
    return true;
  });
}

/**
 * Check this worker still holds the lease of a task, and extend it
 * @param task - the task
 * @returns false when the lease was lost
 */
export function holdsLease(this: any, task: WorkflowTask): Promise<boolean> {
  return this.patchLeased(task, { leaseUntil: Date.now() + this.parameters.leaseDuration });
}

/**
 * Extend the lease of a running task, abort the attempt when the lease was lost
 * @param task - the task
 */
export async function renewLease(this: any, task: WorkflowTask): Promise<void> {
  let held = false;
  try {
    held = await this.holdsLease(task);
  } catch (err) {
    this.log("WARN", "Cannot renew the lease of workflow task", task.uuid, err);
  }
  if (!held) {
    this.running.get(task.uuid)?.controller.abort(DROPPED);
  }
}

/**
 * Record the end of an attempt, if this worker still holds its lease
 *
 * `leaseUntil` becomes the end time, never 0: a worker that queried the task before cannot claim it again.
 * @param task - the task
 * @param data - status and outcome
 * @returns false when the lease was lost
 */
export function finishTask(this: any, task: WorkflowTask, data: Partial<WorkflowTask>): Promise<boolean> {
  const endedAt = Date.now();
  return this.patchLeased(task, { ...data, endedAt, leaseUntil: endedAt });
}

/**
 * Create the next attempt of a failed task, after the backoff delay
 * @param task - the failed attempt
 */
export async function scheduleRetry(this: any, task: WorkflowTask): Promise<void> {
  const delay = new Duration(task.options?.delay ?? "1s").toMs();
  const factor = (task.options?.backoff ?? "exponential") === "exponential" ? 2 ** (task.attempt - 1) : 1;
  await this.createTask(
    task.instance,
    { key: task.key, operation: task.operation, input: task.input, options: task.options },
    task.launcherId,
    Date.now() + delay * factor,
    task.attempt + 1
  );
}

/**
 * Run the operation (or built-in) of a task
 * @param task - the task
 * @param instance - its instance
 * @param controller - aborted on timeout
 * @returns the result
 */
export async function runTask(
  this: any,
  task: WorkflowTask,
  instance: WorkflowInstance,
  controller: AbortController
): Promise<any> {
  switch (task.operation) {
    case BUILTINS.DateNow:
      return Date.now();
    case BUILTINS.RandomNumber:
      return Math.random();
    case BUILTINS.RandomUuid:
      return randomUUID();
    case BUILTINS.Sleep:
      // The timer is the runAt of the task
      return null;
    case BUILTINS.WaitForEvent:
      throw new TaskError("Timeout", `No ${task.event} event for ${task.eventKey} before the timeout`, false);
    case BUILTINS.Start: {
      const def = this.resolveFlow(task.input?.flow);
      if (!def) {
        throw new TaskError("NotFound", `Unknown flow ${task.input?.flow}`, false);
      }
      const input = task.input?.input ?? {};
      const launcher = await this.childLauncher(def, instance.launcher, input);
      // The same uuid for every attempt: a child started twice is created once
      const uuid = taskUuid(task.uuid, "start", 1);
      if (!(await runAsSystem(() => WorkflowInstance.ref(uuid).exists()))) {
        const tree = await this.placeInTree(instance, false);
        await runAsSystem(() => this.createInstance(def, input, launcher, { uuid, tree }));
      }
      return { uuid };
    }
  }
  if (this.resolveFlow(task.operation)) {
    throw new TaskError("InvalidTask", `Child flow ${task.operation} runs as a WAITING_CHILD task`, false);
  }
  const options = task.options;
  if (options.useSystem && instance.definition?.source === "stored" && !this.parameters.allowStoredSystem) {
    throw new TaskError("SystemNotAllowed", "A stored workflow cannot run a task as the system", false);
  }
  const ctx =
    options.useSystem || instance.launcher?.system
      ? useSystem(task.input ?? null)
      : this.launcherContext(instance.launcher, task.input);
  await this.checkLauncher(ctx);
  ctx.setExtension("abortSignal", controller.signal);
  await ctx.init();
  const call = callOperation(ctx, task.operation);
  if (options.timeout) {
    const timeoutMs = new Duration(options.timeout).toMs();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new TaskError("Timeout", `${task.operation} timed out after ${options.timeout}`));
      }, timeoutMs);
    });
    // An attempt still running after its timeout is ignored
    call.catch(() => {});
    try {
      await Promise.race([call, timeout]);
    } finally {
      clearTimeout(timer);
    }
  } else {
    await call;
  }
  const output = ctx.getOutput();
  if (!output) return null;
  try {
    return JSON.parse(output);
  } catch {
    // A string result is written as is
    return output;
  }
}

/**
 * Refuse to run as a user deleted since the launch
 * @param ctx - context of the launcher
 * @throws TaskError Forbidden, not retried, when the user is gone
 */
export async function checkLauncher(this: any, ctx: OperationContext): Promise<void> {
  const session = ctx.getSession();
  if (session && (await isUserGone(session))) {
    throw new TaskError("Forbidden", "The user of the workflow does not exist anymore", false);
  }
}

/**
 * Build the context of the launcher: the session is rebuilt from the user id, so the permissions are fresh
 * @param launcher - the launcher
 * @param input - the operation input
 * @returns the context
 */
export function launcherContext(this: any, launcher: WorkflowLauncher, input: any): SimpleOperationContext {
  const ctx = new SimpleOperationContext();
  ctx.setExtension("transport", "workflow");
  const session = new Session();
  if (launcher?.userId) {
    session.login(launcher.userId, launcher.identId ?? "");
    // Rebuilt, maybe long after the launch: not a login
    delete session.authAt;
    session.hadUser = launcher.hadUser;
  }
  session.scopes = launcher.scopes;
  session.clientId = launcher.clientId;
  ctx.setSession(session);
  ctx.setInput(Buffer.from(JSON.stringify(input ?? null)));
  return ctx;
}

/**
 * Convert an error to the data the flow sees
 * @param err - the error
 * @param operation - the operation of the task
 * @returns the flow error
 */
export function toFlowError(this: any, err: any, operation: string): FlowError {
  let code: string;
  const status = WebdaError.getErrorStatus(err) ?? 500;
  if (err instanceof TaskError) {
    code = err.code;
  } else if (NOT_RETRYABLE_STATUS[status]) {
    code = NOT_RETRYABLE_STATUS[status];
  } else if (err instanceof WebdaError.HttpError) {
    code = err.constructor.name;
  } else {
    code = typeof err?.code === "string" && err.code ? err.code : err?.name || "Error";
  }
  return { code, message: String(err?.message ?? err), operation };
}

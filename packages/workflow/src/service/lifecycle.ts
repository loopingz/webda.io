import { runAsSystem, useContext, WebdaError, type OperationContext } from "@webda/core";
import { collect } from "@webda/models";
import { Duration } from "@webda/utils";
import { BUILTINS, sameError, type FlowDefinition, type FlowError, type JournalEntry } from "../graph.js";
import { keysOf, run, statementIdOf, type RunResult, type ScheduledTask } from "../interpreter.js";
import { isSystemError, WorkflowInstance, type WorkflowLauncher } from "../models/workflowinstance.model.js";
import { WorkflowTask } from "../models/workflowtask.model.js";
import {
  DROPPED,
  isActive,
  jsonSize,
  LIVE_TASK,
  NO_TIMEOUT,
  TaskError,
  taskUuid,
  type TreePlace,
  WAITING_OPERATIONS
} from "./types.js";

/**
 * Launch the flow of the current operation, as the caller
 * @param args - the flow parameters, in order
 * @returns the instance uuid
 */
export async function launch(this: any, ...args: any[]): Promise<{ uuid: string }> {
  const context = useContext<OperationContext>();
  const flowId = context.getExtension<{ flowId?: string }>("operationContext")?.flowId;
  const def = flowId ? this.flows.get(flowId) : undefined;
  if (!def) {
    throw new WebdaError.NotFound(`Unknown flow ${flowId}`);
  }
  const input: Record<string, any> = {};
  def.params.forEach((name: string, i: number) => {
    if (args[i] !== undefined) input[name] = args[i];
  });
  const size = jsonSize(input);
  if (size > this.parameters.maxContextSize) {
    throw new WebdaError.BadRequest(`The input of ${flowId} is ${size} bytes, over ${this.parameters.maxContextSize}`);
  }
  // A stored workflow never runs as the system: a cron tick runs it as the user who saved it last
  const session = context.getSession();
  const launcher = this.instanceLauncher(
    def,
    context.isGlobalContext()
      ? { system: true }
      : {
          userId: context.getCurrentUserId() || undefined,
          identId: session.identUsed,
          application: session.application?.principal,
          hadUser: session.hadUser,
          scopes: session.scopes,
          clientId: session.clientId
        }
  );
  const instance = await runAsSystem(() => this.createInstance(def, input, launcher));
  return { uuid: instance.uuid };
}

/**
 * Create an instance and run it to its first tasks
 * @param def - the flow definition, pinned in the instance
 * @param input - the flow input
 * @param launcher - the identity of the steps
 * @param options - the parent of an awaited child, a fixed uuid (created once), the place of a child in its tree
 * @param options.parent - parent instance and task key
 * @param options.parent.instance - parent instance uuid
 * @param options.parent.key - task key in the parent
 * @param options.uuid - uuid of the instance: an existing one is not created again
 * @param options.tree - place of a child flow in its tree
 * @returns the instance
 */
export async function createInstance(
  this: any,
  def: FlowDefinition,
  input: Record<string, any>,
  launcher: WorkflowLauncher,
  options: { parent?: { instance: string; key: string }; uuid?: string; tree?: TreePlace } = {}
): Promise<WorkflowInstance> {
  const now = Date.now();
  if (options.uuid && (await WorkflowInstance.ref(options.uuid).exists())) {
    return (await WorkflowInstance.ref(options.uuid).get()) as WorkflowInstance;
  }
  const instance = await WorkflowInstance.create({
    ...(options.uuid ? { uuid: options.uuid } : {}),
    ...(options.parent ? { parent: options.parent } : {}),
    ...options.tree,
    flowId: def.id,
    version: def.version,
    definition: def,
    input,
    journal: {},
    status: "RUNNING",
    launcher: JSON.parse(JSON.stringify(launcher)),
    revision: 0,
    createdAt: now,
    updatedAt: now
  } as any);
  await this.advance(instance.uuid);
  return instance;
}

/**
 * Count the child flows of a launch that are not finished
 * @param root - uuid of its first instance
 * @param max - stop there
 * @returns their number, at most `max`
 */
export async function countActive(this: any, root: string, max: number): Promise<number> {
  const query = "root = ? AND (status = 'RUNNING' OR status = 'WAITING')";
  try {
    return (await WorkflowInstance.count(query, [root], { max })).value;
  } catch (err) {
    if ((err as any)?.code !== "AGGREGATION_NOT_NATIVE") throw err;
  }
  // The store has no count and is configured not to replace it: the limit still has to hold
  let count = 0;
  for await (const _instance of WorkflowInstance.iterate(query, [root])) {
    if (++count >= max) break;
  }
  return count;
}

/**
 * Take a place for a new child flow in the tree of its parent
 *
 * The limit is on the active instances counted in the store: nothing has to be kept right when one ends, fails, is cancelled or
 * resumes. Steps that run at the same time do not see the child of each other, and can go over the limit by as many.
 * @param parent - the instance awaiting or starting the child
 * @param awaited - whether the parent waits for the child
 * @returns the place of the child
 * @throws TaskError TreeLimit when the tree is too deep or has too many flows running
 */
export async function placeInTree(this: any, parent: WorkflowInstance, awaited: boolean): Promise<TreePlace> {
  const { maxDepth, maxDescendants } = this.parameters;
  const depth = awaited ? (parent.depth ?? 0) + 1 : 0;
  if (depth > maxDepth) {
    throw new TaskError("TreeLimit", `Over ${maxDepth} levels of flows wait for each other`, false);
  }
  const root = parent.root ?? parent.uuid;
  const full = await runAsSystem(async () => {
    const ref = WorkflowInstance.ref(root);
    if (await ref.exists()) {
      // Never less than the unfinished ones: the store is only scanned once this many have been launched
      await ref.incrementAttribute("descendants" as any);
      const { descendants } = (await ref.get()) as WorkflowInstance;
      if (descendants! <= maxDescendants) return false;
    }
    return (await this.countActive(root, maxDescendants)) >= maxDescendants;
  });
  if (full) {
    throw new TaskError("TreeLimit", `A launch has ${maxDescendants} child flows that are not finished`, false);
  }
  return { root, depth };
}

/**
 * Write a task outcome to the instance journal: a conditional patch on `revision`, retried on conflict
 *
 * The first outcome of a key wins. A journal over `maxContextSize` fails the instance.
 * @param instanceId - the instance uuid
 * @param key - the task key
 * @param entry - the outcome
 * @returns true when the outcome is in the journal
 */
export async function writeJournal(this: any, instanceId: string, key: string, entry: JournalEntry): Promise<boolean> {
  return runAsSystem(async () => {
    for (;;) {
      const instance = (await WorkflowInstance.ref(instanceId).get()) as WorkflowInstance;
      if (!isActive(instance)) return false;
      if (instance.journal?.[key]) return true;
      const journal = { ...instance.journal, [key]: { ...entry, at: Date.now(), seq: instance.revision + 1 } };
      const error = this.tooLarge(instance, jsonSize(journal) + jsonSize(instance.input));
      if (error) {
        if (await this.patchInstance(instance, { status: "ERROR", error })) {
          await this.deliverToParent(instance.uuid);
          return false;
        }
        continue;
      }
      if (await this.patchInstance(instance, { journal })) return true;
    }
  });
}

/**
 * Check a size against `maxContextSize`
 * @param instance - the instance
 * @param size - the size of what is to be stored (bytes)
 * @returns the error ending the instance, undefined when the size is accepted
 */
export function tooLarge(this: any, instance: WorkflowInstance, size: number): FlowError | undefined {
  if (size <= this.parameters.maxContextSize) return undefined;
  return {
    code: "ContextTooLarge",
    message: `The context of the workflow is ${size} bytes, over ${this.parameters.maxContextSize}`,
    operation: instance.flowId
  };
}

/**
 * How an instance ends after a replay, as it is stored
 * @param instance - the instance
 * @param res - the result of the replay
 * @returns the changes of the instance, undefined when it goes on
 */
export function outcomeOf(
  this: any,
  instance: WorkflowInstance,
  res: RunResult
): Partial<WorkflowInstance> | undefined {
  let end: Partial<WorkflowInstance> | undefined;
  let size: number;
  if (res.status === "pending") {
    size = Math.max(0, ...res.schedule.map(({ input }) => jsonSize(input)));
  } else {
    end = res.status === "done" ? { status: "SUCCESS", output: res.output } : { status: "ERROR", error: res.error };
    size = jsonSize(instance.input) + jsonSize(instance.journal) + jsonSize(end.output ?? end.error);
  }
  const error = this.tooLarge(instance, size);
  return error ? { status: "ERROR", error } : end;
}

/**
 * Patch an instance if its revision did not change
 * @param instance - the instance as read
 * @param data - the changes
 * @returns false when another writer changed it first
 */
export async function patchInstance(
  this: any,
  instance: WorkflowInstance,
  data: Partial<WorkflowInstance>
): Promise<boolean> {
  try {
    await WorkflowInstance.ref(instance.uuid).patch(
      { ...data, revision: instance.revision + 1, updatedAt: Date.now() } as any,
      "revision",
      instance.revision
    );
    return true;
  } catch (err) {
    const current = (await WorkflowInstance.ref(instance.uuid).get()) as WorkflowInstance;
    if (current?.revision === instance.revision) throw err;
    return false;
  }
}

/**
 * Replay an instance and act on the result: finish it, or create its missing tasks
 * @param instanceId - the instance uuid
 */
export async function advance(this: any, instanceId: string): Promise<void> {
  await runAsSystem(async () => {
    for (;;) {
      const instance = (await WorkflowInstance.ref(instanceId).get()) as WorkflowInstance;
      if (!isActive(instance)) return;
      const res = run(instance.definition as FlowDefinition, instance.input, instance.journal, {
        maxSteps: this.parameters.maxSteps,
        maxSize: this.parameters.maxContextSize
      });
      const end = this.outcomeOf(instance, res);
      if (end) {
        if (await this.patchInstance(instance, end)) {
          await this.deliverToParent(instanceId);
          return;
        }
        continue;
      }
      let resolved = false;
      const { schedule } = res as Extract<RunResult, { status: "pending" }>;
      for (const scheduled of schedule) {
        resolved = (await this.scheduleTask(instance, scheduled)) || resolved;
      }
      // A buffered signal resolved a new wait: replay again
      if (resolved) continue;
      const status = schedule.every(t => WAITING_OPERATIONS.includes(t.operation) || this.resolveFlow(t.operation))
        ? "WAITING"
        : "RUNNING";
      if (status === instance.status || (await this.patchInstance(instance, { status }))) return;
    }
  });
}

/**
 * Create the task of a scheduled key, unless a PENDING or RUNNING one exists
 * @param instance - the instance
 * @param scheduled - the task to run
 * @returns true when the task was resolved at once (a buffered signal): the journal changed
 */
export async function scheduleTask(this: any, instance: WorkflowInstance, scheduled: ScheduledTask): Promise<boolean> {
  const existing = await collect(WorkflowTask.iterate(`instance = ? AND key = ?`, [instance.uuid, scheduled.key]));
  // A SUCCESS row is journaled before it is finished: the replay read the instance before it
  if (existing.some(t => LIVE_TASK.includes(t.status) || t.status === "SUCCESS")) return false;
  const now = Date.now();
  let runAt = now;
  let extra: Partial<WorkflowTask> = {};
  if (scheduled.operation === BUILTINS.Sleep) {
    runAt = this.sleepUntil(scheduled.input, runAt);
  } else if (this.resolveFlow(scheduled.operation)) {
    return this.scheduleChild(instance, scheduled, existing.length + 1);
  } else if (scheduled.operation === BUILTINS.WaitForEvent) {
    const input = scheduled.input ?? {};
    extra = {
      status: "WAITING_EVENT",
      event: String(input.name),
      eventKey: String(input.key),
      // A list that is empty, missing or not a list leaves the wait to the system: it never opens it to the launcher
      allow: Object.hasOwn(Object(input), "allow")
        ? (Array.isArray(input.allow) ? input.allow : []).filter((id: any) => id).map(String)
        : undefined
    };
    runAt = input.timeout ? this.sleepUntil({ duration: input.timeout }, now) : NO_TIMEOUT;
  }
  const task = await this.createTask(
    instance.uuid,
    scheduled,
    instance.launcher?.userId,
    runAt,
    1,
    existing.length + 1,
    extra
  );
  return task?.status === "WAITING_EVENT" ? this.consumeBuffered(instance, task) : false;
}

/**
 * Start an awaited child flow: the task waits for the child instance, which runs as the same launcher
 * @param instance - the parent instance
 * @param scheduled - the task, its operation is a flow id
 * @param index - row index of the key
 * @returns true when the child finished at once: the parent journal changed
 */
export async function scheduleChild(
  this: any,
  instance: WorkflowInstance,
  scheduled: ScheduledTask,
  index: number
): Promise<boolean> {
  const def = this.resolveFlow(scheduled.operation)!;
  // Created with the row: a worker resuming after a crash finds the same child
  const child = taskUuid(instance.uuid, `${scheduled.key}#child`, index);
  let launcher: WorkflowLauncher;
  let tree: TreePlace;
  let refused: TaskError | undefined;
  // Before the row: when the store fails, the sweep replays the instance and tries again
  try {
    launcher = await this.childLauncher(def, instance.launcher, scheduled.input ?? {});
    tree = await this.placeInTree(instance, true);
  } catch (err) {
    if (!(err instanceof TaskError)) throw err;
    refused = err;
  }
  const task = await this.createTask(instance.uuid, scheduled, instance.launcher?.userId, NO_TIMEOUT, 1, index, {
    status: "WAITING_CHILD",
    child
  });
  if (!task) return false;
  if (refused) {
    // Refused: the task fails like any task, the flow can catch it
    if (await this.claim(task, { signaled: true, error: this.toFlowError(refused, scheduled.operation) })) {
      await this.execute(task, false);
      return true;
    }
    return false;
  }
  await this.createInstance(def, scheduled.input ?? {}, launcher!, {
    parent: { instance: instance.uuid, key: scheduled.key },
    uuid: child,
    tree: tree!
  });
  return ((await WorkflowTask.ref(task.uuid).get()) as WorkflowTask).status !== "WAITING_CHILD";
}

/**
 * Journal the end of a child into its parent: its output, its error, or `Cancelled`
 * @param childId - the child instance uuid
 */
export async function deliverToParent(this: any, childId: string): Promise<void> {
  await runAsSystem(async () => {
    const child = (await WorkflowInstance.ref(childId).get()) as WorkflowInstance;
    if (!child?.parent || isActive(child)) return;
    const rows = await collect(
      WorkflowTask.iterate(`instance = ? AND key = ? AND status = 'WAITING_CHILD'`, [
        child.parent.instance,
        child.parent.key
      ])
    );
    const row = rows.find(r => r.child === child.uuid) as WorkflowTask | undefined;
    if (!row) return;
    const outcome: Partial<WorkflowTask> =
      child.status === "SUCCESS"
        ? { signaled: true, output: child.output }
        : {
            signaled: true,
            error: {
              ...(child.error ?? {
                code: "Cancelled",
                message: "The child flow was cancelled",
                operation: child.flowId
              }),
              system: isSystemError(child)
            }
          };
    if (await this.claim(row, outcome)) {
      await this.execute(row);
    }
  });
}

/**
 * Cancel an instance, its live tasks and the children it waits on
 * @param uuid - the instance uuid
 */
export async function cancelInstance(this: any, uuid: string): Promise<void> {
  await runAsSystem(async () => {
    if (!(await this.cancelTree(uuid))) {
      throw new WebdaError.BadRequest("cancel: the instance is not running");
    }
  });
}

/**
 * Cancel an instance and, recursively, the children it waits on
 * @param uuid - the instance uuid
 * @returns false when the instance was not running
 */
export async function cancelTree(this: any, uuid: string): Promise<boolean> {
  for (;;) {
    const instance = (await WorkflowInstance.ref(uuid).get()) as WorkflowInstance;
    if (!isActive(instance)) return false;
    if (await this.patchInstance(instance, { status: "CANCELLED" })) break;
  }
  // Listed before the first change: a page is not read among rows being updated
  for (const row of (await collect(WorkflowTask.iterate(`instance = ?`, [uuid]))) as WorkflowTask[]) {
    if (!LIVE_TASK.includes(row.status)) continue;
    // A local attempt stops now, a remote one loses its lease and drops its outcome
    this.running.get(row.uuid)?.controller.abort(DROPPED);
    await this.supersede(row);
    if (row.status === "WAITING_CHILD" && row.child) {
      await this.cancelTree(row.child);
    }
  }
  // A child cancelled on its own throws Cancelled in its parent
  await this.deliverToParent(uuid);
  return true;
}

/**
 * Mark a task row CANCELLED, conditionally on its lease: whoever holds it can no longer write its outcome
 * @param row - the task row, as read
 */
export async function supersede(this: any, row: WorkflowTask): Promise<void> {
  const status = row.status;
  for (let current: WorkflowTask = row; current.status !== "CANCELLED";) {
    const now = Date.now();
    if (await this.patchLeased(current, { status: "CANCELLED", endedAt: now, leaseUntil: now })) break;
    current = (await WorkflowTask.ref(row.uuid).get()) as WorkflowTask;
  }
  // Keep the status seen by the caller
  row.status = status;
}

/**
 * Restart a failed instance: drop the outcome that failed it and every outcome journaled after it, then replay
 * @param uuid - the instance uuid
 */
export async function retryInstance(this: any, uuid: string): Promise<void> {
  await runAsSystem(async () => {
    let kept: Record<string, JournalEntry>;
    for (;;) {
      const instance = (await WorkflowInstance.ref(uuid).get()) as WorkflowInstance;
      if (instance?.status !== "ERROR") {
        throw new WebdaError.BadRequest("retry: only a failed instance can be retried");
      }
      const order = (entry: JournalEntry) => entry.seq ?? entry.at ?? 0;
      const entries = Object.entries(instance.journal);
      const failing = entries
        .filter(([, entry]) => "error" in entry && sameError(entry.error, instance.error))
        .sort(([, a], [, b]) => order(b) - order(a))[0];
      if (!failing) {
        throw new WebdaError.BadRequest("retry: the error does not come from a task");
      }
      kept = Object.fromEntries(
        entries.filter(([key, entry]) => key !== failing[0] && order(entry) < order(failing[1]))
      );
      if (await this.patchInstance(instance, { status: "RUNNING", journal: kept, error: null as any })) break;
    }
    // Finished rows of the dropped keys would stop them from being scheduled again
    for (const row of (await collect(WorkflowTask.iterate(`instance = ?`, [uuid]))) as WorkflowTask[]) {
      if ((row.status === "SUCCESS" || row.status === "ERROR") && !kept[row.key]) {
        await this.supersede(row);
      }
    }
    await this.advance(uuid);
  });
}

/**
 * Move a running instance to another version of its flow
 *
 * Only the system chooses the version: an older one may miss a step added since, like an approval. Refused when a journaled or live task key has no statement in the target graph.
 * @param uuid - the instance uuid
 * @param version - the target version, the current one when undefined
 */
export async function migrateInstance(this: any, uuid: string, version?: string): Promise<void> {
  const system = useContext<OperationContext>().isGlobalContext();
  await runAsSystem(async () => {
    for (;;) {
      const instance = (await WorkflowInstance.ref(uuid).get()) as WorkflowInstance;
      if (!isActive(instance)) {
        throw new WebdaError.BadRequest("migrate: the instance is not running");
      }
      const current = this.resolveFlow(instance.flowId);
      if (version && !system && version !== current?.version) {
        throw new WebdaError.Forbidden("migrate: only the system may choose another version than the current one");
      }
      const target = version ? this.getFlowVersion(instance.flowId, version) : current;
      if (!target) {
        throw new WebdaError.BadRequest(`migrate: unknown version ${version ?? "(latest)"} of ${instance.flowId}`);
      }
      const ids = keysOf(target);
      const live = (await collect(WorkflowTask.iterate(`instance = ?`, [uuid])))
        .filter(row => LIVE_TASK.includes(row.status))
        .map(row => row.key);
      const missing = [...new Set([...Object.keys(instance.journal), ...live])].filter(
        key => !ids.has(statementIdOf(key))
      );
      if (missing.length) {
        throw new WebdaError.BadRequest(`migrate: ${missing.join(", ")} not in version ${target.version}`);
      }
      if (await this.patchInstance(instance, { definition: target, version: target.version })) break;
    }
    await this.advance(uuid);
  });
}

/**
 * End of a `Workflow.Sleep`
 * @param input - `{ duration?: string, until?: number }`
 * @param now - the current time
 * @returns when the timer fires
 */
export function sleepUntil(this: any, input: any, now: number): number {
  if (typeof input?.until === "number") {
    return input.until;
  }
  try {
    return now + new Duration(input?.duration ?? 0).toMs();
  } catch {
    // An invalid duration fires at once
    return now;
  }
}

/**
 * Create a task row, unless another worker created the same row first
 * @param instance - the instance uuid
 * @param scheduled - the task
 * @param launcherId - user id of the launcher
 * @param runAt - when it becomes runnable
 * @param attempt - attempt number
 * @param index - row index of the key, when known
 * @param extra - other fields of the row
 * @returns the task created, undefined when another worker created it
 */
export async function createTask(
  this: any,
  instance: string,
  scheduled: ScheduledTask,
  launcherId: string | undefined,
  runAt: number,
  attempt: number,
  index?: number,
  extra: Partial<WorkflowTask> = {}
): Promise<WorkflowTask | undefined> {
  return runAsSystem(async () => {
    index ??= (await collect(WorkflowTask.iterate(`instance = ? AND key = ?`, [instance, scheduled.key]))).length + 1;
    const uuid = taskUuid(instance, scheduled.key, index);
    try {
      return (await WorkflowTask.create({
        uuid,
        instance,
        key: scheduled.key,
        operation: scheduled.operation,
        input: scheduled.input,
        options: scheduled.options,
        attempt,
        status: "PENDING",
        runAt,
        leaseUntil: 0,
        launcherId,
        ...extra
      } as any)) as WorkflowTask;
    } catch (err) {
      if (!(await WorkflowTask.ref(uuid).exists())) throw err;
      // Created by another worker
      return undefined;
    }
  });
}

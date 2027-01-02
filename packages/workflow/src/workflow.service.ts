import { Operation, Service, ServiceParameters, SimpleOperationContext, type OperationContext } from "@webda/core";
import { settledWithin } from "@webda/utils";
import { randomUUID } from "node:crypto";
import { type FlowDefinition, type FlowDefinitionData, type FlowError, type JournalEntry } from "./graph.js";
import { MAX_FLOW_STEPS, type RunResult, type ScheduledTask } from "./interpreter.js";
import { setWorkflowControls, type WorkflowControls } from "./hooks.js";
import { WorkflowInstance, type WorkflowLauncher } from "./models/workflowinstance.model.js";
import { WorkflowTask } from "./models/workflowtask.model.js";
import { WorkflowSignal } from "./models/workflowsignal.model.js";
import { Workflow as StoredWorkflow } from "./models/workflow.model.js";
import {
  DROPPED,
  type RegisteredStoredFlow,
  type RunningAttempt,
  type SignalTarget,
  type TreePlace
} from "./service/types.js";
import * as storedFlowsMod from "./service/stored-flows.js";
import * as workerMod from "./service/worker.js";
import * as lifecycleMod from "./service/lifecycle.js";
import * as signalsMod from "./service/signals.js";

export { LAUNCH_OUTPUT_SCHEMA, NO_TIMEOUT, useAbortSignal, type SignalTarget } from "./service/types.js";

/**
 * Parameters of the {@link WorkflowService}
 */
export class WorkflowServiceParameters extends ServiceParameters {
  /**
   * Interval between two polls of the worker (ms)
   * @default 1000
   */
  pollInterval: number;
  /**
   * Maximum number of tasks running at once on this replica
   * @default 10
   */
  concurrency: number;
  /**
   * Lease of a claimed task (ms), renewed while it runs
   * @default 60000
   */
  leaseDuration: number;
  /**
   * Maximum size of what an instance stores: its input, its journal and its output or error together (bytes of JSON).
   * It also limits each value the flow computes and the input of each task
   * @default 262144
   */
  maxContextSize: number;
  /**
   * Maximum number of steps of an instance since its start: a statement, a turn of a loop, a branch
   * @default 100000
   */
  maxSteps: number;
  /**
   * Maximum number of instances that wait for each other: a flow, the child it awaits, the child of that one...
   *
   * A flow started by `Workflow.Start` is not awaited: it starts from zero.
   * @default 16
   */
  maxDepth: number;
  /**
   * Maximum number of child flows of a launch that run or wait at the same time, awaited or started, those of its child
   * flows included
   *
   * The finished ones do not count.
   * @default 1000
   */
  maxDescendants: number;
  /**
   * Run the worker loop on this replica
   * @default true
   */
  worker: boolean;
  /**
   * Allow `useSystem` tasks in stored workflows
   * @default false
   */
  allowStoredSystem: boolean;
  /**
   * How long a signal sent before any wait is kept (Duration syntax)
   * @default "1d"
   */
  signalTtl: string;
  /**
   * Interval of the recovery sweep (ms): an active instance not updated for this long and without a live task is
   * replayed
   * @default 60000
   */
  sweepInterval: number;
  /**
   * Grace period of stop() for the running attempts (ms), then they are aborted and their outcome dropped. `0` waits
   * for them without limit, as the `stopTimeout` of the application does
   * @default 30000
   */
  stopTimeout: number;
  /**
   * Flows to register
   */
  flows?: FlowDefinitionData[];
  /**
   * Maximum size of a signal payload (bytes of JSON)
   * @default 65536
   */
  maxSignalPayload: number;
  /**
   * Maximum number of unexpired buffered signals per `(event, key)` and sender: a new one past it is refused
   * @default 100
   */
  maxBufferedSignals: number;
  /**
   * Role needed to create, update or delete a stored workflow
   * @default "workflow-admin"
   */
  storedWorkflowRole: string;
  /**
   * PubSub service announcing the stored workflow changes to the other replicas
   */
  syncPubSub?: string;
  /**
   * Without `syncPubSub`, interval between two reloads of the stored workflows (ms)
   * @default 60000
   */
  syncInterval: number;

  /**
   * @override
   * @param params - the input parameters
   * @returns this
   */
  load(params: any = {}): this {
    super.load(params);
    this.maxSteps ??= MAX_FLOW_STEPS;
    return this;
  }
}

/**
 * Runs durable workflows: registers each flow as an operation, launches instances and runs their tasks
 *
 * Every replica runs the worker loop: a task is claimed with a lease (a conditional patch on `leaseUntil`), so it
 * runs on one replica at a time. Its outcome goes to the instance journal (a conditional patch on `revision`), then
 * the flow is replayed to find the next tasks.
 *
 * @WebdaModda WorkflowService
 */
export class WorkflowService<T extends WorkflowServiceParameters = WorkflowServiceParameters>
  extends Service<T>
  implements WorkflowControls
{
  /**
   * Flows registered on this service, by flow id
   */
  protected flows = new Map<string, FlowDefinition>();
  /**
   * Every version registered of each flow, for migrate
   */
  protected versions = new Map<string, Map<string, FlowDefinition>>();
  /**
   * Flows of the modules (compiled `.flow.ts`) registered by this service
   */
  protected moduleFlows = new Set<string>();
  /**
   * Worker id, the lease owner of the tasks it claims
   */
  protected workerId = randomUUID();
  /**
   * Attempts running on this replica, by task uuid
   */
  protected running = new Map<string, RunningAttempt>();
  /**
   * Tasks reclaimed after too many crashes: they fail without running
   */
  protected crashed = new WeakSet<WorkflowTask>();
  /**
   * The service is stopping: nothing more is claimed
   */
  protected stopping = false;
  /**
   * Poll in progress
   */
  protected pollPromise?: Promise<void>;
  /**
   * Last recovery sweep (ms)
   */
  protected lastSweep = 0;
  /**
   * Executions started by the worker loop
   */
  protected executions = new Set<Promise<void>>();
  /**
   * Worker loop timer
   */
  protected timer?: NodeJS.Timeout;
  /**
   * Stored workflows registered here, by workflow uuid
   */
  protected storedFlows = new Map<string, RegisteredStoredFlow>();
  /**
   * Stored workflows reload timer
   */
  protected syncTimer?: NodeJS.Timeout;
  /**
   * Subscription to the stored workflow changes
   */
  protected syncConsumer?: { cancel: () => any };

  /**
   * Stop listening to the interruptions of `syncPubSub`
   */
  protected stopMissed?: () => void;

  /**
   * @override
   */
  resolve(): this {
    super.resolve();
    // The configured service serves the WorkflowInstance actions
    setWorkflowControls(this);
    // Before the transports init: they snapshot the operations
    for (const def of this.parameters.flows ?? []) {
      this.registerFlow({ ...def, version: def.version ?? "", source: def.source ?? "code" });
    }
    this.registerModuleFlows();
    return this;
  }

  /**
   * Register the flows compiled from the `.flow.ts` files (`flows` of the modules), with their crons
   *
   * The first WorkflowService to resolve registers them; the typed calls are resolved in {@link init}, once every
   * service registered its operations.
   */
  protected registerModuleFlows(): void {
    storedFlowsMod.registerModuleFlows.call(this);
  }

  /**
   * The operation a typed call (`target: { class, method }`) runs: the operation of the configured service whose
   * instance is of that class (matched by constructor name, the class or an ancestor)
   * @param target - the target of the task
   * @param target.class - the service class name
   * @param target.method - the method name
   * @returns the operation id, or why there is none: no service (missing) or several (ambiguous)
   */
  resolveTarget(target: { class: string; method: string }): {
    operation?: string;
    missing?: string;
    ambiguous?: string;
  } {
    return storedFlowsMod.resolveTarget.call(this, target);
  }

  /**
   * Resolve the typed calls of a flow body in place
   * @param body - the statements
   * @returns the problems, by statement id
   */
  protected resolveTargets(body: any[]): { missing: string[]; ambiguous: string[] } {
    return storedFlowsMod.resolveTargets.call(this, body);
  }

  /**
   * Point every typed call of the compiled flows at the operation of the configured service of its class
   *
   * A flow whose service is not configured (a packaged unit without it) is removed with its crons; a call that several
   * services serve, or a flow whose operation was taken over, stops the startup.
   * @throws FatalInitError on an ambiguous call, or a flow id taken by another operation
   */
  protected resolveModuleTargets(): void {
    storedFlowsMod.resolveModuleTargets.call(this);
  }

  /**
   * Remove a module flow: its operation and its crons
   * @param id - the flow id
   */
  protected unregisterModuleFlow(id: string): void {
    storedFlowsMod.unregisterModuleFlow.call(this, id);
  }

  /**
   * @override
   */
  async init(): Promise<this> {
    await super.init();
    this.resolveModuleTargets();
    // `init()` runs again when the store was down
    if (!this.listening) this.listenStored();
    this.listening = true;
    await this.reloadStored();
    this.startSync();
    if (this.parameters.worker) {
      this.startWorker();
    }
    return this;
  }

  /**
   * The running attempts have `stopTimeout` to finish, no limit when it is 0
   * @override
   */
  getStopTimeout(): number {
    return this.parameters.stopTimeout === 0 ? Infinity : this.parameters.stopTimeout;
  }

  /**
   * Stop the worker loop
   *
   * Running attempts get `stopTimeout` to finish (no limit when it is 0), then they are aborted and their outcome
   * dropped: their lease expires and another worker runs them again.
   * @override
   */
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = undefined;
    }
    this.stopMissed?.();
    this.stopMissed = undefined;
    await this.syncConsumer?.cancel();
    this.syncConsumer = undefined;
    // A poll in flight may still start executions
    await this.pollPromise;
    await settledWithin([...this.executions], this.parameters.stopTimeout);
    for (const attempt of this.running.values()) {
      attempt.controller.abort(DROPPED);
    }
    await super.stop();
  }

  /**
   * Register a schema in the validator and the application
   * @param name - schema name
   * @param schema - the JSON schema
   */
  protected registerSchema(name: string, schema: any) {
    storedFlowsMod.registerSchema.call(this, name, schema);
  }

  /**
   * Register a flow as an operation `<flow id>` served by {@link launch}
   * @param def - the flow definition
   */
  registerFlow(def: FlowDefinition): void {
    storedFlowsMod.registerFlow.call(this, def);
  }

  /**
   * Get a registered flow
   * @param flowId - the flow id
   * @returns the definition
   */
  getFlow(flowId: string): FlowDefinition | undefined {
    return storedFlowsMod.getFlow.call(this, flowId);
  }

  /**
   * Find a flow registered on any WorkflowService, by its operation
   * @param flowId - the flow id
   * @returns the current definition, undefined when the operation is not a flow
   */
  resolveFlow(flowId: string | undefined): FlowDefinition | undefined {
    return storedFlowsMod.resolveFlow.call(this, flowId);
  }

  /**
   * Find a version of a flow
   * @param flowId - the flow id
   * @param version - the version
   * @returns the definition
   */
  getFlowVersion(flowId: string, version: string): FlowDefinition | undefined {
    return storedFlowsMod.getFlowVersion.call(this, flowId, version);
  }

  /**
   * Role needed to write a stored workflow
   * @returns the role
   */
  getStoredWorkflowRole(): string {
    return storedFlowsMod.getStoredWorkflowRole.call(this);
  }

  /**
   * Whether the saves of the stored workflows are listened to
   */
  protected listening = false;

  /**
   * Validate and stamp stored workflows on save, and register them once saved
   */
  protected listenStored(): void {
    storedFlowsMod.listenStored.call(this);
  }

  /**
   * Validate a stored workflow about to be saved and stamp its version and last saver
   * @param workflow - the workflow as it will be saved
   * @param target - the data written: receives `version`, `updatedBy` and `updatedByHadUser`
   */
  protected prepareStored(workflow: any, target: any): void {
    storedFlowsMod.prepareStored.call(this, workflow, target);
  }

  /**
   * Validate a stored workflow
   * @param workflow - the workflow
   * @throws BadRequest when its name, graph or options are refused
   */
  validateStored(workflow: any): void {
    storedFlowsMod.validateStored.call(this, workflow);
  }

  /**
   * The flow served by an operation, if it is a flow
   * @param flowId - the operation id
   * @returns the flow of the WorkflowService serving the operation
   */
  protected operationFlow(flowId: string): FlowDefinition | undefined {
    return storedFlowsMod.operationFlow.call(this, flowId);
  }

  /**
   * Identity a stored flow runs as when the system launches it: its last saver, with the limits of the session that
   * saved it
   * @param flowId - the flow id
   * @returns the identity, undefined when unknown
   */
  storedRunAs(flowId: string): WorkflowLauncher | undefined {
    return storedFlowsMod.storedRunAs.call(this, flowId);
  }

  /**
   * Identity of a new instance: a stored flow never runs as the system, it runs as its last saver. A flow needs a
   * signed-in user or application, or the system, unless it is `public`
   * @param def - the flow
   * @param launcher - the identity of the caller (launch) or of the parent instance (child flows)
   * @returns the launcher of the instance
   * @throws Forbidden when a stored flow launched by the system has no user to run as
   * @throws Unauthorized when nobody is signed in and the flow is not public
   */
  protected instanceLauncher(def: FlowDefinition, launcher: WorkflowLauncher): WorkflowLauncher {
    return storedFlowsMod.instanceLauncher.call(this, def, launcher);
  }

  /**
   * Identity of a child flow, which must be allowed to call the flow operation like a launch
   * @param def - the child flow
   * @param launcher - the launcher of the parent
   * @param input - the child input
   * @returns the launcher of the child
   * @throws TaskError Forbidden when the child may not be started
   */
  protected async childLauncher(
    def: FlowDefinition,
    launcher: WorkflowLauncher,
    input: any
  ): Promise<WorkflowLauncher> {
    return storedFlowsMod.childLauncher.call(this, def, launcher, input);
  }

  /**
   * A stored workflow changed on this replica: register it here and tell the others
   * @param uuid - the workflow uuid
   */
  protected async storedChanged(uuid: string): Promise<void> {
    await storedFlowsMod.storedChanged.call(this, uuid);
  }

  /**
   * Register, re-register or remove a stored workflow from the store
   * @param uuid - the workflow uuid
   */
  protected async syncStored(uuid: string): Promise<void> {
    await storedFlowsMod.syncStored.call(this, uuid);
  }

  /**
   * Validate then register a stored workflow; an invalid one is removed and logged
   * @param workflow - the stored workflow
   * @returns true when registered
   */
  protected registerStored(workflow: StoredWorkflow): boolean {
    return storedFlowsMod.registerStored.call(this, workflow);
  }

  /**
   * Register a stored workflow as a flow, with its crons
   * @param workflow - the stored workflow
   */
  protected applyStored(workflow: StoredWorkflow): void {
    storedFlowsMod.applyStored.call(this, workflow);
  }

  /**
   * Remove a stored workflow: its operation, its crons and its versions, so nothing is launched on them or migrated to
   * them any more (running instances keep their pinned definition)
   * @param uuid - the workflow uuid
   */
  protected unregisterStored(uuid: string): void {
    storedFlowsMod.unregisterStored.call(this, uuid);
  }

  /**
   * Load every stored workflow: register the new and changed ones, remove the deleted ones
   */
  protected async reloadStored(): Promise<void> {
    await storedFlowsMod.reloadStored.call(this);
  }

  /**
   * Follow the stored workflow changes of the other replicas: through `syncPubSub`, with a reload after it was
   * interrupted, or a reload every `syncInterval`
   */
  protected startSync(): void {
    storedFlowsMod.startSync.call(this);
  }

  /**
   * Launch the flow of the current operation, as the caller
   * @param args - the flow parameters, in order
   * @returns the instance uuid
   */
  async launch(...args: any[]): Promise<{ uuid: string }> {
    return lifecycleMod.launch.call(this, ...args);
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
  protected async createInstance(
    def: FlowDefinition,
    input: Record<string, any>,
    launcher: WorkflowLauncher,
    options: { parent?: { instance: string; key: string }; uuid?: string; tree?: TreePlace } = {}
  ): Promise<WorkflowInstance> {
    return lifecycleMod.createInstance.call(this, def, input, launcher, options);
  }

  /**
   * Count the child flows of a launch that are not finished
   * @param root - uuid of its first instance
   * @param max - stop there
   * @returns their number, at most `max`
   */
  protected async countActive(root: string, max: number): Promise<number> {
    return lifecycleMod.countActive.call(this, root, max);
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
  protected async placeInTree(parent: WorkflowInstance, awaited: boolean): Promise<TreePlace> {
    return lifecycleMod.placeInTree.call(this, parent, awaited);
  }

  /**
   * Start the worker loop
   */
  protected startWorker(): void {
    workerMod.startWorker.call(this);
  }

  /**
   * One iteration of the worker loop: claim due tasks and run them in the background
   * @returns the poll in progress, it ends when the tasks are claimed and started
   */
  protected poll(): Promise<void> {
    return workerMod.poll.call(this);
  }

  /**
   * Run the recovery sweep when `sweepInterval` passed since the last one
   */
  protected async maybeSweep(): Promise<void> {
    await workerMod.maybeSweep.call(this);
  }

  /**
   * Replay the stranded instances: active, not updated for `sweepInterval`, without a PENDING or RUNNING task
   *
   * A crash between two steps leaves such an instance: replay is idempotent, and the revision CAS of
   * {@link advance} guards against a concurrent writer.
   * @returns the number of instances replayed
   */
  protected async sweep(): Promise<number> {
    return workerMod.sweep.call(this);
  }

  /**
   * One poll: claim the due tasks and run them
   * @returns the number of tasks claimed
   */
  protected async tick(): Promise<number> {
    return workerMod.tick.call(this);
  }

  /**
   * Claim the due tasks, up to the free slots of this replica
   *
   * The PENDING tasks due now, and the RUNNING ones whose lease expired (their worker crashed)
   * @returns the tasks claimed
   */
  protected async claimDue(): Promise<WorkflowTask[]> {
    return workerMod.claimDue.call(this);
  }

  /**
   * Claim a task with a lease: a conditional patch on its `leaseUntil`
   *
   * Reclaiming an expired lease counts as a new attempt.
   * @param task - the task, as queried
   * @param extra - other fields to set with the claim
   * @returns true when this worker holds the task
   */
  protected async claim(task: WorkflowTask, extra: Partial<WorkflowTask> = {}): Promise<boolean> {
    return workerMod.claim.call(this, task, extra);
  }

  /**
   * Run a claimed task, write its outcome and advance its instance
   *
   * Every write of the attempt is conditional on the lease this worker holds: an attempt whose lease was lost (its
   * worker was too slow and another one reclaimed it) drops its outcome.
   * @param task - the task
   * @param advance - advance the instance after the outcome is journaled
   */
  protected async execute(task: WorkflowTask, advance: boolean = true): Promise<void> {
    await workerMod.execute.call(this, task, advance);
  }

  /**
   * Conditional patch of a task row on the lease this worker holds
   * @param task - the task, with the lease this worker holds
   * @param data - the changes
   * @returns false when another worker holds the lease now
   */
  protected async patchLeased(task: WorkflowTask, data: Partial<WorkflowTask>): Promise<boolean> {
    return workerMod.patchLeased.call(this, task, data);
  }

  /**
   * Check this worker still holds the lease of a task, and extend it
   * @param task - the task
   * @returns false when the lease was lost
   */
  protected holdsLease(task: WorkflowTask): Promise<boolean> {
    return workerMod.holdsLease.call(this, task);
  }

  /**
   * Extend the lease of a running task, abort the attempt when the lease was lost
   * @param task - the task
   */
  protected async renewLease(task: WorkflowTask): Promise<void> {
    await workerMod.renewLease.call(this, task);
  }

  /**
   * Record the end of an attempt, if this worker still holds its lease
   *
   * `leaseUntil` becomes the end time, never 0: a worker that queried the task before cannot claim it again.
   * @param task - the task
   * @param data - status and outcome
   * @returns false when the lease was lost
   */
  protected finishTask(task: WorkflowTask, data: Partial<WorkflowTask>): Promise<boolean> {
    return workerMod.finishTask.call(this, task, data);
  }

  /**
   * Create the next attempt of a failed task, after the backoff delay
   * @param task - the failed attempt
   */
  protected async scheduleRetry(task: WorkflowTask): Promise<void> {
    await workerMod.scheduleRetry.call(this, task);
  }

  /**
   * Run the operation (or built-in) of a task
   * @param task - the task
   * @param instance - its instance
   * @param controller - aborted on timeout
   * @returns the result
   */
  protected async runTask(task: WorkflowTask, instance: WorkflowInstance, controller: AbortController): Promise<any> {
    return workerMod.runTask.call(this, task, instance, controller);
  }

  /**
   * Refuse to run as a user deleted since the launch
   * @param ctx - context of the launcher
   * @throws TaskError Forbidden, not retried, when the user is gone
   */
  protected async checkLauncher(ctx: OperationContext): Promise<void> {
    await workerMod.checkLauncher.call(this, ctx);
  }

  /**
   * Build the context of the launcher: the session is rebuilt from the user id, so the permissions are fresh
   * @param launcher - the launcher
   * @param input - the operation input
   * @returns the context
   */
  protected launcherContext(launcher: WorkflowLauncher, input: any): SimpleOperationContext {
    return workerMod.launcherContext.call(this, launcher, input);
  }

  /**
   * Convert an error to the data the flow sees
   * @param err - the error
   * @param operation - the operation of the task
   * @returns the flow error
   */
  protected toFlowError(err: any, operation: string): FlowError {
    return workerMod.toFlowError.call(this, err, operation);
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
  protected async writeJournal(instanceId: string, key: string, entry: JournalEntry): Promise<boolean> {
    return lifecycleMod.writeJournal.call(this, instanceId, key, entry);
  }

  /**
   * Check a size against `maxContextSize`
   * @param instance - the instance
   * @param size - the size of what is to be stored (bytes)
   * @returns the error ending the instance, undefined when the size is accepted
   */
  protected tooLarge(instance: WorkflowInstance, size: number): FlowError | undefined {
    return lifecycleMod.tooLarge.call(this, instance, size);
  }

  /**
   * How an instance ends after a replay, as it is stored
   * @param instance - the instance
   * @param res - the result of the replay
   * @returns the changes of the instance, undefined when it goes on
   */
  protected outcomeOf(instance: WorkflowInstance, res: RunResult): Partial<WorkflowInstance> | undefined {
    return lifecycleMod.outcomeOf.call(this, instance, res);
  }

  /**
   * Patch an instance if its revision did not change
   * @param instance - the instance as read
   * @param data - the changes
   * @returns false when another writer changed it first
   */
  protected async patchInstance(instance: WorkflowInstance, data: Partial<WorkflowInstance>): Promise<boolean> {
    return lifecycleMod.patchInstance.call(this, instance, data);
  }

  /**
   * Replay an instance and act on the result: finish it, or create its missing tasks
   * @param instanceId - the instance uuid
   */
  protected async advance(instanceId: string): Promise<void> {
    await lifecycleMod.advance.call(this, instanceId);
  }

  /**
   * Create the task of a scheduled key, unless a PENDING or RUNNING one exists
   * @param instance - the instance
   * @param scheduled - the task to run
   * @returns true when the task was resolved at once (a buffered signal): the journal changed
   */
  protected async scheduleTask(instance: WorkflowInstance, scheduled: ScheduledTask): Promise<boolean> {
    return lifecycleMod.scheduleTask.call(this, instance, scheduled);
  }

  /**
   * Start an awaited child flow: the task waits for the child instance, which runs as the same launcher
   * @param instance - the parent instance
   * @param scheduled - the task, its operation is a flow id
   * @param index - row index of the key
   * @returns true when the child finished at once: the parent journal changed
   */
  protected async scheduleChild(instance: WorkflowInstance, scheduled: ScheduledTask, index: number): Promise<boolean> {
    return lifecycleMod.scheduleChild.call(this, instance, scheduled, index);
  }

  /**
   * Journal the end of a child into its parent: its output, its error, or `Cancelled`
   * @param childId - the child instance uuid
   */
  protected async deliverToParent(childId: string): Promise<void> {
    await lifecycleMod.deliverToParent.call(this, childId);
  }

  /**
   * Cancel an instance, its live tasks and the children it waits on
   * @param uuid - the instance uuid
   */
  async cancelInstance(uuid: string): Promise<void> {
    await lifecycleMod.cancelInstance.call(this, uuid);
  }

  /**
   * Cancel an instance and, recursively, the children it waits on
   * @param uuid - the instance uuid
   * @returns false when the instance was not running
   */
  protected async cancelTree(uuid: string): Promise<boolean> {
    return lifecycleMod.cancelTree.call(this, uuid);
  }

  /**
   * Mark a task row CANCELLED, conditionally on its lease: whoever holds it can no longer write its outcome
   * @param row - the task row, as read
   */
  protected async supersede(row: WorkflowTask): Promise<void> {
    await lifecycleMod.supersede.call(this, row);
  }

  /**
   * Restart a failed instance: drop the outcome that failed it and every outcome journaled after it, then replay
   * @param uuid - the instance uuid
   */
  async retryInstance(uuid: string): Promise<void> {
    await lifecycleMod.retryInstance.call(this, uuid);
  }

  /**
   * Move a running instance to another version of its flow
   *
   * Only the system chooses the version: an older one may miss a step added since, like an approval. Refused when a journaled or live task key has no statement in the target graph.
   * @param uuid - the instance uuid
   * @param version - the target version, the current one when undefined
   */
  async migrateInstance(uuid: string, version?: string): Promise<void> {
    await lifecycleMod.migrateInstance.call(this, uuid, version);
  }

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
  @Operation({
    id: "Workflow.Signal",
    rest: { method: "post", path: "workflows/signal" },
    graphql: false,
    grpc: false
  })
  async signal(
    event: string,
    key: string,
    payload?: any,
    instance?: string,
    launcher?: string
  ): Promise<{ delivered: number; needsName?: boolean }> {
    return signalsMod.signal.call(this, event, key, payload, instance, launcher);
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
  protected async waitsNeedName(context: OperationContext, event: string, key: string): Promise<boolean> {
    return signalsMod.waitsNeedName.call(this, context, event, key);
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
  protected async acceptedWaits(
    context: OperationContext,
    event: string,
    key: string,
    target: SignalTarget
  ): Promise<{ instance: WorkflowInstance; task: WorkflowTask }[]> {
    return signalsMod.acceptedWaits.call(this, context, event, key, target);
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
  protected async waitsFor(
    event: string,
    key: string,
    target: SignalTarget,
    sender?: string
  ): Promise<{ instance: WorkflowInstance; task: WorkflowTask }[]> {
    return signalsMod.waitsFor.call(this, event, key, target, sender);
  }

  /**
   * Whether a sender may signal a wait: the system, and the users in the `allow` of the wait, or the launcher when the
   * wait has none
   * @param context - the sender
   * @param instance - the instance waiting
   * @param task - the wait
   * @returns true when allowed
   */
  protected async canSignal(
    context: OperationContext,
    instance: WorkflowInstance,
    task: WorkflowTask
  ): Promise<boolean> {
    return signalsMod.canSignal.call(this, context, instance, task);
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
  protected async bufferSignal(
    context: OperationContext,
    event: string,
    key: string,
    payload: any,
    target: SignalTarget
  ): Promise<WorkflowSignal> {
    return signalsMod.bufferSignal.call(this, context, event, key, payload, target);
  }

  /**
   * Deliver a just buffered signal to a wait created while it was being saved
   * @param signal - the buffered signal
   * @returns true when a wait consumed it
   * @throws Conflict when the system and the sender wait for it now: it is not kept
   */
  protected async deliverBuffered(signal: WorkflowSignal): Promise<boolean> {
    return signalsMod.deliverBuffered.call(this, signal);
  }

  /**
   * Resolve a new wait with the oldest unexpired buffered signal its instance accepts
   * @param instance - the instance
   * @param task - the wait
   * @returns true when a signal was consumed
   */
  protected async consumeBuffered(instance: WorkflowInstance, task: WorkflowTask): Promise<boolean> {
    return signalsMod.consumeBuffered.call(this, instance, task);
  }

  /**
   * The sender of a buffered signal
   * @param signal - the buffered signal
   * @returns its context
   */
  protected senderContext(signal: WorkflowSignal): OperationContext {
    return signalsMod.senderContext.call(this, signal);
  }

  /**
   * Consume a buffered signal for a wait: its sender is checked now, against this instance
   * @param signal - the buffered signal
   * @param instance - the instance waiting
   * @param task - the wait
   * @param advance - advance the instance once the payload is journaled
   * @returns true when consumed and delivered
   */
  protected async consumeSignal(
    signal: WorkflowSignal,
    instance: WorkflowInstance,
    task: WorkflowTask,
    advance: boolean
  ): Promise<boolean> {
    return signalsMod.consumeSignal.call(this, signal, instance, task, advance);
  }

  /**
   * Resolve a wait with a payload: claimed like a task, so it resolves once
   * @param task - the wait
   * @param payload - its result
   * @param advance - advance the instance once the payload is journaled
   * @returns false when the wait was already resolved or timed out
   */
  protected async resolveWait(task: WorkflowTask, payload: any, advance: boolean = true): Promise<boolean> {
    return signalsMod.resolveWait.call(this, task, payload, advance);
  }

  /**
   * End of a `Workflow.Sleep`
   * @param input - `{ duration?: string, until?: number }`
   * @param now - the current time
   * @returns when the timer fires
   */
  protected sleepUntil(input: any, now: number): number {
    return lifecycleMod.sleepUntil.call(this, input, now);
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
  protected async createTask(
    instance: string,
    scheduled: ScheduledTask,
    launcherId: string | undefined,
    runAt: number,
    attempt: number,
    index?: number,
    extra: Partial<WorkflowTask> = {}
  ): Promise<WorkflowTask | undefined> {
    return lifecycleMod.createTask.call(this, instance, scheduled, launcherId, runAt, attempt, index, extra);
  }
}

export default WorkflowService;

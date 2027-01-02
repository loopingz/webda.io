import {
  applyPatch,
  canCallOperation,
  CronService,
  hasSchema,
  listFullOperations,
  registerOperation,
  registerSchema as registerCoreSchema,
  runAsSystem,
  useApplication,
  useContext,
  useCore,
  useDynamicService,
  useInstanceStorage,
  useSystem,
  WebdaError
} from "@webda/core";
import { useRepository } from "@webda/models";
import { validateExpr } from "../expression.js";
import { BUILTINS, flowVersion, type FlowDefinition } from "../graph.js";
import { Workflow as StoredWorkflow } from "../models/workflow.model.js";
import { type WorkflowLauncher } from "../models/workflowinstance.model.js";
import { isInstanceOfClass, LAUNCH_OUTPUT_SCHEMA, OPERATION_ID, STATEMENT_EXPRESSIONS, TaskError } from "./types.js";

/**
 * Register the flows compiled from the `.flow.ts` files (`flows` of the modules), with their crons
 *
 * The first WorkflowService to resolve registers them; the typed calls are resolved in {@link init}, once every
 * service registered its operations.
 */
export function registerModuleFlows(this: any): void {
  const flows = useApplication().getModules()?.flows ?? {};
  for (const [id, entry] of Object.entries(flows)) {
    const operation: any = listFullOperations()[id];
    if (operation?.context?.flowId === id && operation.service !== this.getName()) continue;
    if (operation && !operation.context?.flowId) {
      throw new WebdaError.FatalInitError(
        `Flow ${id}: its operation id is used by the operation of service ${operation.service}`
      );
    }
    const { crons, ...def } = structuredClone(entry) as any;
    // The compiled version is kept: the build hashed the graph before its targets are resolved
    this.registerFlow({ ...def, source: "code" });
    this.moduleFlows.add(id);
    for (const cron of crons ?? []) {
      CronService.register(id, cron);
    }
  }
}

/**
 * The operation a typed call (`target: { class, method }`) runs: the operation of the configured service whose
 * instance is of that class (matched by constructor name, the class or an ancestor)
 * @param target - the target of the task
 * @param target.class - the service class name
 * @param target.method - the method name
 * @returns the operation id, or why there is none: no service (missing) or several (ambiguous)
 */
export function resolveTarget(
  this: any,
  target: { class: string; method: string }
): {
  operation?: string;
  missing?: string;
  ambiguous?: string;
} {
  const { class: className, method } = target ?? ({} as any);
  const operations = Object.entries(listFullOperations());
  const matches = Object.entries(useCore().getServices())
    .filter(([, service]) => isInstanceOfClass(service, className))
    .flatMap(([name]) =>
      operations.filter(([, op]) => op.service === name && op.method === method).map(([opId]) => ({ name, opId }))
    );
  if (matches.length === 1) return { operation: matches[0].opId };
  return matches.length
    ? {
        ambiguous: `several configured services expose ${className}.${method}: ${matches.map(m => m.name).join(", ")}`
      }
    : { missing: `no configured service of class ${className} exposes ${method} as an operation` };
}

/**
 * Resolve the typed calls of a flow body in place
 * @param body - the statements
 * @returns the problems, by statement id
 */
export function resolveTargets(this: any, body: any[]): { missing: string[]; ambiguous: string[] } {
  const problems = { missing: [] as string[], ambiguous: [] as string[] };
  const walk = (stmts: any[]) => {
    for (const stmt of stmts ?? []) {
      for (const key of ["then", "else", "body", "catch", "finally"]) walk(stmt[key]);
      (stmt.branches ?? []).forEach(walk);
      if (stmt.kind !== "task" || !stmt.target) continue;
      const res = this.resolveTarget(stmt.target);
      if (res.operation) stmt.operation = res.operation;
      else if (res.ambiguous) problems.ambiguous.push(`${stmt.id}: ${res.ambiguous}`);
      else problems.missing.push(`${stmt.id}: ${res.missing}`);
    }
  };
  walk(body);
  return problems;
}

/**
 * Point every typed call of the compiled flows at the operation of the configured service of its class
 *
 * A flow whose service is not configured (a packaged unit without it) is removed with its crons; a call that several
 * services serve, or a flow whose operation was taken over, stops the startup.
 * @throws FatalInitError on an ambiguous call, or a flow id taken by another operation
 */
export function resolveModuleTargets(this: any): void {
  for (const id of [...this.moduleFlows]) {
    const operation: any = listFullOperations()[id];
    if (operation?.context?.flowId !== id || operation.service !== this.getName()) {
      throw new WebdaError.FatalInitError(
        `Flow ${id}: its operation id is used by the operation of service ${operation?.service}`
      );
    }
    const flow = this.flows.get(id)!;
    const { missing, ambiguous } = this.resolveTargets(flow.body);
    if (ambiguous.length) {
      throw new WebdaError.FatalInitError(`Flow ${id} calls an ambiguous operation: ${ambiguous.join("; ")}`);
    }
    if (missing.length) {
      this.log("ERROR", `Flow ${id} is not registered: ${missing.join("; ")}`);
      this.unregisterModuleFlow(id);
    }
  }
}

/**
 * Remove a module flow: its operation and its crons
 * @param id - the flow id
 */
export function unregisterModuleFlow(this: any, id: string): void {
  this.moduleFlows.delete(id);
  this.flows.delete(id);
  this.versions.delete(id);
  CronService.unregister(id);
  const operation: any = useInstanceStorage().operations?.[id];
  if (operation?.service === this.getName() && operation.context?.flowId === id) {
    delete useInstanceStorage().operations![id];
  }
}

/**
 * Register a schema in the validator and the application
 * @param name - schema name
 * @param schema - the JSON schema
 */
export function registerSchema(this: any, name: string, schema: any) {
  if (!hasSchema(name)) {
    registerCoreSchema(name, schema);
  }
  useApplication().getSchemas()[name] = schema;
}

/**
 * Register a flow as an operation `<flow id>` served by {@link launch}
 * @param def - the flow definition
 */
export function registerFlow(this: any, def: FlowDefinition): void {
  const flow: FlowDefinition = { ...def, version: def.version || flowVersion(def) };
  this.flows.set(flow.id, flow);
  if (!this.versions.has(flow.id)) this.versions.set(flow.id, new Map());
  this.versions.get(flow.id)!.set(flow.version, flow);
  // Core cannot remove a schema: a stored flow, which changes at runtime, has one per version
  const input = flow.source === "stored" ? `${flow.id}.input.${flow.version}` : `${flow.id}.input`;
  // The parameters are given to launch in this order
  this.registerSchema(input, {
    type: "object",
    ...flow.input,
    properties: (flow.input as any)?.properties ?? {},
    "x-webda-arguments": flow.params
  });
  this.registerSchema(LAUNCH_OUTPUT_SCHEMA, {
    type: "object",
    properties: { uuid: { type: "string" } },
    required: ["uuid"]
  });
  registerOperation(flow.id, {
    service: this.getName(),
    method: "launch",
    input,
    output: LAUNCH_OUTPUT_SCHEMA,
    context: { flowId: flow.id },
    graphql: false,
    grpc: false
  } as any);
}

/**
 * Get a registered flow
 * @param flowId - the flow id
 * @returns the definition
 */
export function getFlow(this: any, flowId: string): FlowDefinition | undefined {
  return this.flows.get(flowId);
}

/**
 * Find a flow registered on any WorkflowService, by its operation
 * @param flowId - the flow id
 * @returns the current definition, undefined when the operation is not a flow
 */
export function resolveFlow(this: any, flowId: string | undefined): FlowDefinition | undefined {
  if (!flowId) return undefined;
  const local = this.flows.get(flowId);
  if (local) return local;
  const operation: any = listFullOperations()[flowId];
  if (operation?.context?.flowId !== flowId || !operation.service) return undefined;
  const service: any = useDynamicService(operation.service);
  return typeof service?.getFlow === "function" ? service.getFlow(flowId) : undefined;
}

/**
 * Find a version of a flow
 * @param flowId - the flow id
 * @param version - the version
 * @returns the definition
 */
export function getFlowVersion(this: any, flowId: string, version: string): FlowDefinition | undefined {
  const local = this.versions.get(flowId)?.get(version);
  if (local) return local;
  const operation: any = listFullOperations()[flowId];
  const service: any = operation?.service ? useDynamicService(operation.service) : undefined;
  return service !== this && typeof service?.getFlowVersion === "function"
    ? service.getFlowVersion(flowId, version)
    : undefined;
}

/**
 * Role needed to write a stored workflow
 * @returns the role
 */
export function getStoredWorkflowRole(this: any): string {
  return this.parameters.storedWorkflowRole;
}

/**
 * Validate and stamp stored workflows on save, and register them once saved
 */
export function listenStored(this: any): void {
  const repo: any = useRepository(StoredWorkflow as any);
  repo.on("Create", ({ object }: any) => this.prepareStored(object, object));
  repo.on("Update", ({ object }: any) => this.prepareStored(object, object));
  repo.on("Patch", async ({ object_id, object }: any) => {
    const current = await runAsSystem(() => StoredWorkflow.ref(object_id).get());
    // The keys of a patch are attributes or paths: the workflow is checked as the patch leaves it
    await this.prepareStored({ ...applyPatch(current, object), uuid: object_id }, object);
  });
  // Partial updates (increments, collections, attribute removal) would skip the validation
  repo.on("PartialUpdate", () => {
    throw new WebdaError.BadRequest("A stored workflow is changed with update or patch, not partial updates");
  });
  for (const event of ["Created", "Updated", "Patched", "Deleted", "PartialUpdated"]) {
    repo.on(event, ({ object_id }: any) => this.storedChanged(object_id));
  }
}

/**
 * Validate a stored workflow about to be saved and stamp its version and last saver
 * @param workflow - the workflow as it will be saved
 * @param target - the data written: receives `version`, `updatedBy` and `updatedByHadUser`
 */
export function prepareStored(this: any, workflow: any, target: any): void {
  this.validateStored(workflow);
  target.version = flowVersion(workflow);
  const context = useContext();
  // A save by the system keeps the last saver: its crons never run as the system
  if (context && !context.isGlobalContext() && context.getCurrentUserId()) {
    target.updatedBy = context.getCurrentUserId();
    const { scopes, clientId } = context.getSession();
    target.updatedAs = { userId: target.updatedBy, scopes, clientId };
    target.updatedByHadUser = context.getSession().hadUser;
  }
}

/**
 * Validate a stored workflow
 * @param workflow - the workflow
 * @throws BadRequest when its name, graph or options are refused
 */
export function validateStored(this: any, workflow: any): void {
  const fail = (message: string): never => {
    throw new WebdaError.BadRequest(`Invalid workflow: ${message}`);
  };
  const name = workflow?.name;
  if (typeof name !== "string" || !OPERATION_ID.test(name)) {
    fail(`name ${name} must be an operation id (Group.Name)`);
  }
  // The registered operation decides: a module enabled later wins over a stored flow
  if (listFullOperations()[name]) {
    const flow = this.operationFlow(name);
    if (!flow) fail(`${name} is already an operation`);
    if (flow!.source !== "stored") fail(`${name} is already a code flow`);
  }
  if ([...this.storedFlows].some(([uuid, f]) => f.flowId === name && uuid !== workflow.uuid)) {
    fail(`${name} is already a stored workflow`);
  }
  if (!Array.isArray(workflow.params) || workflow.params.some((p: any) => typeof p !== "string")) {
    fail("params must be an array of names");
  }
  if (workflow.input === null || typeof workflow.input !== "object") {
    fail("input must be a JSON schema");
  }
  if (!Array.isArray(workflow.body)) {
    fail("body must be an array of statements");
  }
  if (workflow.options?.useSystem && !this.parameters.allowStoredSystem) {
    fail("useSystem is not allowed in a stored workflow");
  }
  if (workflow.public !== undefined && workflow.public !== null && typeof workflow.public !== "boolean") {
    fail("public must be a boolean");
  }
  for (const cron of workflow.crons ?? []) {
    if (typeof cron?.cron !== "string" || (cron.input !== undefined && typeof cron.input !== "object")) {
      fail("a cron needs a cron expression and an object input");
    }
  }
  const walk = (stmts: any[], path: string) => {
    if (!Array.isArray(stmts)) fail(`${path} must be an array of statements`);
    stmts.forEach((stmt, i) => {
      const where = typeof stmt?.id === "string" ? stmt.id : `${path}[${i}]`;
      if (typeof stmt?.id !== "string") fail(`${where} has no id`);
      const fields = STATEMENT_EXPRESSIONS[stmt.kind];
      if (!fields) fail(`${where}: unknown statement kind ${stmt.kind}`);
      for (const field of fields) {
        if (stmt[field] === undefined && field === "value" && stmt.kind === "return") continue;
        const invalid = validateExpr(stmt[field], `$.${field}`);
        if (invalid.length) fail(`${where}: invalid expression at ${invalid.join(", ")}`);
      }
      if (stmt.kind === "task") {
        if (stmt.target !== undefined) {
          // A typed call compiled from a .flow.ts: it runs the operation of the configured service of its class
          const res = this.resolveTarget(stmt.target);
          if (!res.operation) fail(`${where}: ${res.missing ?? res.ambiguous}`);
        } else {
          const known =
            Object.values(BUILTINS).includes(stmt.operation) ||
            stmt.operation === name ||
            !!listFullOperations()[stmt.operation];
          if (!known) fail(`${where}: unknown operation ${stmt.operation}`);
        }
        if (stmt.options?.useSystem && !this.parameters.allowStoredSystem) {
          fail(`${where}: useSystem is not allowed in a stored workflow`);
        }
      }
      for (const key of ["then", "else", "body", "catch", "finally"]) {
        if (stmt[key] !== undefined) walk(stmt[key], `${where}.${key}`);
      }
      (stmt.branches ?? []).forEach((branch: any[], b: number) => walk(branch, `${where}.branches[${b}]`));
    });
  };
  walk(workflow.body, "body");
}

/**
 * The flow served by an operation, if it is a flow
 * @param flowId - the operation id
 * @returns the flow of the WorkflowService serving the operation
 */
export function operationFlow(this: any, flowId: string): FlowDefinition | undefined {
  const operation: any = listFullOperations()[flowId];
  if (operation?.context?.flowId !== flowId || !operation.service) return undefined;
  const service: any = operation.service === this.getName() ? this : useDynamicService(operation.service);
  return typeof service?.getFlow === "function" ? service.getFlow(flowId) : undefined;
}

/**
 * Identity a stored flow runs as when the system launches it: its last saver, with the limits of the session that
 * saved it
 * @param flowId - the flow id
 * @returns the identity, undefined when unknown
 */
export function storedRunAs(this: any, flowId: string): WorkflowLauncher | undefined {
  const local = [...this.storedFlows.values()].find(f => f.flowId === flowId);
  if (local) {
    if (!local.updatedBy) return undefined;
    // Saved before the limits were recorded, or since by a replica that does not record them
    const limits = local.updatedAs?.userId === local.updatedBy ? local.updatedAs : undefined;
    if (!limits) {
      this.log(
        "WARN",
        `${flowId} was saved without the scopes of its session: it runs with all the rights of ${local.updatedBy}, save it again`
      );
    }
    return {
      userId: local.updatedBy,
      hadUser: local.updatedByHadUser,
      scopes: limits?.scopes,
      clientId: limits?.clientId
    };
  }
  const operation: any = listFullOperations()[flowId];
  const service: any = operation?.service ? useDynamicService(operation.service) : undefined;
  return service && service !== this && typeof service.storedRunAs === "function"
    ? service.storedRunAs(flowId)
    : undefined;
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
export function instanceLauncher(this: any, def: FlowDefinition, launcher: WorkflowLauncher): WorkflowLauncher {
  if (!launcher?.system && !launcher?.userId && !launcher?.application && def.public !== true) {
    throw new WebdaError.Unauthorized(`${def.id} needs an authenticated caller`);
  }
  if (!launcher?.system || def.source !== "stored") return launcher;
  const saver = this.storedRunAs(def.id);
  if (!saver) {
    throw new WebdaError.Forbidden(`${def.id} has no user to run as`);
  }
  return saver;
}

/**
 * Identity of a child flow, which must be allowed to call the flow operation like a launch
 * @param def - the child flow
 * @param launcher - the launcher of the parent
 * @param input - the child input
 * @returns the launcher of the child
 * @throws TaskError Forbidden when the child may not be started
 */
export async function childLauncher(
  this: any,
  def: FlowDefinition,
  launcher: WorkflowLauncher,
  input: any
): Promise<WorkflowLauncher> {
  let child: WorkflowLauncher;
  try {
    child = this.instanceLauncher(def, launcher);
  } catch (err) {
    throw new TaskError("Forbidden", (err as Error).message, false);
  }
  const ctx = child.system ? useSystem(input) : this.launcherContext(child, input);
  await this.checkLauncher(ctx);
  if (!(await canCallOperation(ctx, def.id, { input }))) {
    throw new TaskError("Forbidden", `${def.id} PermissionDenied`, false);
  }
  return child;
}

/**
 * A stored workflow changed on this replica: register it here and tell the others
 * @param uuid - the workflow uuid
 */
export async function storedChanged(this: any, uuid: string): Promise<void> {
  await this.syncStored(uuid);
  if (this.parameters.syncPubSub) {
    await useDynamicService<any>(this.parameters.syncPubSub).sendMessage({ workflow: uuid });
  }
}

/**
 * Register, re-register or remove a stored workflow from the store
 * @param uuid - the workflow uuid
 */
export async function syncStored(this: any, uuid: string): Promise<void> {
  const workflow = await runAsSystem(async () =>
    (await StoredWorkflow.ref(uuid).exists()) ? ((await StoredWorkflow.ref(uuid).get()) as StoredWorkflow) : undefined
  );
  if (workflow) {
    this.registerStored(workflow);
  } else {
    this.unregisterStored(uuid);
  }
}

/**
 * Validate then register a stored workflow; an invalid one is removed and logged
 * @param workflow - the stored workflow
 * @returns true when registered
 */
export function registerStored(this: any, workflow: StoredWorkflow): boolean {
  try {
    // Every registration path: the store may hold a workflow written behind the validation
    this.validateStored(workflow);
    this.applyStored(workflow);
    return true;
  } catch (err) {
    this.log("ERROR", `Stored workflow ${workflow?.name} (${workflow?.uuid}) is not registered`, err);
    this.unregisterStored(workflow.uuid);
    return false;
  }
}

/**
 * Register a stored workflow as a flow, with its crons
 * @param workflow - the stored workflow
 */
export function applyStored(this: any, workflow: StoredWorkflow): void {
  const known = this.storedFlows.get(workflow.uuid);
  const crons = JSON.stringify(workflow.crons ?? []);
  const version = workflow.version || flowVersion(workflow);
  const isPublic = workflow.public === true;
  if (
    known &&
    known.flowId === workflow.name &&
    known.version === version &&
    known.crons === crons &&
    known.public === isPublic
  ) {
    known.updatedBy = workflow.updatedBy;
    known.updatedAs = workflow.updatedAs;
    known.updatedByHadUser = workflow.updatedByHadUser;
    return;
  }
  if (known && known.flowId !== workflow.name) {
    this.unregisterStored(workflow.uuid);
  }
  // The typed calls of a graph compiled from a .flow.ts run the configured operation, as for the code flow
  const body = structuredClone(workflow.body);
  this.resolveTargets(body);
  this.registerFlow({
    id: workflow.name,
    version,
    params: workflow.params,
    input: workflow.input,
    body,
    options: workflow.options,
    public: isPublic,
    source: "stored"
  });
  for (const id of known?.cronIds ?? []) CronService.unregister(id);
  const cronIds: string[] = [];
  for (const cron of workflow.crons ?? []) {
    try {
      cronIds.push(CronService.getExportId(CronService.register(workflow.name, cron)));
    } catch (err) {
      this.log("ERROR", `Cannot register the cron ${cron.cron} of ${workflow.name}`, err);
    }
  }
  this.storedFlows.set(workflow.uuid, {
    flowId: workflow.name,
    version,
    updatedBy: workflow.updatedBy,
    updatedAs: workflow.updatedAs,
    public: isPublic,
    updatedByHadUser: workflow.updatedByHadUser,
    crons,
    cronIds
  });
}

/**
 * Remove a stored workflow: its operation, its crons and its versions, so nothing is launched on them or migrated to
 * them any more (running instances keep their pinned definition)
 * @param uuid - the workflow uuid
 */
export function unregisterStored(this: any, uuid: string): void {
  const known = this.storedFlows.get(uuid);
  if (!known) return;
  this.storedFlows.delete(uuid);
  for (const id of known.cronIds) CronService.unregister(id);
  const versions = this.versions.get(known.flowId)!;
  for (const [version, flow] of versions) {
    if (flow.source === "stored") versions.delete(version);
  }
  // Only what this stored flow registered: a code flow or another operation of the same name stays
  if (this.flows.get(known.flowId)?.source !== "stored") return;
  this.flows.delete(known.flowId);
  const operation: any = useInstanceStorage().operations?.[known.flowId];
  if (operation?.service === this.getName() && operation.context?.flowId === known.flowId) {
    delete useInstanceStorage().operations![known.flowId];
  }
}

/**
 * Load every stored workflow: register the new and changed ones, remove the deleted ones
 */
export async function reloadStored(this: any): Promise<void> {
  const workflows = await runAsSystem(async () => {
    const all: StoredWorkflow[] = [];
    for await (const workflow of StoredWorkflow.iterate("")) all.push(workflow as StoredWorkflow);
    return all;
  });
  const seen = new Set<string>();
  for (const workflow of workflows) {
    seen.add(workflow.uuid);
    this.registerStored(workflow);
  }
  for (const uuid of [...this.storedFlows.keys()]) {
    if (!seen.has(uuid)) this.unregisterStored(uuid);
  }
}

/**
 * Follow the stored workflow changes of the other replicas: through `syncPubSub`, with a reload after it was
 * interrupted, or a reload every `syncInterval`
 */
export function startSync(this: any): void {
  const reload = () =>
    this.reloadStored().catch((err: any) => this.log("ERROR", "Cannot reload the stored workflows", err));
  if (this.parameters.syncPubSub) {
    if (this.syncConsumer) return;
    const pubsub = useDynamicService<any>(this.parameters.syncPubSub);
    const consumer = pubsub.consume(async (event: any) => {
      if (event?.workflow) await this.syncStored(String(event.workflow));
    });
    this.syncConsumer = consumer;
    // Its cancel rejects it: unhandled, that rejection ends the application with the `exit` policy
    consumer.catch?.((err: unknown) => {
      if (err !== "Cancelled") this.log("ERROR", "Cannot follow the stored workflows of the other replicas", err);
    });
    pubsub.on("PubSub.MessagesMissed", reload);
    this.stopMissed = () => pubsub.off("PubSub.MessagesMissed", reload);
    return;
  }
  if (this.syncTimer) return;
  this.syncTimer = setInterval(reload, this.parameters.syncInterval);
  this.syncTimer.unref?.();
}

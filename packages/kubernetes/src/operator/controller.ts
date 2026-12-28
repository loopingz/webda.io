import {
  useModel,
  useModelId,
  useModelMetadata,
  validateSchemaDefinition,
  ValidationError,
  WebdaError
} from "@webda/core";
import type { ModelClass } from "@webda/core";
import type { KubernetesStore } from "../stores/kubernetesstore.service.js";
import {
  COPIED_CONDITION,
  describeNames,
  TYPE_ANNOTATION,
  TYPE_STATUS,
  type KubernetesRepository
} from "../stores/kubernetesrepository.js";
import { CustomResource, CustomResources, isApiStatus } from "../stores/resources.js";
import { KubernetesInformer } from "../utils/informer.js";
import { WorkQueue, WorkResult } from "./workqueue.js";
import { randomUUID } from "node:crypto";

/**
 * A model reconciled by the KubernetesOperator
 */
export interface Reconcilable {
  /**
   * Bring the world in line with the object: called when its spec changes, on resync and again after a failure
   *
   * The object can be changed (`this.patch(...)`): a spec change is reconciled again.
   * @returns nothing, or a delay to reconcile again
   */
  reconcile(): Promise<WorkResult>;
  /**
   * Clean up before the object is deleted, when the operator has a finalizer
   */
  finalize?(): Promise<void>;
}

/**
 * A condition of a resource status
 */
export interface ResourceCondition {
  /**
   * Type
   */
  type: string;
  /**
   * Status
   */
  status: "True" | "False" | "Unknown";
  /**
   * Reason
   */
  reason?: string;
  /**
   * Message
   */
  message?: string;
  /**
   * Observed generation
   */
  observedGeneration?: number;
  /**
   * Last transition time
   */
  lastTransitionTime?: string;
}

/**
 * Set a condition in a list, keeping its transition time when its status does not change
 * @param conditions - the current conditions
 * @param condition - the new condition, without transition time
 * @returns the new conditions
 */
export function setCondition(
  conditions: ResourceCondition[] | undefined,
  condition: Omit<ResourceCondition, "lastTransitionTime">
): ResourceCondition[] {
  const previous = conditions?.find(c => c.type === condition.type);
  const lastTransitionTime =
    previous && previous.status === condition.status && previous.lastTransitionTime
      ? previous.lastTransitionTime
      : new Date().toISOString();
  const updated = { ...condition, lastTransitionTime };
  return previous ? conditions!.map(c => (c === previous ? updated : c)) : [...(conditions ?? []), updated];
}

/** Longest text of an error written in a status */
const MAX_MESSAGE = 1024;

/**
 * Whether the text of an error is meant for the user: a `WebdaError.HttpError` with a 4xx status, or a missing object
 *
 * Any other one can hold an address, a credential or an internal name: the readers of a resource are not its operators.
 * @param err - the error
 * @returns true when it can be written in the status
 */
function isUserError(err: unknown): err is Error {
  return WebdaError.isHttpError(err) && err.getResponseCode() < 500;
}

/** Condition telling whether the model a resource names is the one it was created with */
const MODEL_CONDITION = "ModelAccepted";
/** Condition telling whether every field of the spec is used */
const FIELDS_CONDITION = "FieldsAccepted";

/**
 * Report a problem of a resource in a condition, `True` again once it is solved and absent as long as there was none
 * @param conditions - the current conditions
 * @param type - the condition type
 * @param generation - the generation of the resource
 * @param problem - the problem, undefined when there is none
 * @returns the new conditions
 */
function reportCondition(
  conditions: ResourceCondition[] | undefined,
  type: string,
  generation: number,
  problem?: Pick<ResourceCondition, "reason" | "message">
): ResourceCondition[] {
  if (problem) {
    return setCondition(conditions, { type, status: "False", ...problem, observedGeneration: generation });
  }
  if (!conditions?.some(c => c.type === type)) return conditions ?? [];
  return setCondition(conditions, { type, status: "True", reason: "Accepted", observedGeneration: generation });
}

/**
 * Options of a model controller
 */
export interface ControllerOptions {
  /**
   * Keys reconciled at the same time
   */
  concurrency: number;
  /**
   * Milliseconds between two reconciliations of every object
   */
  resyncPeriod: number;
  /**
   * Maximum milliseconds before reconciling again an object that failed
   */
  maxBackoff: number;
  /**
   * Finalizer added to the objects, to call `finalize` before they are deleted
   */
  finalizer?: string;
  /**
   * Whether this controller handles the resources naming a model none of the controllers of the operator reconciles, it
   * does by default
   */
  handlesUnclaimed?: (type: string | undefined) => boolean;
  /**
   * Called when the author of an object has something to correct
   */
  onWarning?: (name: string, message: string) => void;
  /**
   * Called at the start and at each resync with `serverFieldsFromSpec`: how many objects have fields to copy in the status
   */
  onFormerFields?: (count: number) => void;
  /**
   * Attempts of a status or finalizer write on conflicts
   */
  maxRetries: number;
  /**
   * Called after each reconciliation
   */
  onReconciled?: (result: "success" | "error", duration: number) => void;
  /**
   * Called when a reconciliation or a clean-up fails, with the identifier its status gives
   */
  onError?: (name: string, err: unknown, delay: number, id?: string) => void;
  /**
   * Called when the queue depth changes
   */
  onQueueDepth?: (depth: number) => void;
}

/**
 * Reconcile the objects of one model stored in a KubernetesStore
 *
 * It watches the resources of the model, queues the objects whose spec changed (`metadata.generation`), runs their
 * `reconcile` and writes `status.observedGeneration` and a `Ready` condition. Status-only changes, its own status
 * writes included, are not reconciled again.
 *
 * The model of a resource is the one it named when it was first seen, recorded in the status: the annotation can be
 * changed by whoever can write the resource, and must neither keep the object from being cleaned up nor have it handled
 * as another model.
 */
export class ModelController {
  /** the model owning the resources */
  readonly root: ModelClass;
  /**
   * Resources
   */
  protected resources: CustomResources;
  /**
   * Repository converting the resources
   */
  protected filter: KubernetesRepository<any>;
  /**
   * Informer
   */
  protected informer?: KubernetesInformer<CustomResource>;
  /**
   * Queue
   */
  protected queue?: WorkQueue;
  /**
   * Resync timer
   */
  protected resyncTimer?: NodeJS.Timeout;
  /** generation of each object last reconciled, successfully or not */
  protected attempted = new Map<string, number>();
  /** last failure of each object: the same one keeps its identifier, so its status is not written at each retry */
  protected failures = new Map<string, { text: string; id: string }>();

  /**
   * Create a new ModelController instance
   * @param model - the model
   * @param store - the store of the model
   * @param options - queue, resync and finalizer
   */
  constructor(
    readonly model: ModelClass,
    protected store: KubernetesStore,
    protected options: ControllerOptions
  ) {
    this.root = store.getRootModel(model);
    this.resources = store.getResources(this.root);
    this.filter = store.createRepository(model, false);
  }

  /**
   * Start watching and reconciling
   * @returns once the resources are listed
   */
  async start(): Promise<void> {
    this.attempted.clear();
    this.queue = new WorkQueue(name => this.process(name), {
      concurrency: this.options.concurrency,
      maxDelay: this.options.maxBackoff,
      onError: (name, err, delay) => this.options.onError?.(name, err, delay, this.failures.get(name)?.id)
    });
    const { group, version, plural, namespace } = this.resources.type;
    this.informer = new KubernetesInformer<CustomResource>(this.store.getParameters(), {
      group,
      version,
      plural,
      namespace
    });
    this.informer.on("add", resource => this.onChange(resource));
    this.informer.on("update", resource => this.onChange(resource));
    this.informer.on("delete", resource => {
      this.attempted.delete(resource.metadata.name);
      this.failures.delete(resource.metadata.name);
    });
    await this.informer.start();
    this.countFormerFields();
    this.resyncTimer = setInterval(() => this.resync(), this.options.resyncPeriod);
    this.resyncTimer.unref?.();
  }

  /**
   * Stop watching and reconciling
   * @returns once the reconciliations in progress are done
   */
  async stop(): Promise<void> {
    clearInterval(this.resyncTimer);
    await this.informer?.stop();
    await this.queue?.stop();
    this.informer = undefined;
    this.queue = undefined;
  }

  /**
   * Model of a resource this controller handles (subclasses share the resources of their root model): the recorded one,
   * else the one the resource names
   *
   * A resource with the finalizer was handled before: when it names a model nobody reconciles, it is still an object of
   * this model.
   * @param resource - the resource
   * @returns the model identifier, null when the resource names a model that does not exist here, undefined when it is
   * not for this controller
   */
  protected modelOf(resource: CustomResource): string | null | undefined {
    const recorded = this.filter.recordedType(resource);
    if (recorded) return this.filter.belongsToModel(recorded) ? recorded : undefined;
    const declared = resource.metadata.annotations?.[TYPE_ANNOTATION];
    if (this.filter.belongsToModel(declared)) return this.filter.canonicalType(declared);
    if (this.options.handlesUnclaimed?.(declared) === false) return undefined;
    if (this.hasFinalizer(resource)) return useModelId(this.model);
    return this.filter.canonicalType(declared) ? undefined : null;
  }

  /**
   * Whether the annotation of a resource names another model than the recorded one
   * @param resource - the resource
   * @param model - the model of the resource
   * @returns true when the model was changed
   */
  protected isModelChanged(resource: CustomResource, model = this.filter.recordedType(resource)): boolean {
    return !!model && this.filter.canonicalType(resource.metadata.annotations?.[TYPE_ANNOTATION]) !== model;
  }

  /**
   * Whether a resource has the finalizer of the operator
   * @param resource - the resource
   * @returns true when it has
   */
  protected hasFinalizer(resource: CustomResource): boolean {
    const { finalizer } = this.options;
    return !!finalizer && !!resource.metadata.finalizers?.includes(finalizer);
  }

  /**
   * Whether a resource was reconciled by an earlier version, and has fields only the application writes in its spec: they
   * may tell what was created for it
   * @param resource - the resource
   * @returns true when it is, until its model is recorded
   */
  protected isFormer(resource: CustomResource): boolean {
    return (
      resource.status?.[TYPE_STATUS] === undefined &&
      (this.hasFinalizer(resource) || resource.status?.observedGeneration !== undefined) &&
      this.filter.formerFields(resource).length > 0
    );
  }

  /**
   * Tell how many objects have fields to copy in the status
   */
  protected countFormerFields(): void {
    if (!this.store.getParameters().serverFieldsFromSpec) return;
    const former = this.informer!.list().filter(r => this.modelOf(r) !== undefined && this.isFormer(r));
    this.options.onFormerFields?.(former.length);
  }

  /**
   * Copy in the status the fields of a resource of an earlier version, or refuse it: without them, what the application
   * created for it would be created again, or left behind
   * @param resource - the resource
   * @returns the resource to use, undefined when it is refused
   */
  protected async acceptFormer(resource: CustomResource): Promise<CustomResource | undefined> {
    if (!this.isFormer(resource)) return resource;
    const { name, generation } = resource.metadata;
    const fields = describeNames(this.filter.formerFields(resource));
    if (this.store.getParameters().serverFieldsFromSpec) {
      const conditions = setCondition(resource.status?.conditions, {
        type: COPIED_CONDITION,
        status: "True",
        reason: "EarlierVersion",
        message: `Copied from the spec to the status: ${fields}`,
        observedGeneration: generation
      });
      return this.filter.copyFormerFields(resource, conditions);
    }
    const message =
      `Nothing is done while these fields, that only the application writes, are in the spec and not in the status: ${fields}. ` +
      "If the application did not write them, remove them from the spec. If an earlier version of the application did, " +
      "set `serverFieldsFromSpec: true` on the store";
    const condition = { type: "Ready", status: "False", reason: "NotMigrated", message } as const;
    if (await this.writeStatus(name, generation!, condition)) this.options.onWarning?.(name, message);
    return undefined;
  }

  /**
   * Queue every object of the model
   */
  resync(): void {
    if (this.informer) this.countFormerFields();
    for (const resource of this.informer?.list() ?? []) {
      if (this.modelOf(resource) !== undefined) this.enqueue(resource.metadata.name);
    }
  }

  /**
   * Queue an object
   * @param name - the resource name
   */
  protected enqueue(name: string): void {
    this.queue?.add(name);
    this.options.onQueueDepth?.(this.queue?.depth ?? 0);
  }

  /**
   * Queue a changed object, unless its spec is already reconciled
   * @param resource - the resource
   */
  protected onChange(resource: CustomResource): void {
    if (this.modelOf(resource) === undefined) return;
    const { name, generation, deletionTimestamp } = resource.metadata;
    const reported = resource.status?.conditions?.some(
      (c: ResourceCondition) => c.type === MODEL_CONDITION && c.status === "False"
    );
    // Changing the annotation does not change the generation
    if (!deletionTimestamp && generation !== undefined && this.isModelChanged(resource) === !!reported) {
      // Being or already reconciled: a failure is retried by the queue backoff
      if (this.attempted.get(name) === generation) return;
      const ready = resource.status?.conditions?.find((c: ResourceCondition) => c.type === "Ready");
      // Reconciled before this operator started
      const done = resource.status?.observedGeneration === generation && ready?.status === "True";
      if (done && !this.isFormer(resource)) return;
    }
    this.enqueue(name);
  }

  /**
   * Reconcile or finalize an object
   * @param name - the resource name
   * @returns the reconcile result
   */
  protected async process(name: string): Promise<WorkResult> {
    this.options.onQueueDepth?.(this.queue?.depth ?? 0);
    let resource: CustomResource | undefined;
    try {
      resource = await this.resources.get(name);
    } catch (err) {
      if (isApiStatus(err, 404)) return;
      throw err;
    }
    const model = this.modelOf(resource);
    if (model === undefined) return;
    resource = await this.acceptFormer(resource);
    if (!resource) return;
    if (resource.metadata.deletionTimestamp) {
      return this.finalize(resource, model);
    }
    const generation = resource.metadata.generation!;
    if (model === null) {
      const message = `The annotation ${TYPE_ANNOTATION} names a model these resources do not hold: ${describeNames([
        resource.metadata.annotations![TYPE_ANNOTATION]
      ])}`;
      const condition = { type: "Ready", status: "False", reason: "UnknownModel", message } as const;
      if (await this.writeStatus(name, generation, condition)) this.options.onWarning?.(name, message);
      return;
    }
    this.attempted.set(name, generation);
    // Before anything is created for the object
    await this.recordModel(resource, model);
    const { finalizer } = this.options;
    if (finalizer && !this.hasFinalizer(resource)) {
      await this.update(name, current => {
        if (current.metadata.finalizers?.includes(finalizer)) return false;
        current.metadata.finalizers = [...(current.metadata.finalizers ?? []), finalizer];
        return true;
      });
    }
    const invalid = this.validate(resource, model);
    if (invalid) {
      // Not tried again before its author changes it
      const condition = { type: "Ready", status: "False", reason: "InvalidResource", message: invalid } as const;
      if (await this.writeStatus(name, generation, condition)) this.options.onWarning?.(name, invalid);
      return;
    }
    const start = Date.now();
    try {
      const object = this.filter.fromResource(resource, model) as unknown as Reconcilable;
      const result = await object.reconcile();
      this.failures.delete(name);
      this.options.onReconciled?.("success", Date.now() - start);
      await this.writeStatus(name, generation, { type: "Ready", status: "True", reason: "Reconciled" });
      return result;
    } catch (err) {
      this.options.onReconciled?.("error", Date.now() - start);
      await this.writeFailure(name, generation, "ReconcileError", err);
      throw err;
    }
  }

  /**
   * Check the spec of a resource with the input schema of its model, as the body of a request
   *
   * The definition is checked by the API server, but it is a simplified schema, shared by the subclasses.
   * @param resource - the resource
   * @param model - its model
   * @returns what is wrong, undefined for a valid resource
   */
  protected validate(resource: CustomResource, model: string): string | undefined {
    const schema = useModelMetadata(useModel(model)).Schemas?.Input;
    if (!schema) return undefined;
    const input = this.filter.toInput(resource);
    try {
      validateSchemaDefinition(schema, input);
      return undefined;
    } catch (err) {
      /* v8 ignore start */
      if (!(err instanceof ValidationError)) throw err;
      /* v8 ignore stop */
      // The key is the name of the resource, the status fields are not in its spec
      const errors = err.errors.filter(
        ({ keyword, instancePath, params }) =>
          !(keyword === "required" && !instancePath && this.filter.isManaged(params!.missingProperty))
      );
      const text = errors
        .slice(0, 10)
        .map(
          ({ instancePath, message, params }) =>
            `${instancePath || "/"} ${message}${params?.additionalProperty ? `: ${describeNames([params.additionalProperty])}` : ""}`
        )
        .join("; ")
        .slice(0, MAX_MESSAGE);
      return text || undefined;
    }
  }

  /**
   * Tell in the status that an object failed: the text of an error made for the user, else a fixed one with the
   * identifier of the error in the log
   * @param name - the resource name
   * @param generation - the generation of the resource
   * @param reason - the reason of the condition
   * @param err - the error
   */
  protected async writeFailure(name: string, generation: number, reason: string, err: unknown): Promise<void> {
    const text = String(err);
    const previous = this.failures.get(name);
    const id = previous?.text === text ? previous.id : randomUUID();
    this.failures.set(name, { text, id });
    const message = isUserError(err)
      ? err.message.slice(0, MAX_MESSAGE)
      : `Internal error, see the log of the operator with the identifier ${id}`;
    await this.writeStatus(name, generation, { type: "Ready", status: "False", reason, message }).catch(() => {});
  }

  /**
   * Record the model of a resource in its status, and tell when the resource names another one since or gives fields
   * that are ignored
   * @param resource - the resource
   * @param model - its model
   */
  protected async recordModel(resource: CustomResource, model: string): Promise<void> {
    const { name, generation } = resource.metadata;
    const changed = this.isModelChanged(resource, model);
    const problem = changed
      ? {
          reason: "ModelChanged",
          message:
            `The annotation ${TYPE_ANNOTATION} was changed: the resource stays a ${model}. ` +
            "Delete it and create another one to change its model"
        }
      : undefined;
    const fields = this.filter.ignoredFields(resource);
    const ignored = fields.length
      ? {
          reason: "FieldsIgnored",
          message: `Only the application sets these fields, they are ignored: ${describeNames(fields)}`
        }
      : undefined;
    const written = await this.update(
      name,
      current => {
        const conditions = reportCondition(
          reportCondition(current.status?.conditions, MODEL_CONDITION, generation!, problem),
          FIELDS_CONDITION,
          generation!,
          ignored
        );
        const status = { ...current.status, [TYPE_STATUS]: model, ...(conditions.length ? { conditions } : {}) };
        if (JSON.stringify(status) === JSON.stringify(current.status)) return false;
        current.status = status;
        return true;
      },
      true
    );
    if (written && problem) this.options.onWarning?.(name, problem.message);
    if (written && written.status?.[TYPE_STATUS] !== model) {
      const { plural, group } = this.resources.type;
      this.options.onWarning?.(
        name,
        `The CustomResourceDefinition ${plural}.${group} does not keep the model of the resources in their status: ` +
          "apply the one of `webda kubernetes crd export`"
      );
    }
  }

  /**
   * Call `finalize` of an object being deleted, then remove the finalizer
   * @param resource - the resource
   * @param model - its model, always known with the finalizer
   */
  protected async finalize(resource: CustomResource, model: string | null): Promise<void> {
    const { finalizer } = this.options;
    if (!finalizer || !this.hasFinalizer(resource)) return;
    const object = this.filter.fromResource(resource, model!) as unknown as Reconcilable;
    try {
      await object.finalize?.();
    } catch (err) {
      await this.writeFailure(resource.metadata.name, resource.metadata.generation!, "FinalizeError", err);
      throw err;
    }
    await this.update(resource.metadata.name, current => {
      if (!current.metadata.finalizers?.includes(finalizer)) return false;
      current.metadata.finalizers = current.metadata.finalizers.filter(f => f !== finalizer);
      return true;
    });
  }

  /**
   * Read, change and replace a resource, again on conflict
   * @param name - the resource name
   * @param change - change the resource, false when there is nothing to write
   * @param status - write the status subresource instead of the resource
   * @returns the resource as stored, undefined when nothing was written
   */
  protected async update(
    name: string,
    change: (resource: CustomResource) => boolean,
    status: boolean = false
  ): Promise<CustomResource | undefined> {
    for (let attempt = 1; ; attempt++) {
      let current: CustomResource;
      try {
        current = await this.resources.get(name);
      } catch (err) {
        // Deleted meanwhile
        if (isApiStatus(err, 404)) return;
        throw err;
      }
      if (!change(current)) return;
      try {
        return await (status ? this.resources.replaceStatus(current) : this.resources.replace(current));
      } catch (err) {
        if (isApiStatus(err, 404)) return;
        if (!isApiStatus(err, 409) || attempt >= this.options.maxRetries) throw err;
      }
    }
  }

  /**
   * Write the observed generation and a condition in the status
   * @param name - the resource name
   * @param generation - the generation reconciled
   * @param condition - the condition
   * @returns whether the status changed
   */
  protected async writeStatus(
    name: string,
    generation: number,
    condition: Omit<ResourceCondition, "lastTransitionTime" | "observedGeneration">
  ): Promise<boolean> {
    const written = await this.update(
      name,
      current => {
        const status = {
          ...current.status,
          observedGeneration: generation,
          conditions: setCondition(current.status?.conditions, { ...condition, observedGeneration: generation })
        };
        if (JSON.stringify(status) === JSON.stringify(current.status)) return false;
        current.status = status;
        return true;
      },
      true
    );
    return !!written;
  }
}

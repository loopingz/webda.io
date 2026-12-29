import { useCoreEvents, type CoreEvents } from "../events/events.js";
import { Service } from "../services/service.js";
import { ServiceParameters } from "./serviceparameters.js";
import { CoreModel } from "../models/coremodel.model.js";
import type { JSONSchema7 } from "json-schema";
import type { ReadOnly } from "@webda/models";
import { escape, QueryValidator } from "@webda/ql";
import * as WebdaError from "../errors/errors.js";
import { assertFilterOnly, assertVisibleFields, checkModelPermission } from "../models/permissions.js";
import { useApplication, useModel } from "../application/hooks.js";
import { useModelMetadata } from "../core/hooks.js";
import { useContext } from "../contexts/execution.js";
import type { OperationContext } from "../contexts/operationcontext.js";
import { authenticatedSession } from "../session/session.js";
import { hasSchema, registerSchema } from "../schemas/hooks.js";
import { parseSubjectKey, registerOperation, serializeSubjectKey, type OperationSubject } from "../core/operations.js";
import { isModelRestricted } from "../models/restrict.js";
import { isInternalModel } from "./domainservice.service.js";
import { createOperationFilter } from "./operationstransport.js";
import { operationPatternMatches } from "./featureflags.js";
import type { OperationRule } from "../core/operationrules.js";

/**
 * Represents a single audit log entry
 */
export class AuditEntry extends CoreModel {
  /**
   * Storage namespace: an application record holding the key of one of these does not prevent its creation
   */
  static StorageNamespace = "AuditEntry";
  /**
   * Operation ID
   */
  operationId: string;
  /**
   * Whether success is enabled
   */
  success: boolean;
  /**
   * Error
   */
  error?: string;
  /**
   * User ID, `system` for a call that ran as the system (a cron, a command, code elevated with `runAsSystem`)
   */
  userId?: string;
  /**
   * Identifier of the model the operation targeted, e.g. `WebdaSample/Post`
   */
  subjectModel?: string;
  /**
   * Canonical primary key of the targeted object (see `serializeSubjectKey`)
   */
  subjectKey?: string;
  /**
   * Timestamp
   */
  timestamp: Date;

  /**
   * How the call came in (`http`, `graphql`, `grpc`, `mcp`, `cli`, `cron`, `async`...), `internal` for a call made by
   * code
   */
  transport?: string;

  /**
   * How long the call took, in milliseconds
   */
  duration?: number;

  /**
   * The arguments of the call, their secrets masked: recorded with the `recordInput` parameter
   */
  input?: unknown[];
}

/**
 * What an operation event tells of a call, beside its operation, user, error and subject
 */
export type AuditCallDetails = Pick<AuditEntry, "transport" | "duration" | "input">;

/**
 * Whether a successful operation ends the life of its subject
 * @param operationId - the operation identifier
 * @returns true for the delete operation of a model (`<Model>.Delete`)
 */
function closesSubject(operationId: string): boolean {
  return operationId.endsWith(".Delete");
}

/**
 * Parameters for the AuditService
 */
export class AuditServiceParameters extends ServiceParameters {
  /**
   * List of operations to include/exclude.
   * Supports wildcards and negation: ["*", "!User.Delete"]
   * @default ["*"]
   */
  operations?: string[];

  /**
   * Audit level filter:
   *  - "all"     — audit everything (default)
   *  - "write"   — everything except read operations (Get, List, Query)
   *  - "failure" — only failed operations
   *
   * The successful delete of an object (`<Model>.Delete`) is recorded at every level when the operation is
   * included: it ends the history a later object with the same key can read.
   * @default "all"
   */
  level?: "all" | "write" | "failure";

  /**
   * Record the arguments of each call in its entry, their secrets masked (`input`). Off by default: an input can be
   * large, and holds what the caller sent
   * @default false
   */
  recordInput?: boolean;

  /**
   * WebdaQL query evaluated against the session, required for global (`Audit.Query`)
   * and other-user (`Audit.Actor`) reads, and for the history of an object that no
   * longer exists. Unset means nobody.
   * @example "roles CONTAINS 'admin'"
   */
  readPermission?: string;

  /**
   * Register the `Audit.Subject`, `Audit.Actor` and `Audit.Query` operations, which
   * the REST/GraphQL transports then expose. Off by default so adding the service
   * never publishes the audit trail by surprise.
   * @default false
   */
  exposeReadOperations?: boolean;

  /**
   * Check if an operation is included by this configuration
   * @param operationId - the operation identifier
   * @returns true if the operation is included
   */
  isIncluded(operationId: string): boolean {
    return createOperationFilter(this.operations)(operationId);
  }
}

/**
 * Read-only operation suffixes excluded from "write" level auditing
 */
const READ_SUFFIXES = ["Get", "List", "Query"];

/**
 * The audit log's own read operations, treated as reads by the "write" level
 */
const AUDIT_READ_OPERATIONS = ["Audit.Subject", "Audit.Actor", "Audit.Query"];

/**
 * Page size of the audit read operations
 */
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;

/**
 * Pagination properties shared by the read operation requests
 */
const PAGINATION_PROPERTIES: Record<string, JSONSchema7> = {
  limit: { type: "number" },
  continuationToken: { type: "string" }
};

/**
 * Request schemas of the read operations, registered in resolve()
 */
const AUDIT_SCHEMAS: Record<string, JSONSchema7> = {
  auditSubjectRequest: {
    type: "object",
    properties: { model: { type: "string" }, key: { type: ["string", "number", "object"] }, ...PAGINATION_PROPERTIES },
    required: ["model", "key"]
  },
  auditActorRequest: {
    type: "object",
    properties: { userId: { type: "string" }, ...PAGINATION_PROPERTIES }
  },
  auditQueryRequest: {
    type: "object",
    // WebdaQL: parsed, never rendered, and compared with entries the server wrote: not sanitized
    properties: { q: <JSONSchema7>{ type: "string", "x-webda-sanitize": "none" }, ...PAGINATION_PROPERTIES }
  }
};

/**
 * Audit service implementation
 * @WebdaModda AuditService
 *
 * Service that listens to operation success/failure events and records audit entries.
 * Entries are saved through the AuditEntry repository (the store the AuditEntry model is
 * mapped to, the default store otherwise), before the caller gets its answer: `callOperation`
 * waits for the listeners of its events.
 *
 * With `exposeReadOperations: true` it also registers the read operations
 * `Audit.Subject` (history of an object), `Audit.Actor` (activity of a user) and
 * `Audit.Query` (whole log), guarded by the object's `canAct("audit")` or the
 * `readPermission` parameter.
 */
export class AuditService extends Service<AuditServiceParameters> {
  /**
   * Parsed readPermission, undefined without it: nobody has the permission
   */
  protected readPermissionQuery?: QueryValidator;

  /**
   * Unsubscribe functions of the core event listeners
   */
  protected unsubscribers: (() => void)[] = [];

  /**
   * Remove the core event listeners
   */
  protected unsubscribe(): void {
    for (const off of this.unsubscribers.splice(0)) {
      off();
    }
  }

  /**
   * The operations must not run without being recorded
   * @override
   */
  isCritical(): boolean {
    return true;
  }

  /**
   * Stop recording audit entries
   */
  async stop(): Promise<void> {
    this.unsubscribe();
    await super.stop();
  }

  /**
   * Subscribe to operation success and failure events for audit logging
   * @returns this for chaining
   */
  resolve(): this {
    super.resolve();
    this.parameters.with(({ readPermission }) => {
      this.readPermissionQuery = readPermission ? new QueryValidator(readPermission) : undefined;
    });
    this.unsubscribe();
    this.unsubscribers.push(
      useCoreEvents("Webda.OperationFailure", evt => this.onOperation(evt, evt.error)),
      useCoreEvents("Webda.OperationSuccess", evt => this.onOperation(evt))
    );
    if (this.parameters.exposeReadOperations) {
      this.registerReadOperations();
    }
    return this;
  }

  /**
   * Record the end of an operation, unless it ran in dry mode
   * @param evt - the event of the operation
   * @param error - the error of a failed operation
   */
  protected async onOperation(evt: CoreEvents["Webda.OperationSuccess"], error?: Error): Promise<void> {
    if (evt.dryRun) return;
    const { context } = evt;
    await this.addAuditEntry(evt.operationId, context.getCurrentUserId(), error, evt.subject, {
      transport: context.getTransport(),
      duration: evt.duration,
      input: this.parameters.recordInput ? evt.arguments : undefined
    });
  }

  /**
   * Determine whether the given operation should be audited
   * based on include/exclude filters and level configuration.
   * @param operationId - the operation identifier
   * @param success - whether the operation succeeded
   * @returns true if this operation should be audited
   */
  shouldAudit(operationId: string, success: boolean): boolean {
    // Check include/exclude filter
    if (!this.parameters.isIncluded(operationId)) {
      return false;
    }
    // Check level filter
    const level = this.parameters.level ?? "all";
    if (level === "failure") {
      return !success;
    }
    if (level === "write") {
      const suffix = operationId.split(".").pop() ?? "";
      return !READ_SUFFIXES.includes(suffix) && !AUDIT_READ_OPERATIONS.includes(operationId);
    }
    return true;
  }

  /**
   * Create and store an audit entry for the given operation context and optional error
   * @param operationId - the operation identifier
   * @param userId - the user identifier (may be undefined for anonymous)
   * @param err - the error if the operation failed
   * @param subject - the object the operation targeted, if any
   * @param details - how the call came in and how long it took
   */
  async addAuditEntry(
    operationId: string,
    userId?: string,
    err?: Error,
    subject?: OperationSubject,
    details: AuditCallDetails = {}
  ): Promise<void> {
    const success = err === undefined;
    // The delete of an object ends the history of its key: it is recorded whatever the level
    const closes = success && subject !== undefined && closesSubject(operationId);
    if (!this.shouldAudit(operationId, success) && !(closes && this.parameters.isIncluded(operationId))) {
      return;
    }
    const entry = new AuditEntry();
    Object.assign(entry, details);
    entry.operationId = operationId;
    entry.success = success;
    entry.userId = userId;
    entry.timestamp = new Date();
    entry.subjectModel = subject?.model;
    entry.subjectKey = subject?.key;
    if (err) {
      entry.error = err.message;
    }
    await entry.save();
  }

  /**
   * @override
   */
  getOperationRules(): OperationRule[] {
    return [
      {
        name: `The operations of ${this.getName()}`,
        patterns: this.parameters.operations.map(p => p.replace(/^!/, "")),
        matches: operationPatternMatches
      }
    ];
  }

  /**
   * Register the request schemas and the Audit.Subject / Audit.Actor / Audit.Query operations
   */
  protected registerReadOperations(): void {
    const appSchemas = useApplication().getSchemas();
    for (const [name, schema] of Object.entries(AUDIT_SCHEMAS)) {
      if (!hasSchema(name)) {
        registerSchema(name, schema);
      }
      appSchemas[name] ??= schema;
    }
    const service = this.getName();
    registerOperation("Audit.Subject", {
      service,
      method: "subjectEntries",
      input: "auditSubjectRequest",
      summary: "Audit entries of an object",
      tags: ["Audit"]
    });
    registerOperation("Audit.Actor", {
      service,
      method: "actorEntries",
      input: "auditActorRequest",
      summary: "Audit entries of a user",
      tags: ["Audit"]
    });
    registerOperation("Audit.Query", {
      service,
      method: "queryEntries",
      input: "auditQueryRequest",
      summary: "Query the audit log",
      tags: ["Audit"]
    });
  }

  /**
   * Check the readPermission query against the current session
   * @param context - the operation context
   * @returns true if the session matches readPermission
   */
  hasReadPermission(context: OperationContext): boolean {
    return this.readPermissionQuery?.eval(authenticatedSession(context.getSession())) ?? false;
  }

  /**
   * Query the audit entries matching a filter, newest first
   * @param filter - WebdaQL filter (may be empty)
   * @param limit - page size, clamped to 1..200 (default 50)
   * @param continuationToken - token of the previous page
   * @returns the page of entries
   */
  protected async findEntries(
    filter: string,
    limit?: number,
    continuationToken?: string
  ): Promise<{ results: ReadOnly<AuditEntry>[]; continuationToken?: string }> {
    const pageSize = Math.min(Math.max(Math.floor(Number(limit)) || DEFAULT_PAGE_SIZE, 1), MAX_PAGE_SIZE);
    let query = `${filter} ORDER BY timestamp DESC LIMIT ${pageSize}`;
    if (continuationToken) {
      query += escape([" OFFSET ", ""], [continuationToken]);
    }
    const res = await AuditEntry.query(query);
    return { results: res.results, continuationToken: res.continuationToken || undefined };
  }

  /**
   * Audit entries of one object (`Audit.Subject`)
   *
   * Allowed when the model's `canAct(context, "audit", subject)` is true. When the object
   * does not exist (deleted or never created), `readPermission` is required, otherwise 404.
   * Without `readPermission` the entries are those of the object itself: an object created with the key of a
   * deleted one does not give access to what was recorded before that delete.
   * A model whose reads are kept out of the domain (`@Restrict`, or one of `INTERNAL_MODELS`) also requires
   * `readPermission`: without it the answer is the one of an unknown model, whether the key exists or not.
   * @param model - model identifier, e.g. `WebdaSample/Post`
   * @param key - primary key: scalar, object of key fields, or canonical JSON array
   * @param limit - page size
   * @param continuationToken - token of the previous page
   * @returns the page of entries
   */
  async subjectEntries(model: string, key: unknown, limit?: number, continuationToken?: string) {
    const context = useContext<OperationContext>();
    let modelClass: any;
    try {
      modelClass = useModel(model);
    } catch {
      throw new WebdaError.NotFound("Object not found");
    }
    const modelId = useApplication().getModelId(modelClass);
    if (
      !modelId ||
      ((isModelRestricted(modelClass, "get") || isInternalModel(modelClass)) && !this.hasReadPermission(context))
    ) {
      throw new WebdaError.NotFound("Object not found");
    }
    const pkFields: string[] = useModelMetadata(modelClass)?.PrimaryKey ?? ["uuid"];
    const ref = parseSubjectKey(pkFields, key);
    if (ref === undefined) {
      throw new WebdaError.BadRequest("Invalid subject key");
    }
    let instance: any;
    try {
      instance = await modelClass.ref(ref).get();
    } catch {
      // Repositories throw when the object does not exist
    }
    if (instance && !instance.isDeleted?.()) {
      try {
        // Same rule as every model operation: unreadable answers like a missing object, readable but refused is 403,
        // and a model without canAct is unreadable
        await checkModelPermission(instance, context, "audit", modelClass, "get");
      } catch (err) {
        if (WebdaError.isNotFound(err) && this.hasReadPermission(context)) {
          // readPermission may see that the object exists
          throw new WebdaError.Forbidden("Action audit not allowed");
        }
        throw err;
      }
    } else if (!this.hasReadPermission(context)) {
      throw new WebdaError.NotFound("Object not found");
    }
    let filter = escape(
      ["subjectModel = ", " AND subjectKey = ", ""],
      [modelId, serializeSubjectKey(pkFields, ref)]
    ) as string;
    if (!this.hasReadPermission(context)) {
      // The history belongs to the object, not to its key: what precedes the last delete of the key is the history
      // of another object
      const closed = (await this.findEntries(`${filter} AND success = TRUE AND operationId LIKE '%.Delete'`, 1))
        .results[0]?.timestamp;
      if (closed) {
        filter += escape([" AND timestamp > ", ""], [new Date(closed).toISOString()]);
      }
    }
    return this.findEntries(filter, limit, continuationToken);
  }

  /**
   * Audit entries of one user (`Audit.Actor`)
   *
   * A logged-in user can read their own entries; anyone else needs `readPermission`.
   * @param userId - the user, defaults to the current user
   * @param limit - page size
   * @param continuationToken - token of the previous page
   * @returns the page of entries
   */
  async actorEntries(userId?: string, limit?: number, continuationToken?: string) {
    const context = useContext<OperationContext>();
    const current = context.getCurrentUserId();
    const target = userId || current;
    if (!target || (target !== current && !this.hasReadPermission(context))) {
      throw new WebdaError.Forbidden("Audit not allowed");
    }
    return this.findEntries(escape(["userId = ", ""], [target]), limit, continuationToken);
  }

  /**
   * Query the whole audit log (`Audit.Query`), requires `readPermission`
   *
   * Only the filter part of `q` is used; ordering and paging are fixed.
   * @param q - WebdaQL filter over the entry fields
   * @param limit - page size
   * @param continuationToken - token of the previous page
   * @returns the page of entries
   */
  async queryEntries(q?: string, limit?: number, continuationToken?: string) {
    const context = useContext<OperationContext>();
    if (!this.hasReadPermission(context)) {
      throw new WebdaError.Forbidden("Audit not allowed");
    }
    let filter = "";
    if (q) {
      let query: QueryValidator;
      try {
        query = new QueryValidator(q);
      } catch {
        throw new WebdaError.BadRequest("Query syntax error");
      }
      // A filter only: a DELETE or UPDATE must not run as its WHERE
      assertFilterOnly(query);
      assertVisibleFields(query, AuditEntry);
      // The literals are compared as written: an entry is recorded by the server, its texts are not sanitized
      filter = query.getExpression().toString();
    }
    return this.findEntries(filter, limit, continuationToken);
  }
}

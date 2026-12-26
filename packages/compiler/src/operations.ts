import { JSONSchema7 } from "json-schema";
import { WebdaModule, ModelMetadata, OperationAccessDefinition, ServiceMetadata } from "./definition.js";
import { useLog } from "@webda/workout";
import { operationIdSegment } from "@webda/utils";

/**
 * Version of the format of the exported operations: since 2, each entry has the access rules of its operation
 *
 * `AsyncJobService` of `@webda/async` only trusts the entries of the version it knows, change both.
 */
export const OPERATIONS_FORMAT = 2;

/**
 * Format for exported operations
 */
export interface OperationsExportFormat {
  /**
   * Version of the format, see {@link OPERATIONS_FORMAT}
   */
  format: number;
  /**
   * Operations
   */
  operations: { [key: string]: OperationEntry };
  /**
   * Schemas
   */
  schemas: { [key: string]: JSONSchema7 };
}

/**
 * Operation entry interface
 */
export interface OperationEntry {
  /**
   * Unique identifier
   */
  id: string;
  /**
   * Input
   */
  input: string;
  /**
   * Output
   */
  output: string;
  /**
   * REST, `false` when this transport does not serve the operation
   */
  rest?: { method: string; path: string; body?: string } | false;
  /**
   * GraphQL, `false` when this transport does not serve the operation
   */
  graphql?: false;
  /**
   * gRPC, `false` when this transport does not serve the operation
   */
  grpc?: false;
  /**
   * MCP, `false` when this transport does not serve the operation
   */
  mcp?: false;
  /**
   * Feature flag
   */
  featureFlag?: string | true;
  /**
   * Permission query
   */
  permission?: string;
  /**
   * No transport serves the operation
   */
  hidden?: true;
  /**
   * Second factor freshness
   */
  maxMfaAge?: number | string;
}

/**
 * Standard CRUD action names that map to DomainService operations
 */
const CRUD_ACTIONS = new Set(["create", "update", "delete", "get", "query"]);

/**
 * Generate operations from a WebdaModule
 *
 * This replicates at compile time what DomainService.initOperations() does at runtime.
 * It derives operations from model Actions metadata and service/bean operation schemas, without what `@Restrict`
 * keeps out of the domain.
 *
 * @param mod The merged WebdaModule (including dependencies)
 * @returns OperationsExportFormat with operations and referenced schemas
 */
export function generateOperations(mod: WebdaModule): OperationsExportFormat {
  const result: OperationsExportFormat = {
    format: OPERATIONS_FORMAT,
    operations: {},
    schemas: {}
  };

  // Process model operations
  if (mod.models) {
    for (const modelKey of Object.keys(mod.models)) {
      processModelOperations(mod, modelKey, mod.models[modelKey], result);
    }
  }

  closeUnrecordedActions(mod, result);

  // Process service/bean operations from schemas
  processServiceOperations(mod, result);

  return result;
}

/**
 * Close the actions of the modules built before the access options of the actions were recorded: the application that
 * loads the export has nothing else to check a caller with, so only the system may call them
 * @param mod - the Webda module
 * @param result - the export to complete
 */
function closeUnrecordedActions(mod: WebdaModule, result: OperationsExportFormat): void {
  for (const [modelKey, model] of Object.entries(mod.models ?? {})) {
    const shortId = modelKey.split("/").pop();
    const ids = model.ActionsAccess
      ? []
      : Object.keys(model.Actions ?? {})
          .filter(action => !CRUD_ACTIONS.has(action))
          .map(action => `${shortId}.${capitalize(action)}`);
    for (const { attribute, behavior } of model.Relations?.behaviors ?? []) {
      const metadata = mod.behaviors?.[behavior];
      if (!metadata || metadata.ActionsAccess) continue;
      const prefix = `${shortId}.${operationIdSegment(attribute)}`;
      ids.push(...Object.keys(metadata.Actions ?? {}).map(action => `${prefix}.${capitalize(action)}`));
    }
    // Without what `@Restrict` left out
    for (const id of ids.filter(id => result.operations[id])) {
      useLog(
        "WARN",
        `Operation ${id} is exported for the system only: its module does not have its access options, build it again`
      );
      Object.assign(result.operations[id], { hidden: true, permission: "FALSE" });
    }
  }
}

/**
 * What `@Restrict` keeps out of the domain on a model: its own restrictions and those of its ancestors, which another
 * module may declare, up to the nearest one that replaces them
 * @param mod - the Webda module
 * @param model - the model metadata
 * @returns a predicate on the operation names
 */
export function restrictionsOf(mod: WebdaModule, model: ModelMetadata): (name: string) => boolean {
  const names = new Set<string>();
  // Nearest first
  for (const current of [model, ...(model.Ancestors ?? []).map(ancestor => mod.models?.[ancestor])]) {
    const restrict = current?.Restrict;
    if (restrict === true) return () => true;
    if (!Array.isArray(restrict)) continue;
    restrict.forEach(name => names.add(name));
    if (current?.RestrictReplace === true && restrict.length) break;
  }
  return name => names.has(name);
}

/**
 * Process operations for a single model
 * @param mod - the Webda module
 * @param modelKey - the model identifier
 * @param model - the model metadata
 * @param result - the result to populate
 */
function processModelOperations(
  mod: WebdaModule,
  modelKey: string,
  model: ModelMetadata,
  result: OperationsExportFormat
) {
  const shortId = modelKey.split("/").pop();
  const plural = model.Plural || shortId + "s";
  const actions = model.Actions || {};
  const actionNames = Object.keys(actions);
  const isRestricted = restrictionsOf(mod, model);

  const pkFields = model.PrimaryKey?.length ? model.PrimaryKey : ["uuid"];

  // CRUD operations: update brings patch, each restricted by its own name
  const crud = actionNames
    .filter(action => CRUD_ACTIONS.has(action))
    .flatMap(action => (action === "update" ? ["update", "patch"] : [action]))
    .filter(action => !isRestricted(action));
  for (const action of crud) {
    const capitalized = action.charAt(0).toUpperCase() + action.slice(1);

    switch (action) {
      case "create":
        addOperation(result, `${shortId}.${capitalized}`, {
          output: modelKey
        });
        addModelSchema(mod, modelKey, result);
        break;
      case "update":
        addOperation(result, `${shortId}.${capitalized}`, {
          input: "uuidRequest",
          output: modelKey
        });
        addModelSchema(mod, modelKey, result);
        break;
      case "patch":
      case "delete":
        addOperation(result, `${shortId}.${capitalized}`, {
          input: "uuidRequest"
        });
        break;
      case "get":
        addOperation(result, `${shortId}.${capitalized}`, {
          input: "uuidRequest",
          output: modelKey
        });
        addModelSchema(mod, modelKey, result);
        break;
      case "query":
        addOperation(result, `${plural}.Query`, {
          input: "searchRequest"
        });
        break;
    }
  }

  // Custom action operations
  for (const action of actionNames) {
    if (CRUD_ACTIONS.has(action) || isRestricted(action)) {
      continue;
    }
    const capitalized = action.charAt(0).toUpperCase() + action.slice(1);
    const id = `${shortId}.${capitalized}`;
    const inputSchema = `${modelKey}.${action}.input`;
    const outputSchema = `${modelKey}.${action}.output`;

    const entry: Partial<OperationEntry> = {};
    // Instance actions take the object uuid then their parameters; global (static) ones their own input schema
    if (!actions[action].global) {
      if (mod.schemas?.[inputSchema]) {
        entry.input = `${modelKey}.${action}.request`;
        result.schemas[entry.input] = actionRequestSchema(`${modelKey}.${action}`, mod.schemas[inputSchema], pkFields);
      } else {
        entry.input = `${modelKey}.primaryKey`;
        result.schemas[entry.input] = actionRequestSchema(
          `${modelKey}.${action}`,
          { type: "object", properties: {} },
          pkFields
        );
      }
    } else if (mod.schemas?.[inputSchema]) {
      entry.input = inputSchema;
      result.schemas[inputSchema] = mod.schemas[inputSchema];
    }
    if (mod.schemas?.[outputSchema]) {
      entry.output = outputSchema;
      result.schemas[outputSchema] = mod.schemas[outputSchema];
    }
    entry.rest = actionRest(
      actions[action],
      action,
      mod.schemas?.[inputSchema],
      actions[action].global ? [] : pkFields
    );
    Object.assign(entry, actionAccess(actions[action]));
    addOperation(result, id, entry);
  }

  for (const relation of model.Relations?.behaviors ?? []) {
    const behavior = mod.behaviors?.[relation.behavior];
    for (const [action, metadata] of Object.entries(behavior?.Actions ?? {})) {
      if (isRestricted(`${relation.attribute}.${action}`)) continue;
      const input = mod.schemas?.[`${relation.behavior}.${action}.input`] ?? { type: "object", properties: {} };
      const request = `${modelKey}.${relation.attribute}.${action}.request`;
      result.schemas[request] = actionRequestSchema(`${relation.behavior}.${action}`, input, pkFields);
      const output = `${relation.behavior}.${action}.output`;
      if (mod.schemas?.[output]) result.schemas[output] = mod.schemas[output];
      const hint = metadata.rest || {};
      const route = hint.path ?? hint.route;
      const suffix =
        route === "."
          ? relation.attribute
          : route
            ? `${relation.attribute}/${route}`
            : `${relation.attribute}.${action}`;
      addOperation(result, `${shortId}.${operationIdSegment(relation.attribute)}.${capitalize(action)}`, {
        input: request,
        output: mod.schemas?.[output] ? output : "void",
        rest: actionRest({ ...metadata, rest: { ...metadata.rest, path: suffix } }, action, input, pkFields),
        ...actionAccess(metadata)
      });
    }
  }
}

/**
 * Access rules of an exported model or behavior action
 * @param action - action metadata
 * @returns the rules the action has
 */
function actionAccess(action: object): Partial<OperationEntry> {
  const { permission, hidden, maxMfaAge, featureFlag, ...hints } = action as OperationAccessDefinition;
  const closed = (["rest", "graphql", "grpc", "mcp"] as const).filter(transport => hints[transport] === false);
  return Object.fromEntries(
    [
      ...Object.entries({ permission, hidden, maxMfaAge, featureFlag }),
      ...closed.map(transport => [transport, false] as const)
    ].filter(([, value]) => value !== undefined)
  );
}

/**
 * Access rules of an exported service operation
 *
 * The application loading the export has nothing else to check a caller with: when the rules are not known, only the
 * system may call the operation.
 * @param id - the operation identifier
 * @param services - the services of the class name in the operation identifier
 * @param method - the method name
 * @returns the rules the operation has
 */
function serviceAccess(id: string, services: ServiceMetadata[], method: string): Partial<OperationEntry> {
  const known = services.flatMap(({ operations = {} }) =>
    Object.hasOwn(operations, method) ? [operations[method]] : []
  );
  let reason: string;
  if (!known.length || services.some(service => !service.operations)) {
    reason = "the module of its service does not have its access rules, build it again";
  } else if (known.length > 1) {
    reason = "several services of this class name have it";
  } else if (known[0].unreadable) {
    reason = `the build cannot read ${known[0].unreadable.join(", ")}, use literals or constants`;
  } else {
    return known[0];
  }
  useLog("WARN", `Operation ${id} is exported for the system only: ${reason}`);
  return { hidden: true, permission: "FALSE" };
}

/**
 * REST hint of an exported operation, with implicit primary keys and GET/DELETE query fields.
 * @param action - action metadata
 * @param name - action name
 * @param input - method parameters
 * @param keys - implicit primary key fields
 * @returns REST hint
 */
function actionRest(
  action: any,
  name: string,
  input: JSONSchema7 | undefined,
  keys: string[] = []
): OperationEntry["rest"] {
  const hint = action.rest ?? {};
  const method = String(hint.method ?? action.methods?.[0] ?? action.method ?? "put").toLowerCase();
  let path = hint.path ?? name;
  const missing = keys.filter(key => !path.includes(`{${key}}`));
  if (missing.length) path = missing.map(key => `{${key}}`).join("/") + "/" + path;
  if (["get", "delete"].includes(method)) {
    const binding = (input as any)?.["x-webda-rest"];
    const query: { name: string; required?: boolean; catchAll?: boolean }[] =
      binding?.query ??
      Object.keys(input?.properties ?? {})
        .filter(key => !path.includes(`{${key}}`))
        .map(key => ({ name: key, required: input?.required?.includes(key) }));
    if (query.length)
      path =
        path.split("{?")[0] +
        "{?" +
        query.map(q => q.name + (q.catchAll ? (q.required ? "+" : "*") : q.required ? "" : "?")).join(",") +
        "}";
  }
  return { method, path, ...(hint.body ? { body: hint.body } : {}) };
}

/**
 * Return capitalized name
 * @param name - method or attribute name
 * @returns capitalized name
 */
function capitalize(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/**
 * Input schema of an instance action operation: the object `uuid` then the action parameters
 *
 * Mirrors `DomainService.actionRequestSchema` in `@webda/core`.
 * @param id - `<model>.<action>`, for the error message
 * @param input - the action `.input` schema
 * @param keys - implicit primary key fields
 * @returns the request schema
 * @throws Error when an action parameter is named `uuid`
 */
function actionRequestSchema(id: string, input: JSONSchema7, keys: string[] = ["uuid"]): JSONSchema7 {
  const conflict = keys.find(key => input.properties?.[key] !== undefined);
  if (conflict) {
    // The uuid identifies the object: a parameter with the same name would receive it, or break the schema
    throw new Error(
      `${id}: parameter "${conflict}" conflicts with the object primary key, rename the action parameter`
    );
  }
  const args = (input as Record<string, unknown>)["x-webda-arguments"] as string[] | undefined;
  return {
    ...input,
    type: "object",
    properties: { ...Object.fromEntries(keys.map(key => [key, { type: "string" }])), ...input.properties },
    required: [...keys, ...(input.required ?? [])],
    "x-webda-arguments": [...keys, ...(args ?? Object.keys(input.properties ?? {}))]
  } as JSONSchema7;
}

/**
 * Process service and bean operations from schema naming convention
 *
 * Operations on services/beans are detected by schemas following the pattern:
 * {ClassName}.{methodName}.input / {ClassName}.{methodName}.output
 * @param mod - the Webda module
 * @param result - the result to populate
 */
function processServiceOperations(mod: WebdaModule, result: OperationsExportFormat) {
  if (!mod.schemas) {
    return;
  }

  // Collect all service/bean class names (short names without namespace)
  const serviceClasses = new Map<string, ServiceMetadata[]>();
  for (const [key, service] of [...Object.entries(mod.beans || {}), ...Object.entries(mod.moddas || {})]) {
    const className = key.slice(key.lastIndexOf("/") + 1);
    serviceClasses.set(className, [...(serviceClasses.get(className) ?? []), service]);
  }

  // Find operation schemas that belong to services/beans (not models)
  // Pattern: {ClassName}.{methodName}.input
  const operationPattern = /^([^.]+)\.([^.]+)\.(input|output)$/;
  const detectedOps = new Map<string, { className: string; method: string; input?: string; output?: string }>();

  for (const schemaName of Object.keys(mod.schemas)) {
    const match = schemaName.match(operationPattern);
    if (!match) {
      continue;
    }
    const [, className, methodName, kind] = match;

    // Only process if this class is a known service/bean
    if (!serviceClasses.has(className)) {
      continue;
    }

    const capitalized = methodName.charAt(0).toUpperCase() + methodName.slice(1);
    const opId = `${className}.${capitalized}`;

    const op = detectedOps.get(opId) ?? { className, method: methodName };
    if (kind === "input") op.input = schemaName;
    else op.output = schemaName;
    detectedOps.set(opId, op);
  }

  // Register detected operations
  for (const [opId, schemas] of detectedOps) {
    const entry: Partial<OperationEntry> = {};
    if (schemas.input) {
      entry.input = schemas.input;
      result.schemas[schemas.input] = mod.schemas[schemas.input];
      const binding: any = (mod.schemas[schemas.input] as any)["x-webda-rest"];
      if (binding)
        entry.rest = actionRest(
          { rest: { method: binding.method, path: binding.template, body: binding.bodyParameter } },
          "",
          mod.schemas[schemas.input]
        );
    }
    if (schemas.output) {
      entry.output = schemas.output;
      result.schemas[schemas.output] = mod.schemas[schemas.output];
    }
    Object.assign(entry, serviceAccess(opId, serviceClasses.get(schemas.className)!, schemas.method));
    // addOperation defaults missing input/output to "void"
    addOperation(result, opId, entry);
  }
}

/**
 * Add an operation to the result
 * @param result - the operations result
 * @param id - the operation identifier
 * @param entry - the operation entry data
 */
function addOperation(result: OperationsExportFormat, id: string, entry: Partial<OperationEntry>) {
  result.operations[id] = {
    id,
    input: "void",
    output: "void",
    ...entry
  };
  useLog("DEBUG", `Registered operation: ${id}`);
}

/**
 * Add model schema to the result if available
 * @param mod - the Webda module
 * @param modelKey - the model identifier
 * @param result - the operations result
 */
function addModelSchema(mod: WebdaModule, modelKey: string, result: OperationsExportFormat) {
  const model = mod.models?.[modelKey];
  if (model?.Schemas?.Input) {
    result.schemas[modelKey] ??= model.Schemas.Input;
  }
}

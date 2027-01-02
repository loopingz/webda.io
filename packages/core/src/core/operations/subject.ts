import type { Model } from "@webda/models";
import type { OperationContext } from "../../contexts/operationcontext.js";
import { useContext } from "../../contexts/execution.js";
import { useApplication, useModel } from "../../application/hooks.js";
import { useModelMetadata } from "../hooks.js";
import type { OperationDefinition, OperationSubject, DryRunResult } from "../icore.js";
import { useOperations } from "./store.js";

export type { OperationSubject, DryRunResult };

/**
 * Serialize a primary key to the canonical string identifying an operation subject.
 *
 * A single-field key is its string value; a composite key is the JSON array of its
 * field values in `pkFields` order, so plain input objects and `getPrimaryKey()`
 * results (including relation links) produce the same string.
 * @param pkFields - the model primary key fields
 * @param key - a scalar key, or an object holding the key fields
 * @returns the canonical key, or undefined when a field is missing
 */
export function serializeSubjectKey(pkFields: readonly string[], key: unknown): string | undefined {
  if (key === undefined || key === null) {
    return undefined;
  }
  if (pkFields.length <= 1) {
    const value = typeof key === "object" ? (key as any)[pkFields[0] ?? "uuid"] : key;
    return value === undefined || value === null ? undefined : String(value);
  }
  if (typeof key !== "object") {
    return undefined;
  }
  const values = pkFields.map(field => (key as any)[field]);
  if (values.some(value => value === undefined || value === null)) {
    return undefined;
  }
  return JSON.stringify(values.map(value => String(value)));
}

/**
 * Turn a subject key sent by a client into a key usable with `Model.ref()`.
 *
 * Accepts the scalar value, an object of key fields, or for composite keys the
 * canonical JSON array produced by `serializeSubjectKey`.
 * @param pkFields - the model primary key fields
 * @param key - the key as received
 * @returns the key, or undefined when it does not match `pkFields`
 */
export function parseSubjectKey(
  pkFields: readonly string[],
  key: unknown
): string | Record<string, string> | undefined {
  if (key === undefined || key === null || key === "") {
    return undefined;
  }
  if (pkFields.length <= 1) {
    const value = typeof key === "object" ? (key as any)[pkFields[0] ?? "uuid"] : key;
    return value === undefined || value === null || value === "" ? undefined : String(value);
  }
  let source: any = key;
  if (typeof key === "string") {
    try {
      source = JSON.parse(key);
    } catch {
      return undefined;
    }
  }
  if (Array.isArray(source)) {
    if (source.length !== pkFields.length) {
      return undefined;
    }
    source = Object.fromEntries(pkFields.map((field, i) => [field, source[i]]));
  }
  if (typeof source !== "object" || source === null) {
    return undefined;
  }
  if (pkFields.some(field => source[field] === undefined || source[field] === null)) {
    return undefined;
  }
  return Object.fromEntries(pkFields.map(field => [field, String(source[field])]));
}

/**
 * The primary key fields of a model
 * @param model - the model class
 * @returns the key fields, `["uuid"]` when the model declares none
 */
export function primaryKeyFieldsOf(model: any): string[] {
  let fields: string[] | undefined;
  try {
    fields = useModelMetadata(model)?.PrimaryKey;
  } catch {
    // A class the application does not know
  }
  return fields?.length ? fields : ["uuid"];
}

/**
 * Read the primary key of a model as the object of its key fields, whatever form it was received in
 *
 * This is the input every transport hands to the operation authorizers for an operation on one object, so a rule
 * written on a key field sees the same value under the same name on all of them.
 * @param model - the model class
 * @param key - a scalar key, an object holding the key fields (a relation, a `getPrimaryKey()` result), or the
 * string form of a composite key as `getUUID()` writes it
 * @returns the key fields, or undefined when `key` is not a key of the model
 */
export function modelKeyInput(model: any, key: unknown): Record<string, string> | undefined {
  const pkFields = primaryKeyFieldsOf(model);
  if (pkFields.length > 1 && typeof key === "string") {
    try {
      key = model.getRepository().parseUID(key);
    } catch {
      return undefined;
    }
  }
  const parsed = parseSubjectKey(pkFields, key);
  if (parsed === undefined) {
    return undefined;
  }
  return typeof parsed === "object" ? parsed : { [pkFields[0]]: parsed };
}

/**
 * The key of the object an operation is called on, from its leading arguments
 *
 * The key fields are the first arguments, one per field in primary key order. A key given whole as the first
 * argument (an object of the key fields) is accepted too.
 * @param pkFields - the model primary key fields
 * @param args - the arguments of the operation
 * @returns the key, and the arguments that follow it
 */
export function splitKeyArguments(pkFields: readonly string[], args: any[]): { key: any; rest: any[] } {
  if (pkFields.length <= 1 || (typeof args[0] === "object" && args[0] !== null)) {
    return { key: args[0], rest: args.slice(1) };
  }
  return {
    key: Object.fromEntries(pkFields.map((field, i) => [field, args[i]])),
    rest: args.slice(pkFields.length)
  };
}

/**
 * Context extension holding the subject an operation declared with `setOperationSubject`
 */
export const DECLARED_SUBJECT = "operationSubject";

/**
 * Declare the object the current operation acts on, when the framework cannot
 * derive it: a service operation such as `Publisher.PublishPost(postId)`.
 * Listeners such as the audit log record it like a derived subject, and it
 * takes precedence over one. Call it from the operation (or anything it calls);
 * outside an operation it does nothing.
 *
 * @param subject - a model instance, or `{ model, key }` with a model class or
 *   identifier and its primary key (scalar, object of key fields, or canonical string)
 * @throws Error if the model is unknown or the key does not match its primary key
 */
export function setOperationSubject(subject: Model | { model: string | any; key: unknown }): void {
  const context = useContext<OperationContext>();
  let operation: string | undefined;
  try {
    operation = context?.getExtension?.("operation");
  } catch {
    // The global context has no extensions
  }
  if (!operation) {
    return;
  }
  const instance = typeof (subject as any).getPrimaryKey === "function" ? (subject as Model) : undefined;
  const modelRef = instance ? (instance.constructor as any) : (subject as { model: any }).model;
  const model: any = typeof modelRef === "string" ? useModel(modelRef) : modelRef;
  const modelId = useApplication().getModelId(model);
  const pkFields: string[] = useModelMetadata(model)?.PrimaryKey ?? ["uuid"];
  const rawKey = instance ? instance.getPrimaryKey() : (subject as { key: unknown }).key;
  const key = serializeSubjectKey(pkFields, parseSubjectKey(pkFields, rawKey));
  if (!modelId || key === undefined) {
    throw new Error(`Invalid operation subject ${modelId ?? String(modelRef)}: ${JSON.stringify(rawKey)}`);
  }
  context.setExtension(DECLARED_SUBJECT, { model: modelId, key } satisfies OperationSubject);
}

/**
 * Find the object an operation targets
 *
 * - model instance operation: the model and the key it was called with
 * - operation with `context.model` (DomainService CRUD, behaviors): the key fields from
 *   the resolved input or the request parameters, or for `Create` the created object
 * - queries, static model operations and plain service operations: none
 * @param context - the operation context
 * @param operation - the operation definition
 * @param args - the arguments the operation was called with
 * @param result - the operation result, when it succeeded
 * @returns the subject, or undefined when the operation has no single target
 */
export function resolveOperationSubject(
  context: OperationContext,
  operation: OperationDefinition,
  args: any[],
  result?: any
): OperationSubject | undefined {
  const declared = context.getExtension?.<OperationSubject>(DECLARED_SUBJECT);
  if (declared) {
    return declared;
  }
  const instanceOperation = operation.model !== undefined;
  if (instanceOperation && operation.static !== false) {
    return undefined;
  }
  const modelRef = instanceOperation ? operation.model : operation.context?.model;
  if (!modelRef) {
    return undefined;
  }
  const model: any = typeof modelRef === "string" ? useModel(modelRef) : modelRef;
  const modelId = useApplication().getModelId(model);
  if (!modelId) {
    return undefined;
  }
  const pkFields: string[] = operation.context?.pkFields ?? useModelMetadata(model)?.PrimaryKey ?? ["uuid"];
  let key: string | undefined;
  if (instanceOperation) {
    key = serializeSubjectKey(pkFields, splitKeyArguments(pkFields, args).key);
  } else if (result instanceof model && typeof (result as any).getPrimaryKey === "function") {
    // Create: the saved object holds the real key (generated, or different from the input)
    key = serializeSubjectKey(pkFields, (result as any).getPrimaryKey());
  }
  if (key === undefined && !instanceOperation) {
    const input = context.getExtension<any>("operationResolvedInput") ?? context.getParameters() ?? {};
    // Behavior operations (Post.MainImage.Attach) route the key as `{uuid}` whatever the
    // model's real primary key field is, and register no pkFields
    key = serializeSubjectKey(pkFields, pkFields.length === 1 ? (input[pkFields[0]] ?? input.uuid) : input);
  }
  return key === undefined ? undefined : { model: modelId, key };
}

/**
 * Resolve the subject of a running operation without ever failing the operation
 * @param context - the operation context
 * @param operationId - the operation identifier
 * @param args - the arguments the operation was called with
 * @param result - the operation result, when it succeeded
 * @returns the subject, or undefined
 */
export function subjectOf(context: OperationContext, operationId: string, args: any[], result?: any) {
  const operation = useOperations()[operationId];
  if (!operation) {
    return undefined;
  }
  try {
    return resolveOperationSubject(context, operation, args, result);
  } catch {
    return undefined;
  }
}

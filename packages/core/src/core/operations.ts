import { recordAction } from "../models/actionaccess.js";
import { QueryValidator } from "@webda/ql";
import {
  OperationDefinition,
  OperationDefinitionInfo,
  OperationStreaming,
  type OperationSubject,
  type DryRunResult
} from "./icore.js";
import { OperationContext } from "../contexts/operationcontext.js";
import { AsyncQueue } from "./asyncqueue.js";
import { authenticatedSession } from "../session/session.js";
import { DEFAULT_SANITIZE_OPTIONS, getSanitizeModes, sanitizeInput, type SanitizeModes } from "../contexts/sanitize.js";
import { MarkdownPace } from "../contexts/markdownbudget.js";
import { areRolesUnread, refreshSessionRoles } from "../contexts/sessionroles.js";
import { WebContext } from "../contexts/webcontext.js";
import * as WebdaError from "../errors/errors.js";
import {
  hasSchema,
  MAX_VALIDATION_ERRORS,
  validateSchema,
  validateSchemaDefinition,
  ValidationError
} from "../schemas/hooks.js";
import { excerpt } from "../errors/excerpt.js";
import { useInstanceStorage } from "./instancestorage.js";
import { useApplication, useModel, useParameters } from "../application/hooks.js";
import { useDynamicService, useModelMetadata, useService } from "./hooks.js";
import { askCoreEvent, emitCoreEvent, waitCoreEvent } from "../events/events.js";
import { isGeneratorFunction } from "node:util/types";
import { AnyMethod } from "@webda/decorators";
import type { Service } from "../services/service.js";
import type { Model } from "@webda/models";
import { runWithContext, useContext } from "../contexts/execution.js";
import { runWithDryRunState, useDryRunState } from "../contexts/dryrun.js";
import { createOperationScope, runWithOperationScope, type OperationScope } from "../contexts/operationscope.js";
import { getMarkdownBudget } from "../contexts/markdownbudget.js";
import { toOperationOutputAsync } from "../contexts/output.js";
import { checkStaticModelPermission, isModelActionAllowed, loadModelForAction } from "../models/permissions.js";
import { OPERATION_RENEWAL } from "../session/live.js";
import { MfaRequired, MfaStepUpRequired } from "../errors/mfa.js";
import { Duration } from "@webda/utils";
import { bindRestInput, resolveInputSchema, type RestBinding } from "../rest/binding.js";
import { listOperationTransactionParticipants, OperationTransaction, useOperationTransaction } from "./transactions.js";
import type { OperationTransactionParticipant } from "./transactions.js";

/**
 * Operation target type definition
 */
type OperationTarget = Service | Model | typeof Service | typeof Model;
import { useLog } from "@webda/workout";
import { getOperationFeatureFlags, isFeatureEnabled, isOperationEnabled } from "../services/featureflags.js";
import { useMetric } from "../metrics/metrics.js";
import { Counter } from "prom-client";
import { applyMask, getMaskedFields, MASKED_VALUE } from "../models/decorator.js";

/**
 * Return the registered operations map of the current instance
 * @returns the operations map
 */
function useOperations(): { [key: string]: OperationDefinitionInfo } {
  const storage = useInstanceStorage();
  storage.operations ??= {};
  return storage.operations;
}

/**
 * Parsed `permission` queries, by their text: kept out of the operations, whose keys are the options of their author
 */
const permissionValidators = new Map<string, QueryValidator>();

/**
 * Check if an operation can be executed with the current context
 * Not checking the input use `checkOperation` instead to check everything
 *
 * The system (`useSystem()`, `runAsSystem`) passes the operation `permission` query; the authorizers still apply
 * @param context - the execution context
 * @param operationId - the operation identifier
 * @throws OperationError if operation is unknown
 * @param operation - the operation definition
 * @returns true if operation can be executed
 */
export function checkOperationPermission(
  context: OperationContext,
  operationId: string,
  operation: OperationDefinition = useOperations()[operationId]
): boolean {
  if (!operation) {
    throw new WebdaError.NotFound(`${operationId} Unknown`);
  }
  if (context.isGlobalContext()) {
    return true;
  }
  if (operation.permission) {
    let validator = permissionValidators.get(operation.permission);
    if (!validator) {
      validator = new QueryValidator(operation.permission);
      permissionValidators.set(operation.permission, validator);
    }
    return validator.eval(authenticatedSession(context.getSession()));
  }
  return true;
}

/**
 * Check the second factor freshness an operation requires with `maxMfaAge`
 *
 * Synchronous and without I/O: it only reads the session, so every transport and {@link canCallOperation} listing
 * apply it alike. `maxMfaAge` also makes MFA mandatory.
 * @param context - the execution context
 * @param operationId - the operation identifier
 * @param operation - the operation definition
 * @throws WebdaError.Unauthorized when the session is anonymous or its second factor is pending
 * @throws MfaRequired when the user has no second factor
 * @throws MfaStepUpRequired when the second factor was verified more than `maxMfaAge` ago
 */
export function checkOperationMfa(
  context: OperationContext,
  operationId: string,
  operation: OperationDefinition & { maxMfaAgeSeconds?: number } = useOperations()[operationId]
): void {
  if (!operation) {
    throw new WebdaError.NotFound(`${operationId} Unknown`);
  }
  // The system has no session to verify
  if (operation.maxMfaAge === undefined || context.isGlobalContext()) {
    return;
  }
  operation.maxMfaAgeSeconds ??= new Duration(operation.maxMfaAge).toSeconds();
  const session = context.getSession();
  if (!session?.isLogged()) {
    throw new WebdaError.Unauthorized(`${operationId} requires a login with a second factor`);
  }
  if (session.mfa !== "verified") {
    throw new MfaRequired(`${operationId} requires a second factor`);
  }
  // Sessions verified before mfaAt existed have an infinite age: never fresh
  if (session.mfaAge() > operation.maxMfaAgeSeconds * 1000) {
    throw new MfaStepUpRequired(operation.maxMfaAgeSeconds);
  }
}

/**
 * An awaited check run on every operation call, before `Webda.BeforeOperation`
 *
 * It is asked twice when the operation has an input, so nothing is read from a caller who can be refused without it:
 * first in probe mode, before the input is read, then with the validated input. An authorizer that never looks at the
 * input sets `needsInput` to `false`: it is asked once, before the input is read, with `probe: false`. Reading
 * `options.input` then throws, which refuses the call: a wrong declaration never allows one.
 *
 * Return `true` to allow; anything else refuses (the reason is logged, never sent to the client). Throwing a
 * `WebdaError.HttpError` propagates it; any other error is a refusal.
 *
 * In probe mode (`probe: true`, `input` undefined) the question is "could the caller call the operation with some
 * input?", used to list operations and to refuse a call early: answer `true` when it depends on the input, and do not
 * count the call.
 *
 * An operation that consumes a stream is checked once, before its first message is read, with `probe: false` and
 * `input` undefined: its messages are not submitted to the authorizers.
 *
 * `renewal: true` asks again for a call already authorized and still delivering (a GraphQL subscription), with the
 * input it was authorized with: refuse a caller who lost the right, but do not count a new call, and do not trust what
 * was cached on the context when it was authorized.
 */
export type OperationAuthorizer = ((
  context: OperationContext,
  operationId: string,
  operation: OperationDefinition,
  options: { input?: any; probe: boolean; renewal?: boolean }
) => Promise<true | string | false>) & {
  /**
   * Whether the decision can depend on the input: `false` to be asked once, before the input is read
   *
   * @default true
   */
  needsInput?: boolean;
};

/**
 * The part of the authorizers to ask: `access` for all that can be decided before the input is read, `input` for what is
 * left once it is validated, both when undefined
 */
export type AuthorizationStep = "access" | "input";

/**
 * Return the authorizers of the current instance
 * @returns the authorizers of the current instance
 */
function useAuthorizers(): Set<OperationAuthorizer> {
  const storage = useInstanceStorage();
  storage.operationAuthorizers ??= new Set();
  return storage.operationAuthorizers as Set<OperationAuthorizer>;
}

/**
 * How an operation authorizer is asked
 */
export type OperationAuthorizerOptions = {
  /**
   * Whether the decision can depend on the input: `false` to be asked once, before the input is read
   *
   * @default true
   */
  needsInput?: boolean;
};

/**
 * Register an operation authorizer
 *
 * The options are kept on the function, where `needsInput` can also be set directly: the last registration decides.
 * @param fn - the authorizer
 * @param options - how it is asked
 */
export function registerOperationAuthorizer(fn: OperationAuthorizer, options?: OperationAuthorizerOptions): void {
  if (options?.needsInput !== undefined) {
    fn.needsInput = options.needsInput;
  }
  useAuthorizers().add(fn);
}

/**
 * Unregister an operation authorizer
 * @param fn - the authorizer
 */
export function unregisterOperationAuthorizer(fn: OperationAuthorizer): void {
  useAuthorizers().delete(fn);
}

/**
 * List operation authorizers
 * @returns the registered operation authorizers
 */
export function listOperationAuthorizers(): OperationAuthorizer[] {
  return [...useAuthorizers()];
}

/**
 * What to hand to an authorizer
 * @param authorizer - the authorizer
 * @param options - the input and probe mode of the call
 * @param options.input - the operation input
 * @param options.probe - true to ask whether some input could be allowed
 * @param options.renewal - true to ask again for a call still delivering
 * @param step - the authorizers to ask, all of them by default
 * @returns its options, undefined when the authorizer is not asked at this step
 */
export function getAuthorizerOptions(
  authorizer: OperationAuthorizer,
  options: { input?: any; probe: boolean; renewal?: boolean },
  step?: AuthorizationStep
): { input?: any; probe: boolean; renewal?: boolean } | undefined {
  if (authorizer.needsInput !== false) {
    return step === "access" ? { input: undefined, probe: true } : options;
  }
  if (step === "input") return undefined;
  return {
    ...(options.renewal ? { renewal: true } : {}),
    probe: step === undefined && options.probe,
    /**
     * Refuse to give the input
     */
    get input(): any {
      throw new Error("An authorizer with `needsInput: false` cannot read the input");
    }
  };
}

/**
 * Run every authorizer; the first refusal wins
 * @param context - the execution context
 * @param operationId - the operation identifier
 * @param operation - the operation definition
 * @param options - input and probe mode
 * @param options.input - the operation input
 * @param options.probe - true to ask whether some input could be allowed
 * @param options.renewal - true to ask again for a call still delivering
 * @param step - the authorizers to ask, all of them by default
 * @returns true when every authorizer allows, otherwise the refusal reason
 * @throws WebdaError.HttpError thrown by an authorizer
 */
async function runAuthorizers(
  context: OperationContext,
  operationId: string,
  operation: OperationDefinition,
  options: { input?: any; probe: boolean; renewal?: boolean },
  step?: AuthorizationStep
): Promise<true | string> {
  for (const authorizer of useAuthorizers()) {
    const authorizerOptions = getAuthorizerOptions(authorizer, options, step);
    if (!authorizerOptions) continue;
    let allowed: true | string | false;
    try {
      allowed = await authorizer(context, operationId, operation, authorizerOptions);
    } catch (err) {
      if (WebdaError.isHttpError(err)) {
        throw err;
      }
      useLog("WARN", `Operation authorizer failed on ${operationId}`, err);
      const message = err && typeof err === "object" && "message" in err ? err.message : undefined;
      return typeof message === "string" ? message : "authorizer error";
    }
    if (allowed !== true) {
      return typeof allowed === "string" ? allowed : "refused";
    }
  }
  return true;
}

/**
 * Probe whether the context may call an operation, telling an authorizer refusal from a denial
 *
 * Never throws. Without `options` the authorizers are asked in probe mode ("could the caller call it with some
 * input?"), for listings. With `options`, they decide on `options.input` exactly. To check a call whose input is read
 * and validated here, ask the `access` step before reading it, then the `input` step with it.
 *
 * @param context - the execution context holding the session
 * @param operationId - the operation identifier
 * @param options - the operation input for an exact check
 * @param options.input - the operation input
 * @param options.step - the part of the authorizers to ask, all of them by default
 * @returns false when the operation is unknown, the permission check fails or an error occurs; otherwise the
 * authorizers result: true if allowed, or the refusal reason (`"insufficient_scope"` for a token scope refusal)
 */
export async function probeOperation(
  context: OperationContext,
  operationId: string,
  options?: { input?: any; step?: AuthorizationStep }
): Promise<true | string | false> {
  return (await askOperation(context, operationId, options)).answer;
}

/**
 * Check a call like {@link probeOperation} with `options`, and tell why it is refused
 *
 * For a transport that answers a call itself and reports the refusal of the operation: a caller that is banned (429)
 * is not told that it lacks a permission.
 * @param context - the execution context holding the session
 * @param operationId - the operation identifier
 * @param options - the check to run
 * @param options.input - the operation input
 * @param options.step - the part of the authorizers to ask, all of them by default
 * @returns undefined when the caller may call the operation, otherwise the error a call of it throws: `NotFound` for
 * an operation that does not exist or that a feature flag turns off (not reported: see `isOperationCallEnabled`), the
 * one of the second factor, the `HttpError` an authorizer threw, or `Forbidden`
 */
export async function getOperationRefusal(
  context: OperationContext,
  operationId: string,
  options: { input?: any; step?: AuthorizationStep }
): Promise<Error | undefined> {
  const { answer, error, unknown } = await askOperation(context, operationId, options);
  if (answer === true) return undefined;
  if (unknown) return new WebdaError.NotFound(`${operationId} Unknown`);
  return WebdaError.isHttpError(error) ? error : new WebdaError.Forbidden(`${operationId} PermissionDenied`);
}

/**
 * Ask whether the context may call an operation, see {@link probeOperation}
 * @param context - the execution context holding the session
 * @param operationId - the operation identifier
 * @param options - the operation input for an exact check
 * @param options.input - the operation input
 * @param options.step - the part of the authorizers to ask, all of them by default
 * @returns the answer of {@link probeOperation}, what was thrown when the answer is a refusal, and whether the
 * operation is unknown to the caller: it does not exist, or a feature flag turns it off
 */
async function askOperation(
  context: OperationContext,
  operationId: string,
  options?: { input?: any; step?: AuthorizationStep }
): Promise<{ answer: true | string | false; error?: Error; unknown?: boolean }> {
  const operation = useOperations()[operationId];
  if (!operation) {
    return { answer: false, unknown: true };
  }
  let answer: true | string | false = false;
  // A flag that cannot be read turns the operation off
  if (!(await isOperationEnabled(context, operationId, operation).catch(() => false))) {
    return { answer: false, unknown: true };
  }
  let error: Error | undefined;
  try {
    await refreshSessionRoles(context);
    if (checkOperationPermission(context, operationId, operation)) {
      checkOperationMfa(context, operationId, operation);
      answer = await runAuthorizers(
        context,
        operationId,
        operation,
        { input: options?.input, probe: options === undefined },
        options?.step
      );
    }
  } catch (err) {
    error = err as Error;
  }
  // A listing refuses nobody
  if (options && answer !== true) {
    await waitCoreEvent("Webda.OperationRefused", { context, operationId, error });
  }
  return { answer, error };
}

/**
 * Check whether the context is allowed to call an operation: the session `permission`, MFA freshness then the authorizers
 *
 * Unlike {@link checkOperation}, this never throws: unknown operations, refusals and errors return false.
 * See {@link probeOperation} to tell the refusal reasons apart.
 *
 * @param context - the execution context holding the session
 * @param operationId - the operation identifier
 * @param options - the operation input for an exact check
 * @param options.input - the operation input
 * @param options.step - the part of the authorizers to ask, all of them by default
 * @returns true if the operation exists and is allowed
 */
export async function canCallOperation(
  context: OperationContext,
  operationId: string,
  options?: { input?: any; step?: AuthorizationStep }
): Promise<boolean> {
  return (await probeOperation(context, operationId, options)) === true;
}

/**
 * JSON Schema keyword listing every parameter of an operation method in order, set when some receive the context
 */
export const ARGUMENTS_KEYWORD = "x-webda-arguments";

/**
 * JSON Schema keyword listing the parameters of an operation method that receive the operation context
 */
export const CONTEXT_KEYWORD = "x-webda-context";

/**
 * JSON Schema keyword the compiler sets on a streamed `.input` or `.output` schema
 */
export const STREAM_SCHEMA_KEYWORD = "x-webda-stream";

/**
 * Streaming mode of an operation
 * @param operation - the operation definition
 * @returns its mode, `none` when unknown
 */
export function getOperationStreaming(operation?: Pick<OperationDefinition, "streaming" | "grpc">): OperationStreaming {
  if (operation?.streaming) return operation.streaming;
  const grpc = operation?.grpc;
  return (typeof grpc === "object" && grpc?.streaming) || "none";
}

/**
 * Check whether it has streamed input
 * @param operation - the operation definition
 * @returns true when the operation reads a stream of input messages
 */
function hasStreamedInput(operation?: OperationDefinition): boolean {
  const streaming = getOperationStreaming(operation);
  return streaming === "client" || streaming === "bidi";
}

/**
 * Derive the streaming mode at registration: explicit grpc.streaming, else the schema markers and generator flag
 * @param definition - the operation being registered (input/output already resolved)
 * @returns the mode
 */
function computeStreaming(definition: OperationDefinition): OperationStreaming {
  if (typeof definition.grpc === "object" && definition.grpc?.streaming) return definition.grpc.streaming;
  const marked = (ref: string) =>
    ref !== "void" && (useApplication().getSchema(ref) as any)?.[STREAM_SCHEMA_KEYWORD] === true;
  const input = marked(definition.input);
  const output = marked(definition.output) || definition.generator === true;
  if (input && output) return "bidi";
  if (input) return "client";
  return output ? "server" : "none";
}

/**
 * Size of the validation errors a refused input answers, in bytes of JSON: `details.errors` and their part of the
 * message
 */
const MAX_ERRORS_SIZE = 128 * 1024;

/**
 * Number of characters kept of the message and of the parameters of a validation error
 */
const MAX_ERROR_TEXT = 1024;

/**
 * Cut the strings of a validation error that can hold a name found in the input
 * @param error - the AJV error
 * @returns the same error, with strings of a limited length
 */
function limitError(error: ValidationError["errors"][number]): ValidationError["errors"][number] {
  const limited = { ...error };
  limited.instancePath = excerpt(error.instancePath!);
  limited.message = excerpt(error.message!, MAX_ERROR_TEXT);
  limited.params = Object.fromEntries(
    Object.entries(error.params!).map(([key, value]) => [
      key,
      typeof value === "string" ? excerpt(value, MAX_ERROR_TEXT) : value
    ])
  );
  if (error.propertyName !== undefined) {
    limited.propertyName = excerpt(error.propertyName, MAX_ERROR_TEXT);
  }
  return limited;
}

/**
 * Turn an AJV validation error into the BadRequest an operation answers
 *
 * Its size does not depend on the input: it holds the first {@link MAX_VALIDATION_ERRORS} errors, less when they
 * exceed {@link MAX_ERRORS_SIZE}, and long names are cut.
 * @param operationId - the operation
 * @param err - the validation error
 * @returns the error to throw
 */
function invalidInput(operationId: string, err: ValidationError): WebdaError.BadRequest {
  // Include the failing attribute path (AJV `instancePath`) in the human
  // message so the client can tell *which* field is invalid; attach the
  // raw `errors[]` as structured `details` so consumers can map errors
  // to fields without parsing the string.
  const errors: ValidationError["errors"] = [];
  const summary: string[] = [];
  let size = 0;
  for (const [i, error] of err.errors.slice(0, MAX_VALIDATION_ERRORS).entries()) {
    const e = limitError(error);
    // Reading a path makes the engine build it whole: release it before the next one
    err.errors[i] = e;
    const path = e.instancePath || ((e.params as any).missingProperty ? `/${(e.params as any).missingProperty}` : "/");
    const extra = (e.params as any).additionalProperty;
    const line = `${path} ${e.message}${typeof extra === "string" ? ` (${excerpt(extra)})` : ""}`;
    size += Buffer.byteLength(JSON.stringify([e, line]));
    if (i > 0 && size > MAX_ERRORS_SIZE) {
      break;
    }
    errors.push(e);
    summary.push(line);
  }
  const omitted = err.errors.length - errors.length;
  return new WebdaError.BadRequest(
    `${operationId} InvalidInput: ${summary.join("; ")}${omitted > 0 ? `; and ${omitted} more` : ""}`,
    { errors }
  );
}

/**
 * Validate the input of an operation against a schema, the way `callOperation` does
 *
 * For a transport that hands a model its input without calling the operation (the GraphQL mutations of a model no
 * DomainService exposes): the same validator, and the same error as the operation answers.
 * @param operationId - the operation, named in the error
 * @param schema - the schema name (`<name>?` to ignore the required properties)
 * @param input - the input
 * @throws BadRequest `<operationId> InvalidInput: ...`, the validation errors in its `details`
 */
export function validateOperationInput(operationId: string, schema: string, input: unknown): void {
  try {
    validateSchema(schema, input);
  } catch (err) {
    if (err instanceof ValidationError) throw invalidInput(operationId, err);
    throw err;
  }
}

/**
 * JSON Schema keyword of an input property holding a WebdaQL query: its syntax is checked with the input
 */
export const QUERY_KEYWORD = "x-webda-query";

/**
 * Parse a WebdaQL query a client wrote
 *
 * For a transport that needs the parsed query to prepare the input (to merge the condition of a route, to refuse a
 * statement): the error is the one {@link callOperation} answers for an input property marked with
 * {@link QUERY_KEYWORD}.
 * @param query - the query
 * @returns the parsed query
 * @throws BadRequest `Query syntax error` when it does not parse: the query is not echoed
 */
export function parseOperationQuery(query: string): QueryValidator {
  try {
    return new QueryValidator(query);
  } catch {
    throw new WebdaError.BadRequest("Query syntax error");
  }
}

/**
 * Refuse an input whose WebdaQL queries do not parse, before the operation starts: the same answer and the same events
 * whichever transport carries the call
 * @param schema - the input schema: its properties marked with {@link QUERY_KEYWORD} are queries
 * @param input - the validated input
 * @throws BadRequest `Query syntax error`
 */
function refuseInvalidQueries(schema: any, input: any): void {
  for (const [name, property] of Object.entries<any>(schema?.properties ?? {})) {
    if (property?.[QUERY_KEYWORD] && typeof input[name] === "string") {
      parseOperationQuery(input[name]);
    }
  }
}

/**
 * The model operations whose input is the model itself: its own schema says whether it is open
 */
const MODEL_BODY_METHODS = ["modelCreate", "modelUpdate", "modelPatch"];

/**
 * Refuse an input property the operation does not declare: it would be ignored, and a misnamed one would change what
 * the operation does (a query without its filter)
 *
 * A schema closed with `additionalProperties: false` is checked by the validator; one that sets it to anything else,
 * or composes other schemas, is open. A method that takes the context, or declares no parameter, reads the input
 * itself: only the method knows what it accepts.
 * @param operation - the operation
 * @param schema - its input schema
 * @param body - what the client sent: the parameters come from the route, which the server declares
 * @throws BadRequest naming the first unknown property
 */
function refuseUnknownInput(operation: OperationDefinition, schema: any, body: any): void {
  if (
    !schema?.properties ||
    MODEL_BODY_METHODS.includes(operation.method) ||
    schema[CONTEXT_KEYWORD]?.length ||
    ["additionalProperties", "patternProperties", "allOf", "anyOf", "oneOf", "$ref"].some(key => key in schema)
  ) {
    return;
  }
  const keys: string[] = ["modelGet", "modelDelete"].includes(operation.method)
    ? []
    : (operation.context?.pkFields ?? []);
  if (Object.keys(schema.properties).every(name => keys.includes(name))) {
    return;
  }
  const unknown = Object.keys(body).filter(key => body[key] !== undefined && !Object.hasOwn(schema.properties, key));
  if (unknown.length) {
    throw new WebdaError.BadRequest(
      `${operation.id} InvalidInput: / must NOT have additional properties (${excerpt(unknown[0])})`
    );
  }
}

/**
 * Whether a message has a text to sanitize
 * @param message - the message
 * @returns true when one of its values is a text that is not empty
 */
function hasText(message: unknown): boolean {
  const values = [message];
  while (values.length > 0) {
    const value = values.pop();
    if (typeof value === "string" && value !== "") return true;
    if (typeof value === "object" && value !== null) {
      for (const child of Object.values(value)) values.push(child);
    }
  }
  return false;
}

/**
 * The streamed input of an operation, each message sanitized then validated as it is read, like the body of a request
 * ({@link readOperationBody}), whatever the transport
 *
 * A message waits when the Markdown texts or the validation of the previous ones took too much, see
 * {@link MarkdownPace}. One without a text only waits for the validations. Once the client is gone, the messages with a text that are still waiting are dropped.
 * @param context - the context of the call
 * @param operation - the operation
 * @param source - the messages from the transport
 * @returns the messages to hand to the operation
 * @throws BadRequest for the first message that is refused, which ends the stream
 */
async function* readStreamedInput(
  context: OperationContext,
  operation: OperationDefinition,
  source: AsyncIterable<unknown>
): AsyncGenerator<unknown> {
  const modes = getInputSanitizeModes(operation);
  const queue = source instanceof AsyncQueue ? source : new AsyncQueue();
  const pace = new MarkdownPace(context, queue);
  const read = async (item: unknown) => {
    const message = await sanitizeInput(item, { modes }, context);
    if (operation.input && operation.input !== "void") {
      validateOperationInput(operation.id, operation.input, message);
    }
    return message;
  };
  for await (const item of source) {
    let message: unknown;
    // The transport stops reading while the server is the one that is busy, so its client is not cut for it
    queue.hold();
    try {
      const paced = hasText(item) || getMarkdownBudget(context).validation.usage > 0;
      message = await (paced ? pace.run(() => read(item)) : read(item));
    } finally {
      queue.release();
    }
    yield message;
  }
}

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
function primaryKeyFieldsOf(model: any): string[] {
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
const DECLARED_SUBJECT = "operationSubject";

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
function subjectOf(context: OperationContext, operationId: string, args: any[], result?: any) {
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

/**
 * Convert one path/query string to the type its schema declares
 *
 * A value that does not convert (e.g. `"abc"` or `"Infinity"` for a number) is returned unchanged so the
 * schema validation rejects it with the field name.
 * @param value - the string received in the URL
 * @param schema - the property schema
 * @param root - input schema carrying referenced definitions
 * @returns the converted value, or the string
 */
function coerceParameterValue(value: any, schema: any, root: any = schema): any {
  schema = resolveInputSchema(schema, root);
  if (schema?.anyOf || schema?.oneOf) {
    const choices = schema.anyOf ?? schema.oneOf;
    schema = choices.find((s: any) => s.type && s.type !== "null") ?? schema;
  }
  if (schema?.type === "array" && Array.isArray(value)) {
    return value.map(item => coerceParameterValue(item, schema.items, root));
  }
  if (typeof value !== "string") return value;
  switch (schema?.type) {
    case "number":
    case "integer": {
      const n = Number(value);
      // NaN and Infinity stay strings: the schema validation rejects them
      return value.trim() !== "" && Number.isFinite(n) ? n : value;
    }
    case "boolean":
      if (value === "true" || value === "1") return true;
      if (value === "false" || value === "0") return false;
      return value;
    case "array":
      return value === "" ? [] : value.split(",").map(item => coerceParameterValue(item, schema.items, root));
    default:
      return value;
  }
}

/**
 * Coerce path/query params to the type their schema declares. URL slots arrive as strings even
 * when the operation method expects a number/boolean/array (e.g. `setMetadata(index: number, ...)`
 * mounted at `{index}/{hash}` — `index` is the literal `"0"` until we coerce).
 *
 * Only values coming from the parameters are converted: the body is JSON and stays strict, a
 * body sending `"20"` for a number is a validation error.
 *
 * We mutate `merged` in place (caller forwards the same object to
 * `resolveArguments`). We do NOT use AJV's `coerceTypes` flag because that
 * setting on the singleton AJV instance flips a global mode and silently
 * widens type validation across every other call site (e.g. coercing
 * `123` → `"123"` to satisfy a `string` schema), which is the wrong default
 * for model validation.
 * @param schema - operation input schema with `properties` describing the expected types
 * @param merged - merged params + body object to coerce in place
 * @param params - the path/query parameters
 * @param body - the request body
 * @param operation - operation whose REST template identifies query catch-all fields
 */
function coerceParametersToSchema(
  schema: any,
  merged: Record<string, any>,
  params: Record<string, any>,
  body: Record<string, any>,
  operation: OperationDefinition
): void {
  if (!schema?.properties) return;
  const rest = operation.rest;
  const catchAll = rest && bindRestInput(rest.path, rest.method, schema).binding.query.find(q => q.catchAll)?.name;
  for (const [name, propSchema] of Object.entries(schema.properties as Record<string, any>)) {
    if (!(name in params) || body[name] !== undefined) continue;
    if (catchAll === name && merged[name] && typeof merged[name] === "object" && !Array.isArray(merged[name])) {
      const resolvedSchema = resolveInputSchema(propSchema, schema);
      merged[name] = Object.fromEntries(
        Object.entries(merged[name]).map(([key, value]) => [
          key,
          coerceParameterValue(value, resolvedSchema?.properties?.[key] ?? resolvedSchema?.additionalProperties, schema)
        ])
      );
    } else {
      merged[name] = coerceParameterValue(merged[name], propSchema, schema);
    }
  }
}

/**
 * Compare a path/query parameter with the body value sent for the same key
 *
 * Path and query values are always strings while the body may carry the typed value
 * @param param - the path/query parameter value
 * @param value - the body value
 * @returns true if both designate the same value
 */
function isSameParameterValue(param: any, value: any): boolean {
  if (param === value) {
    return true;
  }
  const isScalar = (v: any) => ["string", "number", "boolean", "bigint"].includes(typeof v);
  return isScalar(param) && isScalar(value) && String(param) === String(value);
}

/**
 * Name of the input property receiving the whole request body, for an operation bound that way over REST
 * @param context - the execution context
 * @param operation - the operation definition
 * @returns the property name, undefined when the body holds the input properties
 */
function getBodyParameter(context: OperationContext, operation?: OperationDefinition): string | undefined {
  return (context instanceof WebContext && operation?.rest && operation.rest.body) || undefined;
}

/**
 * Sanitization modes of the texts of an operation input
 * @param operation - the operation definition
 * @returns the modes its input schema declares, per path
 */
function getInputSanitizeModes(operation?: OperationDefinition): SanitizeModes {
  if (!operation?.input || operation.input === "void") {
    return {};
  }
  // The `?` variant only drops `required`: the base schema is a stable object, its modes are cached
  const schema = operation.input.endsWith("?") ? operation.input.slice(0, -1) : operation.input;
  return getSanitizeModes(useApplication().getSchema(schema));
}

/**
 * Sanitization modes of the texts of an operation body
 *
 * They come from the operation input schema (`x-webda-sanitize`, see {@link getSanitizeModes}), so a model
 * operation follows the `@sanitize` tags of its model.
 * @param context - the execution context
 * @param operationId - the operation identifier
 * @returns the modes, per path relative to the request body
 */
function getOperationSanitizeModes(context: OperationContext, operationId: string): SanitizeModes {
  const operation = useOperations()[operationId];
  const modes = getInputSanitizeModes(operation);
  const bodyParameter = getBodyParameter(context, operation);
  if (!bodyParameter) {
    return modes;
  }
  // The body is the value of one input property: only the paths below it apply, relative to it
  const prefix = `${bodyParameter}.`;
  return Object.fromEntries(
    Object.entries(modes)
      .filter(([path]) => path.startsWith(prefix))
      .map(([path, mode]) => [path.slice(prefix.length), mode])
  );
}

/**
 * Read the request body the way an operation receives it: HTML-sanitized, except for the texts its input schema
 * gives another mode (`@sanitize none`, `html` or `markdown`)
 *
 * The body is parsed once per context: the object returned here is the one {@link callOperation} validates, hands
 * to the authorizers and passes to the operation, and the one `context.getInput()` returns from then on. Code that
 * needs to change the body before calling the operation (a transport injecting a value) must read it with this
 * function: a body read with `context.getInput()` beforehand is read again when the operation declares modes.
 * @param context - the execution context
 * @param operationId - the operation identifier
 * @returns the body, undefined when there is none
 * @throws HttpError if the body cannot be read, see {@link checkInputRead} for one that is not JSON
 */
export async function readOperationBody(context: OperationContext, operationId: string): Promise<any> {
  const modes = getOperationSanitizeModes(context, operationId);
  // Without a mode the context is called as before, so a context that overrides getInput keeps working
  const input = await (Object.keys(modes).length > 0
    ? context.getInput({ ...DEFAULT_SANITIZE_OPTIONS, modes })
    : context.getInput());
  checkInputRead(context, useOperations()[operationId]);
  return input;
}

/**
 * Where an operation takes its input values from, over REST
 * @param operation - the operation definition
 * @returns the binding, undefined when the operation does not describe its input
 */
function getInputBinding(operation?: OperationDefinition): RestBinding | undefined {
  // Without schema ("void" by default), the method gets the body as its only argument
  const schema: any = operation?.input && operation.input !== "void" && useApplication().getSchema(operation.input);
  if (!schema) return undefined;
  // Any property is accepted
  if (!schema.properties) return { path: [], query: [], body: ["*"] };
  const { path = "", method = "post", body } = operation!.rest || {};
  return bindRestInput(path, method, schema, body).binding;
}

/**
 * Whether an operation called over HTTP leaves the request body alone: the URL gives all its input, and it can read the
 * body on its own with its own limits, a file upload for example
 * @param context - the execution context
 * @param operation - the operation definition
 * @returns true when the body is not part of the input
 */
function ownsRequestBody(context: OperationContext, operation?: OperationDefinition): boolean {
  if (!context.hasRequestBody?.() || context.getExtension("operationInputInBody")) return false;
  // The values of the query of a GET or DELETE operation can come from the body, and must not conflict with the URL
  const restMethod = typeof operation?.rest === "object" ? operation.rest.method : undefined;
  if (["get", "delete"].includes(restMethod?.toLowerCase() ?? "")) return false;
  const binding = getInputBinding(operation);
  if (!binding || binding.body.length > 0) return false;
  const params = context.getParameters();
  // Called another way than by its URL, the values are in the body
  return [...binding.path, ...binding.query.filter(q => q.required).map(q => q.name)].every(
    name => params[name] !== undefined
  );
}

/**
 * Refuse a request whose body `context.getInput()` ignored because it is not JSON, when the operation needs it: it would
 * run as if nothing was sent
 *
 * @param context - the execution context, once its input is read
 * @param operation - the operation definition
 * @throws BadRequest if the body is said to be JSON, or nothing says what it is
 * @throws UnsupportedMediaType if the body is said to be something else
 */
export function checkInputRead(context: OperationContext, operation?: OperationDefinition): void {
  if (!context.hasInvalidInput?.()) return;
  const type = context instanceof WebContext ? context.getHttpContext().getUniqueHeader("content-type") : undefined;
  const isJson = /^[^;]*json/i.test(type ?? "");
  // Without description, only a body that claims to be JSON is meant for it
  const binding = getInputBinding(operation);
  const names = binding && [
    ...binding.body,
    ...(context.getExtension("operationInputInBody") ? [...binding.path, ...binding.query] : [])
  ];
  if (names ? names.length === 0 : !isJson) return;
  if (type && !isJson) {
    throw new WebdaError.UnsupportedMediaType("Request body must be JSON");
  }
  throw new WebdaError.BadRequest("Request body is not valid JSON");
}

/**
 * Read the operation input: path/query parameters merged with the request body
 *
 * The body can complete the parameters but never replace one, so the URL always
 * identifies the target of the operation (e.g. `PUT /tasks/A` with `{ "uuid": "B" }`
 * must not act on B).
 * @param context - the execution context
 * @param operationId - the operation identifier
 * @returns the raw body, the parameters, the body object and the merged input
 * @throws BadRequest if a body value conflicts with a parameter
 * @throws HttpError if the body cannot be read
 */
async function getOperationInput(
  context: OperationContext,
  operationId: string
): Promise<{ input: any; params: Record<string, any>; body: Record<string, any>; merged: any }> {
  const params = context.getParameters() || {};
  const operation = useOperations()[operationId];
  // An error stops the operation: it must not run as if there was no body
  const input: any = ownsRequestBody(context, operation) ? undefined : await readOperationBody(context, operationId);
  const bodyParameter = getBodyParameter(context, operation);
  const body = bodyParameter
    ? input === undefined
      ? {}
      : { [bodyParameter]: input }
    : typeof input === "object" && input !== null
      ? input
      : {};
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || body[key] === undefined || isSameParameterValue(value, body[key])) {
      continue;
    }
    throw new WebdaError.BadRequest(`${operationId} InvalidInput: /${key} conflicts with path parameter`);
  }
  return { input, params, body, merged: { ...params, ...body } };
}

/**
 * Refuse the call when an authorizer did
 * @param operationId - the operation identifier
 * @param authorized - the answer of the authorizers
 * @throws Forbidden when they refused
 */
function assertAuthorized(operationId: string, authorized: true | string): void {
  if (authorized !== true) {
    useLog("DEBUG", `Operation ${operationId} refused by an authorizer`, authorized);
    throw new WebdaError.Forbidden(`${operationId} PermissionDenied`);
  }
}

/**
 * Ask the static `canAct` of the model of a class-level operation before the input is read: it only needs the caller
 * and the action
 *
 * It spares the input of a refused caller. The decision is taken when the method is called, where `canAct` also sees
 * what the authorizers and the `Webda.BeforeOperation` listeners put on the context.
 * @param context - the execution context
 * @param operation - the operation definition
 * @throws Forbidden when refused
 */
async function checkStaticAction(context: OperationContext, operation: OperationDefinition): Promise<void> {
  const { model, action } = operation.context ?? {};
  if (operation.model && !operation.service && operation.static !== false) {
    await checkStaticModelPermission(useModel(operation.model), context, operation.method);
  } else if (operation.method === "modelAction" && action?.global) {
    await checkStaticModelPermission(model, context, action.name);
  }
}

/**
 * Ask again whether the caller of a running stream may call its operation, with the roles it has now
 *
 * The input was accepted when the call started, and so was the second factor: its freshness is not asked again.
 * @param context - the execution context
 * @param operationId - the operation identifier
 * @param input - the validated input of the call
 * @param instance - the object the method runs on, undefined when there is none
 * @throws Forbidden when it lost the right
 * @throws Error when its user cannot be read
 */
async function renewAuthorization(
  context: OperationContext,
  operationId: string,
  input: any,
  instance: any
): Promise<void> {
  const operation = useOperations()[operationId];
  const manager = useService("SessionManager");
  await refreshSessionRoles(context, userId => manager.getRecentUser?.(userId));
  if (areRolesUnread(context.getSession())) {
    throw new Error("Cannot read the roles of the user");
  }
  await renewOperationAccess(context, operationId, { input });
  if (instance === undefined) {
    await checkStaticAction(context, operation);
  } else if (!(await isModelActionAllowed(instance, context, operation.method, useModel(operation.model!)))) {
    throw new WebdaError.Forbidden(`Action ${operation.method} not allowed`);
  }
}

/**
 * Ask again whether the caller of a running stream may call an operation: its `permission` and the authorizers, asked
 * with `renewal: true`
 *
 * For a stream that stands for other operations than the one it answers (a watch of models reads them): register it
 * with {@link addOperationRenewal}, which runs it after the roles of the session were read again.
 * @param context - the execution context
 * @param operationId - the operation identifier
 * @param options - what to ask, as when the stream opened
 * @param options.input - the input the operation was authorized with
 * @param options.step - the part of the authorizers to ask, all of them by default
 * @throws Forbidden when the caller lost the right
 * @throws HttpError thrown by an authorizer
 */
export async function renewOperationAccess(
  context: OperationContext,
  operationId: string,
  options: { input?: any; step?: AuthorizationStep } = {}
): Promise<void> {
  const operation = useInstanceStorage().operations[operationId];
  if (!checkOperationPermission(context, operationId, operation)) {
    throw new WebdaError.Forbidden(`${operationId} PermissionDenied`);
  }
  const asked = { input: options.input, probe: false, renewal: true };
  assertAuthorized(operationId, await runAuthorizers(context, operationId, operation, asked, options.step));
}

/**
 * Ask more each time the authorization of the stream a context answers is renewed, after what is already asked
 *
 * Called by the method of a streaming operation before it gives its stream. It lasts as long as the operation the
 * transport called.
 * @param context - the context of the stream
 * @param renew - throws to end the stream with its error
 */
export function addOperationRenewal(context: OperationContext, renew: () => Promise<void>): void {
  const renewal = context.getExtension<() => Promise<void>>(OPERATION_RENEWAL);
  context.setExtension(OPERATION_RENEWAL, async () => {
    await renewal?.();
    await runWithContext(context, renew);
  });
}

/**
 * Ask what the method of an operation asks before it acts, for a dry call that does not execute it: a caller gets
 * the refusal of the real call
 *
 * A service checking its caller inside its methods does the same with `authorizeDryRun(method, args)`.
 * @param context - the execution context
 * @param operation - the operation definition
 * @param args - the arguments of the call
 * @throws the refusal of the real call
 */
async function authorizeDryRun(context: OperationContext, operation: OperationDefinition, args: any[]): Promise<void> {
  if (operation.service) {
    await useService(operation.service as any).authorizeDryRun?.(operation.method, args);
  } else {
    const model = useModel(operation.model!);
    if (operation.static === false) {
      const { key } = splitKeyArguments(primaryKeyFieldsOf(model), args);
      await loadModelForAction(model, key, context, operation.method);
    } else {
      await checkStaticModelPermission(model, context, operation.method);
    }
  }
}

/**
 * Run authorization checks, reporting a refusal as `Webda.OperationRefused`
 * @param context - the execution context
 * @param operationId - the operation identifier
 * @param checks - the checks, throwing to refuse
 * @throws the error of the checks
 */
async function authorizeCall(
  context: OperationContext,
  operationId: string,
  checks: () => Promise<void>
): Promise<void> {
  try {
    await checks();
  } catch (err) {
    await waitCoreEvent("Webda.OperationRefused", { context, operationId, error: err as Error });
    throw err;
  }
}

/**
 * Check if an operation can be executed with the current context.
 *
 * The caller is authorized first: whatever refuses it without the input answers before the input is read.
 * @param context - the execution context
 * @param operationId - the operation identifier
 * @param prepareInput - called once the caller is authorized, before the input is read
 */
async function checkOperation(context: OperationContext, operationId: string, prepareInput?: () => Promise<void>) {
  context.setExtension("operationResolvedInput", undefined);
  const operations = useOperations();
  const operation = operations[operationId];
  if (!operation) {
    throw new WebdaError.NotFound(`${operationId} Unknown`);
  }
  const flags = getOperationFeatureFlags(operationId, operation);
  if (flags.length > 0) {
    for (const flag of flags) {
      const enabled = await isFeatureEnabled(flag, { context, operationId });
      if (!enabled) {
        context.setExtension("operationDisabled", true);
        emitCoreEvent("Webda.OperationDisabled", { context, operationId, flag });
        try {
          useMetric<Counter>(Counter, {
            name: "operation_disabled_total",
            help: "Total number of disabled operation calls",
            labelNames: ["operation", "flag"]
          })?.inc?.({ operation: operationId, flag });
        } catch {
          // Metrics optional / not initialized
        }
        throw new WebdaError.NotFound(`${operationId} Unknown`);
      }
    }
  }
  await refreshSessionRoles(context);
  const streamed = hasStreamedInput(operation);
  const hasInput = !streamed && operation.input && operation.input !== "void";
  // Without an input to validate, everything is decided here
  const step = hasInput ? "access" : undefined;
  const exact = { input: undefined, probe: false };
  await authorizeCall(context, operationId, async () => {
    if (!checkOperationPermission(context, operationId, operation)) {
      throw new WebdaError.Forbidden(`${operationId} PermissionDenied`);
    }
    checkOperationMfa(context, operationId, operation);
    assertAuthorized(operationId, await runAuthorizers(context, operationId, operation, exact, step));
    await checkStaticAction(context, operation);
  });
  await prepareInput?.();
  if (streamed) {
    if (!context.getExtension("operationInputStream")) {
      throw new WebdaError.BadRequest(`${operationId} expects a stream of messages (gRPC stream or WebSocket)`);
    }
    // Each message is sanitized and validated as the operation reads it (resolveArguments): the authorizers decided without input
  } else if (hasInput) {
    // Validate the merged (path params + request body) against the input schema.
    // Path params (e.g., {uuid}, {hash}) are provided via context.getParameters()
    // and must be merged with the body before validation because schemas like
    // uuidRequest and binaryHashRequest declare them as required properties.
    const { merged, params, body } = await getOperationInput(context, operationId);
    // Coerce string path/query params (e.g. `"0"`) to the type the
    // schema declares before validation runs, so AJV doesn't reject
    // `index: "0"` against `{ type: "number" }`. Mutates `merged` in
    // place so `resolveArguments` sees the typed value too.
    const app = useApplication();
    const inputSchema = app.getSchema(operations[operationId].input);
    coerceParametersToSchema(inputSchema, merged, params, body, operations[operationId]);
    validateOperationInput(operationId, operations[operationId].input, merged);
    refuseUnknownInput(operation, inputSchema, body);
    refuseInvalidQueries(inputSchema, merged);
    context.setExtension("operationResolvedInput", merged);
    const options = { input: merged, probe: false };
    await authorizeCall(context, operationId, async () =>
      assertAuthorized(operationId, await runAuthorizers(context, operationId, operation, options, "input"))
    );
  }
}

/**
 * Resolve method arguments from the OperationContext using the operation's input schema metadata.
 *
 * The REST transport merges path/query params into the context so that `context.getParameters()`
 * contains URL-derived values (e.g., `{uuid}`) while `context.getInput()` contains the request
 * body. This function merges both sources (a body value conflicting with a param is rejected)
 * and extracts arguments based on the `input` schema property names and order.
 *
 * @param context - the execution context
 * @param operation - the operation definition
 * @returns an array of resolved arguments to pass to the operation method
 */
export async function resolveArguments(context: OperationContext, operation: OperationDefinition): Promise<any[]> {
  if (hasStreamedInput(operation)) {
    const source = context.getExtension<AsyncIterable<unknown>>("operationInputStream");
    const stream = readStreamedInput(context, operation, source);
    const next = stream.next.bind(stream);
    stream.next = () => {
      const message = next();
      // An operation may ask for a message before it awaits it: a cut meanwhile must not be an unhandled rejection
      message.catch(() => {});
      return message;
    };
    return [stream];
  }
  // Prefer the merged-and-coerced object that `checkOperation` left on the
  // context. Re-merging here would discard AJV's `coerceTypes` rewrites
  // (e.g. string `"0"` from a `{index}` URL slot back to a `number`).
  // Falls back to a fresh merge for code paths that bypass `checkOperation`
  // (currently only `Test.Op` unit tests).
  const resolved = await getOperationInput(context, operation.id);
  const input = resolved.input;
  const merged = context.getExtension<any>("operationResolvedInput") ?? resolved.merged;

  // Use input schema properties to determine argument order
  const positions = getArgumentPositions(operation);
  if (positions) {
    // Extract values by schema property names from the merged params + body
    return positions.names.map(name => (positions.contexts.has(name) ? context : merged[name]));
  }

  // No schema: pass input as single arg if present
  if (input !== undefined && input !== null) {
    return [input];
  }
  return [];
}

/**
 * What each positional argument of an operation stands for, as its input schema describes its parameters
 * @param operation - the operation definition
 * @returns the name of each argument in order and the ones that receive the context, undefined when the input schema
 * has no `properties`: the input is then the only argument
 */
function getArgumentPositions(
  operation: Pick<OperationDefinition, "input"> | undefined
): { names: string[]; contexts: Set<string> } | undefined {
  if (!operation?.input || operation.input === "void") {
    return undefined;
  }
  const schema: any = useApplication().getSchema(operation.input);
  if (!schema?.properties || schema[STREAM_SCHEMA_KEYWORD]) {
    return undefined;
  }
  return {
    // The compiler lists every parameter when some receive the context instead of an input value
    names: schema[ARGUMENTS_KEYWORD] ?? Object.keys(schema.properties),
    contexts: new Set<string>(schema[CONTEXT_KEYWORD] ?? [])
  };
}

/**
 * Whether the operation input schema describes the method parameters, even when it lists none
 * @param operation - the operation definition
 * @returns true when the input schema has `properties`
 */
function describesParameters(operation: OperationDefinition): boolean {
  return getArgumentPositions(operation) !== undefined;
}

/**
 * Longest pattern accepted by pattern matching
 */
const MAX_PATTERN_LENGTH = 1024;

/**
 * Convert a glob-like pattern to a RegExp for operation id matching.
 * `*` matches any characters, `?` matches a single character.
 * @param pattern - pattern to convert
 * @returns regular expression
 */
function globToRegExp(pattern: string): RegExp {
  if (pattern.length > MAX_PATTERN_LENGTH) {
    throw new Error("Operation pattern too long");
  }
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`);
}

/**
 * Check if an operation id matches a glob pattern (e.g. "Billing.*", "User.Delete", "*")
 * @param pattern - glob pattern
 * @param operationId - operation id
 * @returns true if matches
 */
export function matchesOperationPattern(pattern: string, operationId: string): boolean {
  if (pattern === "*" || pattern === operationId) {
    return true;
  }
  return globToRegExp(pattern).test(operationId);
}

/**
 * Check if an operation id matches any pattern in a list
 * @param patterns - array of glob patterns
 * @param operationId - operation id
 * @returns true if any pattern matches
 */
export function matchesAnyPattern(patterns: string[] | undefined, operationId: string): boolean {
  if (!patterns || !Array.isArray(patterns) || patterns.length === 0) {
    return false;
  }
  return patterns.some(pattern => matchesOperationPattern(pattern, operationId));
}

/**
 * Decide whether an operation is read-only:
 * - op.mcp?.readOnly if explicitly set (boolean)
 * - otherwise op.rest?.method === "get" (case-insensitive)
 * - otherwise /\.(Get|Query)$/.test(id)
 *
 * @param id - operation id
 * @param op - operation definition
 * @returns true if the operation is read-only
 */
export function isReadOnlyOperation(id: string, op?: Partial<OperationDefinition>): boolean {
  if (op?.mcp && typeof op.mcp === "object" && op.mcp.readOnly !== undefined) {
    return !!op.mcp.readOnly;
  }
  if (
    op?.rest &&
    typeof op.rest === "object" &&
    typeof op.rest.method === "string" &&
    op.rest.method.toLowerCase() === "get"
  ) {
    return true;
  }
  return /\.(Get|Query)$/.test(id);
}

/**
 * Decide whether an operation call should run in dry-run mode.
 *
 * Resolution order:
 * 1. Already dry: the execution is dry (`useDryRun()`), whatever the context of the call: an operation called by a
 *    dry operation or inside `runDryRun` stays dry, also under `runAsSystem` or with a new context.
 * 2. Enforce: if operation matches parameters.dryRun.enforce, always dry (wins over exclude).
 * 3. Exclude: if operation matches parameters.dryRun.exclude, turns off sources 4 & 5 (never overrides enforce).
 * 4. Global switch: parameters.dryRun.enabled === true.
 * 5. Per-call request ({@link isDryRunRequested}), unless the operation that makes the call on this context was
 *    asked the same and runs for real (source 3).
 *
 * @param context - execution context
 * @param operationId - operation id
 * @returns true if the call should run in dry mode
 */
export function resolveDryRun(context: OperationContext, operationId: string): boolean {
  const state = useDryRunState();
  if (state?.dry === true) {
    return true;
  }

  const dryRunConfig = useDryRunParameters();

  // 1. Enforce
  if (matchesAnyPattern(dryRunConfig?.enforce, operationId)) {
    return true;
  }

  // Check exclude: turns off sources 2 and 3
  const isExcluded = matchesAnyPattern(dryRunConfig?.exclude, operationId);
  if (isExcluded) {
    return false;
  }

  // 2. Global switch
  if (dryRunConfig?.enabled === true) {
    return true;
  }

  // 3. Per-call request
  if (state?.declined && state.context === context) {
    return false;
  }
  return isDryRunRequested(context, dryRunConfig);
}

/**
 * Read the `dryRun` parameter of the application
 * @returns the parameter, undefined outside an application or during bootstrap
 */
function useDryRunParameters(): any {
  let parameters: any;
  try {
    parameters = useParameters()?.dryRun;
  } catch {
    // Outside an application or during bootstrap
  }
  return parameters;
}

/**
 * Whether a context asks for a dry run:
 * - context.getExtension("requestedDryRun") === true
 * - REST header `X-Webda-Dry-Run: true` when parameters.dryRun.allowRequest === true
 * @param context - execution context
 * @param dryRunConfig - the `dryRun` parameter of the application
 * @returns true if the context asks for it
 */
function isDryRunRequested(context: OperationContext, dryRunConfig: any): boolean {
  if (context?.getExtension?.("requestedDryRun") === true) {
    return true;
  }
  if (dryRunConfig?.allowRequest === true) {
    const httpCtx = (context as any)?.getHttpContext?.();
    const header = httpCtx?.getHeader?.("x-webda-dry-run") ?? (context as any)?.getHeader?.("x-webda-dry-run");
    return header === "true" || (Array.isArray(header) && header[0] === "true");
  }
  return false;
}

const SECRET_REGEX = /password|secret|token|credential|authorization/i;
const SECRET_MASK = MASKED_VALUE;
/** What stands for an argument that is the context of the call: it is in the event already */
const CONTEXT_ARGUMENT = "[Context]";

/**
 * Mask sensitive values in an argument (passwords, tokens, SecretString, fields marked `@Masked`, etc.)
 * @param val - value to mask
 * @param seen - tracking set for circular reference protection
 * @param input - fields to mask, with their mask, in a value that has no class of its own
 * @returns masked value
 */
export function maskValue(
  val: unknown,
  seen = new WeakSet<object>(),
  input: Record<string, string | undefined> = {}
): unknown {
  if (val === null || val === undefined) {
    return val;
  }
  if (typeof val === "object" && "getValue" in val && typeof (val as any).getValue === "function") {
    return SECRET_MASK;
  }
  if (typeof val !== "object") {
    return val;
  }
  if (val instanceof Date || val instanceof RegExp) {
    return val;
  }
  if (seen.has(val)) {
    return "[Circular]";
  }
  seen.add(val);
  if (Array.isArray(val)) {
    return val.map(item => maskValue(item, seen, input));
  }
  // Fields declared @Masked on the class of the value use their mask; what comes from a request has no class, and
  // uses the ones of the model it is the input of
  const masked = { ...input, ...getMaskedFields(val) };
  // Object.fromEntries defines own properties: no key of the input is written through, so none reaches a prototype
  return Object.fromEntries(
    Object.entries(val).map(([key, propVal]) => [
      key,
      Object.hasOwn(masked, key)
        ? applyMask(propVal, masked[key])
        : SECRET_REGEX.test(key)
          ? SECRET_MASK
          : maskValue(propVal, seen)
    ])
  );
}

/**
 * Mask secrets in an array of arguments
 *
 * An argument is masked like the value of a key of its name when the operation is given: an operation receives the
 * properties of its input schema as positional arguments, so the secret is the argument itself, not one of its keys.
 * @param args - array of arguments
 * @param model - the model the arguments are the input of: its `@Masked` fields are masked in the arguments that
 * are not instances of a class, as the ones read from a request
 * @param operation - the operation the arguments were resolved for ({@link resolveArguments}): the properties of its
 * input schema name them
 * @returns array with secrets masked
 */
export function maskArguments(
  args: unknown[],
  model?: unknown,
  operation?: Pick<OperationDefinition, "input">
): unknown[] {
  let type = model;
  if (typeof type === "string") {
    try {
      type = useModel(type);
    } catch {
      // Not a model of the application: nothing more to mask
    }
  }
  const input = typeof type === "function" ? getMaskedFields(type.prototype) : {};
  const positions = getArgumentPositions(operation);
  return args.map((arg, index) => {
    const name = positions?.names[index];
    if (name === undefined) {
      return maskValue(arg, new WeakSet(), input);
    }
    if (positions!.contexts.has(name)) {
      return CONTEXT_ARGUMENT;
    }
    // An argument that is not given stays so: a mask would tell a listener that a secret was sent
    if (arg === undefined || arg === null) {
      return arg;
    }
    // The rules of a key apply to the argument that stands for it
    if (Object.hasOwn(input, name)) {
      return applyMask(arg, input[name]);
    }
    return SECRET_REGEX.test(name) ? SECRET_MASK : maskValue(arg, new WeakSet(), input);
  });
}

/**
 * Operations whose output schema cannot be used: reported once
 */
const unusableOutputSchemas = new WeakSet<OperationDefinition>();

/**
 * The `Output` views of the models as an answer is checked against them: without their required attributes
 */
const modelOutputSchemas = new WeakMap<object, object>();

/**
 * The schema an object of a model is checked against when an operation answers it
 *
 * `<Model>.Create` accepts an object without its required attributes, on every transport: such an object is stored,
 * and read back as it is. Only what the object holds is checked.
 * @param view - the `Output` view of the model
 * @returns the view, without its required attributes
 */
function modelOutputSchema(view: any): any {
  const existing = modelOutputSchemas.get(view);
  if (existing) {
    return existing;
  }
  const schema = { ...view, required: [] };
  modelOutputSchemas.set(view, schema);
  return schema;
}

/**
 * Check what an operation returned against its output schema, when the application asks for it with its
 * `operationOutputValidation` parameter (`warn` or `error`): it is not checked otherwise
 *
 * The schema is the one the operation names as `output`, the `Output` view for a model, see
 * {@link modelOutputSchema}. What is checked is the public form about to be written, as JSON. A streamed result, and
 * what a method writes to the context itself, are not.
 * @param operationId - the operation identifier
 * @param operation - the operation definition
 * @param output - the public form of the result
 * @throws Error with `error`, when the output does not match: the caller gets a 500 and nothing of the result
 */
function checkOperationOutput(operationId: string, operation: OperationDefinition, output: unknown): void {
  const mode = useParameters()?.operationOutputValidation;
  if ((mode !== "warn" && mode !== "error") || !operation.output || operation.output === "void") {
    return;
  }
  const app = useApplication();
  const view = (app.getModels()[operation.output] as any)?.Metadata?.Schemas?.Output;
  const schema = view ? modelOutputSchema(view) : app.getSchema(operation.output);
  // Bytes are not described by a schema
  if (!schema || unusableOutputSchemas.has(operation) || Buffer.isBuffer(output)) {
    return;
  }
  try {
    validateSchemaDefinition(schema, JSON.parse(JSON.stringify(output)));
  } catch (err) {
    if (!(err instanceof ValidationError)) {
      // A schema that refers to another document, for example
      unusableOutputSchemas.add(operation);
      useLog(
        "WARN",
        `Operation ${operationId}: its output schema '${operation.output}' cannot be used`,
        (err as any).message
      );
      return;
    }
    const details = err.errors
      .slice(0, MAX_VALIDATION_ERRORS)
      .map(error => `${error.instancePath || "/"} ${error.message}`)
      .join("; ");
    const message = `Operation ${operationId}: its result does not match its output schema '${operation.output}': ${details}`;
    if (mode === "error") {
      throw new Error(message);
    }
    useLog("WARN", message);
  }
}

/**
 * Options of {@link callOperation}
 */
export type CallOperationOptions = {
  /**
   * Called once the caller is authorized and before the input is read, for a transport that has to read or complete the
   * input: nothing of the request is parsed for a caller that is refused
   */
  prepareInput?: () => Promise<void>;
  /**
   * Receives what the method returned, as it returned it, in place of the context: nothing is written. For a transport
   * that builds its answer from the objects themselves and gives them their public form on its own (GraphQL resolves
   * the fields of a model on the object). A streamed result is still written chunk by chunk
   *
   * A call that a dry run skips hands its `DryRunResult` in place of a result: `info.dryRun` tells, for a caller that
   * would take it for what the method returns
   */
  takeResult?: (result: unknown, info: { dryRun: boolean }) => void;
  /**
   * For an operation called by another one on the context of its caller: write its result on that context, as the
   * answer of the caller. Without it such a call writes nothing: what the method returned (or the report of a dry call)
   * goes to `takeResult`, and the caller answers for itself
   */
  writeResult?: boolean;
};

/**
 * Call an operation within the framework
 *
 * All of it runs in the context of the operation: `useContext()` is the caller in the checks, the listeners and the
 * method, whatever the transport. The result is written in its public form ({@link toOperationOutputAsync}).
 * When transaction participants are registered (see {@link registerOperationTransactionParticipant}), the outermost
 * operation runs in a transaction: begun after the checks and before `Webda.BeforeOperation`, committed once the
 * method resolved (a streamed result fully written) and before `Webda.OperationSuccess`, rolled back before
 * `Webda.OperationFailure`. Nested operations join it.
 * @param context - the execution context
 * @param operationId - the operation identifier
 * @param options - what the transport does along the call
 * @returns once the operation finished
 */
export async function callOperation(
  context: OperationContext,
  operationId: string,
  options: CallOperationOptions = {}
): Promise<void> {
  const participants = listOperationTransactionParticipants();
  // A nested operation joins the transaction of the outermost one
  const transaction =
    participants.length > 0 && !useOperationTransaction() ? new OperationTransaction(context) : undefined;
  // Dry for this call and the ones it makes, under any context, not for what the caller does next
  const dry = resolveDryRun(context, operationId);
  const state = { dry, context, declined: !dry && isDryRunRequested(context, useDryRunParameters()) };
  // What the call sets on its context is its own: operations called at the same time on one context do not share it
  const scope = createOperationScope(context, operationId);
  return runWithContext(context, () =>
    runWithOperationScope(scope, () =>
      runWithDryRunState(state, () =>
        transaction
          ? transaction.run(() =>
              executeOperation(context, operationId, options, dry, scope, transaction, participants)
            )
          : executeOperation(context, operationId, options, dry, scope)
      )
    )
  );
}

/**
 * The pairs of operations already reported by {@link reportUnusedResult}
 */
const reportedUnusedResults = new Set<string>();

/**
 * Report an operation that answered nothing while an operation it called on its context returned a result that went
 * nowhere: before `writeResult` that result was the answer of the request
 * @param operationId - the operation its transport called
 * @param nested - the operation it called
 */
function reportUnusedResult(operationId: string, nested: string): void {
  const pair = `${operationId} ${nested}`;
  if (reportedUnusedResults.has(pair)) return;
  reportedUnusedResults.add(pair);
  useLog(
    "WARN",
    `Operation ${operationId} answers nothing and drops the result of ${nested}, called on its context: ` +
      `pass { writeResult: true } to callOperation for ${nested} to answer, or takeResult to read its result`
  );
}

/**
 * Run an operation, within its context: checks, events, method call and result writing
 * @param context - the execution context
 * @param operationId - the operation identifier
 * @param options - what the transport does along the call
 * @param isDry - whether the call runs in dry mode
 * @param scope - the scope of the call
 * @param transaction - the transaction to drive, undefined when the operation does not own one
 * @param participants - the participants to enlist in the transaction
 */
async function executeOperation(
  context: OperationContext,
  operationId: string,
  options: CallOperationOptions,
  isDry: boolean,
  scope: OperationScope,
  transaction?: OperationTransaction,
  participants: OperationTransactionParticipant[] = []
): Promise<void> {
  const operations = useOperations();
  useLog("DEBUG", "Call operation", operationId);
  let callArgs: any[] = [];
  let resolvedArgs: unknown[] | undefined;
  let maskedArgs: unknown[] | undefined;
  // Masked when a listener reads them: most calls have none that does
  const masked = () =>
    (maskedArgs ??=
      resolvedArgs && maskArguments(resolvedArgs, operations[operationId]?.context?.model, operations[operationId]));
  const withArguments = <E extends object>(event: E): E & { arguments?: unknown[] } =>
    Object.defineProperty(event, "arguments", { get: masked, enumerable: true });
  let result: any;
  let instance: any;
  const started = performance.now();
  const duration = () => Math.round(performance.now() - started);
  // The one of the outermost operation: a transport watches the call it started
  let renewed = false;
  // What was declared before the call is not the subject of this operation; it is back after
  const callerSubject = context.getExtension(DECLARED_SUBJECT);
  context.setExtension(DECLARED_SUBJECT, undefined);

  const depth = scope.depth;
  // The body of the context is the answer of the operation its transport called: an operation called by that one
  // gives its result to its caller
  const answers = depth === 0 || options.writeResult === true;

  // The header tells how the call of the transport ran: an operation it calls on its context does not answer for it
  if (isDry && depth === 0) {
    try {
      context.setHeader?.("X-Webda-Dry-Run", "true");
    } catch {
      // Stream or context does not support setHeader
    }
  }

  try {
    context.setExtension("operation", operationId);
    await checkOperation(context, operationId, options.prepareInput);
    context.setExtension("operationContext", operations[operationId].context || {});
    // One for the context: the stream of a transport is the one of the operation it called, and the operations that
    // one calls run under its renewal
    if (!context.getExtension(OPERATION_RENEWAL)) {
      const input = context.getExtension("operationResolvedInput");
      renewed = true;
      context.setExtension(OPERATION_RENEWAL, () =>
        runWithContext(context, () => renewAuthorization(context, operationId, input, instance))
      );
    }
    if (transaction) {
      transaction.operation = operations[operationId];
      for (const participant of participants) {
        await transaction.enlist(participant);
      }
    }
    await askCoreEvent("Webda.BeforeOperation", { context, operationId, dryRun: isDry || undefined });

    // Resolve arguments from context using the operation's input schema
    const args = await resolveArguments(context, operations[operationId]);

    // Without an input schema describing the parameters, pass the context for backward compatibility with
    // methods that still use the context-based calling convention. A method whose schema lists no parameter is
    // called without arguments, so a cache keyed on its arguments can hit
    callArgs = args.length > 0 || describesParameters(operations[operationId]) ? args : [context];
    resolvedArgs = args;

    const opDef = operations[operationId];
    const dryRunMode = opDef.dryRun ?? (isReadOnlyOperation(operationId, opDef) ? "execute" : "skip");

    if (isDry && dryRunMode === "skip") {
      await authorizeDryRun(context, opDef, callArgs);
      const dryArgs = masked()!;
      useLog("INFO", `DRY RUN ${operationId}`, ...dryArgs);
      const subject = subjectOf(context, operationId, callArgs);
      await emitCoreEvent("Webda.OperationDryRun", {
        context,
        operationId,
        arguments: dryArgs,
        subject
      });
      const dryResult: DryRunResult = {
        dryRun: true,
        operationId,
        arguments: dryArgs,
        ...(subject ? { subject } : {})
      };
      const streaming = getOperationStreaming(opDef);
      if (options.takeResult) {
        options.takeResult(dryResult, { dryRun: true });
      } else if (!answers) {
        noteUnusedResult(scope);
      } else {
        if (streaming === "server" || streaming === "bidi" || opDef.generator) {
          context.setExtension("operationStreaming", true);
        }
        context.write(dryResult);
      }
      // Nothing was written, the transaction still has to end: commit it like a normal call
      await transaction?.commit();
      await waitCoreEvent(
        "Webda.OperationSuccess",
        withArguments({
          context,
          operationId,
          duration: duration(),
          subject,
          dryRun: true
        })
      );
      return;
    }

    // Call the method with resolved arguments
    if (opDef.service) {
      result = await useService(opDef.service as any)[opDef.method](...callArgs);
    } else if (opDef.model) {
      const modelClass = useModel(opDef.model);
      const method = opDef.method;
      if (opDef.static === false) {
        // Instance method — load the model instance as the caller (a missing object and an object the caller may
        // not read answer the same NotFound; a refused method is Forbidden) and call the method on it
        // The leading arguments are the primary key, one per key field
        const { key, rest } = splitKeyArguments(primaryKeyFieldsOf(modelClass), callArgs);
        instance = await loadModelForAction(modelClass, key, context, method);
        result = await instance[method](...rest);
      } else {
        // Static/class method — the model's static canAct is asked without object
        await checkStaticModelPermission(modelClass, context, method);
        result = await (modelClass as unknown as Record<string, (...args: any[]) => any>)[method](...callArgs);
      }
    } else {
      throw new Error(`${operationId} NoServiceOrModel`);
    }

    // Handle return value — only write if the method hasn't already
    // written to the context (avoid duplicating the response body when
    // both the method and callOperation try to write the same value).
    if (result !== undefined && result !== null) {
      if (typeof result[Symbol.asyncIterator] === "function") {
        if (!answers) {
          throw new Error(
            `${operationId} streams its result: call it with its own context, or with the writeResult option`
          );
        }
        // AsyncGenerator — stream each yielded value; flag it so contexts
        // (e.g. MCP) can tell streamed chunks from a single written result.
        // The generator body runs during iteration: wait whenever the client cannot take more (backpressure)
        context.setExtension("operationStreaming", true);
        for await (const chunk of result) {
          if (context.write(await toOperationOutputAsync(chunk)) === false) await context.drained();
        }
      } else if (options.takeResult) {
        options.takeResult(result, { dryRun: false });
      } else if (answers && context.getOutput() === undefined) {
        // Normal return — write to context only if nothing written yet, built as the caller (a DTO may depend on it)
        const output = await toOperationOutputAsync(result);
        checkOperationOutput(operationId, opDef, output);
        context.write(output);
      } else if (!answers) {
        noteUnusedResult(scope);
      }
    }
    if (depth === 0 && scope.unusedResult && (result ?? undefined) === undefined && context.getOutput() === undefined) {
      reportUnusedResult(operationId, scope.unusedResult);
    }

    // Commit before the success listeners run: they only ever see committed data
    await transaction?.commit();

    await waitCoreEvent(
      "Webda.OperationSuccess",
      withArguments({
        context,
        operationId,
        duration: duration(),
        subject: subjectOf(context, operationId, callArgs, result),
        dryRun: isDry || undefined
      })
    );
  } catch (err) {
    // Roll back before the failure listeners run; a rollback error is logged and never hides the original error
    await transaction?.rollback(err);
    if (!context.getExtension("operationDisabled")) {
      await waitCoreEvent(
        "Webda.OperationFailure",
        withArguments({
          context,
          operationId,
          error: err as Error,
          duration: duration(),
          subject: subjectOf(context, operationId, callArgs),
          dryRun: isDry || undefined
        })
      );
    }
    throw err;
  } finally {
    if (renewed) {
      context.setExtension(OPERATION_RENEWAL, undefined);
    }
    context.setExtension("operationDisabled", undefined);
    // Left to the operation its transport called: one it calls does not clear what it keeps there
    if (depth === 0) context.setExtension("event", undefined);
    context.setExtension(DECLARED_SUBJECT, callerSubject);
  }
}

/**
 * Remember, for the operation its transport called, that the result of an operation called on its context went
 * nowhere
 * @param scope - the scope of the operation whose result is dropped
 */
function noteUnusedResult(scope: OperationScope): void {
  let root = scope;
  // An operation called on another context can stand between the two
  while (root.depth > 0 || root.context !== scope.context) {
    root = root.parent!;
  }
  root.unusedResult ??= scope.operationId;
}

/**
 * Get available operations
 * @returns the result
 */
export function listOperations(): { [key: string]: Omit<OperationDefinition, "service" | "method"> } {
  const list: { [key: string]: Omit<OperationDefinition, "service" | "method"> } = {};
  const operations = useOperations();
  Object.keys(operations).forEach(o => {
    const { service: _service, method: _method, ...rest } = operations[o];
    list[o] = {
      ...rest,
      featureFlags: getOperationFeatureFlags(o, operations[o])
    };
  });
  return list;
}

/**
 * Get available operations with full details including service/method.
 * Intended for debug/introspection only.
 * @returns operations map with all fields
 */
export function listFullOperations(): { [key: string]: OperationDefinition } {
  const list: { [key: string]: OperationDefinition } = {};
  const operations = useOperations();
  Object.keys(operations).forEach(o => {
    list[o] = {
      ...operations[o],
      featureFlags: getOperationFeatureFlags(o, operations[o])
    };
  });
  return list;
}

/**
 * The operations already reported by {@link reportMissingInputSchema}
 */
const reportedMissingInputSchemas = new Set<string>();

/**
 * Tell whether a function declares a parameter
 *
 * `length` stops at the first parameter that has a default value and does not count a rest parameter: the source of
 * the function tells for them.
 * @param method - the function
 * @returns true when it declares one
 */
export function declaresParameters(method: Function): boolean {
  if (method.length > 0) return true;
  const source = Function.prototype.toString.call(method).replace(/\/\*[\s\S]*?\*\//g, "");
  const open = source.indexOf("(");
  return open >= 0 && !/^\s*\)/.test(source.substring(open + 1));
}

/**
 * Report a method that has parameters while the application has no input schema for it: the operation would be
 * registered with `"void"`, take anything and hand the context to its method. The compiler writes an input schema for
 * every method it exposes, so the `webda.module.json` is older than the code, or the class was never compiled
 * @param operationId - the operation identifier
 * @param method - the method the operation calls, when it is known
 * @param schema - the name of the input schema that is missing
 * @param compiled - whether the module of the application declares the class of the method
 * @throws Error when the class is a compiled one: the application does not start with a module that is out of date
 */
export function reportMissingInputSchema(
  operationId: string,
  method: unknown,
  schema: string,
  compiled: boolean = false
): void {
  // The decorators wrap the method
  while (typeof (method as any)?.__original === "function") {
    method = (method as any).__original;
  }
  if (typeof method !== "function" || !declaresParameters(method)) {
    return;
  }
  const message =
    `Operation ${operationId}: its method has parameters and the application has no input schema '${schema}' ` +
    "for it, its input is not validated: build the application (webdac build), its webda.module.json is older than its code";
  if (compiled) {
    throw new Error(message);
  }
  if (!reportedMissingInputSchemas.has(operationId)) {
    reportedMissingInputSchemas.add(operationId);
    useLog("ERROR", message);
  }
}

/**
 * Register a new operation within the app
 * @param operationId - the operation identifier
 * @param definition - the definition object
 * @throws FatalInitError when the definition has a `permissionQuery`
 * @throws Error when the definition names an input or output schema that does not exist
 */
export function registerOperation(
  operationId: string,
  definition: Omit<OperationDefinition, "id" | "input" | "output"> & { input?: string; output?: string }
) {
  // Check operation naming convention
  if (!operationId.match(/^([A-Z][A-Za-z0-9]*\.)*([A-Z][a-zA-Z0-9]*)$/)) {
    throw new Error(`OperationId ${operationId} must match ^([A-Z][A-Za-z0-9]*.)*([A-Z][a-zA-Z0-9]*)$`);
  }

  // Nothing would check it: an operation built before the build refused it would be open to every caller
  if ((definition as OperationParameters).permissionQuery !== undefined) {
    throw new WebdaError.FatalInitError(`Operation ${operationId}: permissionQuery is not supported, use permission`);
  }

  if (definition.featureFlag === true) {
    definition.featureFlag = operationId;
  }

  // Check if service and method exist
  if (definition.model !== undefined) {
    const model = useModel(definition.model);
    if (!model || typeof (model as unknown as Record<string, unknown>)[definition.method] !== "function") {
      throw new Error(`Operation ${operationId} service ${definition.service} method ${definition.method} not found`);
    }
  } else if (definition.service !== undefined) {
    const service = useDynamicService(definition.service);
    if (!service || typeof (service as unknown as Record<string, unknown>)[definition.method] !== "function") {
      throw new Error(`Operation ${operationId} service ${definition.service} method ${definition.method} not found`);
    }
  } else {
    throw new Error(`Operation ${operationId} must have a service or a model`);
  }
  // An unknown schema would leave the input unchecked: the operation would take anything
  for (const side of ["input", "output"] as const) {
    const name = definition[side];
    if (name && name !== "void" && !hasSchema(name)) {
      throw new Error(
        `Operation ${operationId}: its ${side} schema '${name}' does not exist, build the application or use "void"`
      );
    }
  }
  const operations = (useInstanceStorage().operations ??= {});
  const dryRunDefault = isReadOnlyOperation(operationId, definition as OperationDefinition) ? "execute" : "skip";
  // Add the operation, defaulting input/output to "void" if not provided
  const op: OperationDefinitionInfo = {
    ...definition,
    id: operationId,
    input: definition.input || "void",
    output: definition.output || "void",
    dryRun: definition.dryRun ?? dryRunDefault
  } as OperationDefinitionInfo;
  operations[operationId] = op;
  op.streaming = definition.streaming ?? computeStreaming(op);
}

/**
 * Wrapper concept for an operation
 *
 * Wrapper will launch the operation but they can wrap it with additional logic
 * It allows to set some asyncStorage
 *
 * Logging configuration per Operation
 * Metrics, Tracing
 *
 */

/**
 * Operation parameters interface
 */
interface OperationParameters {
  /**
   * A unique operation id
   *
   * If a . is present it will be considered as a unique operation
   * If no . is present the operation will be prefixed with the Service name or the Model name
   */
  id?: string;
  /**
   * Short summary of the operation
   */
  summary?: string;
  /**
   * Full description of the operation
   */
  description?: string;
  /**
   * Categorization tags for the operation
   */
  tags?: string[];
  /**
   * Hide the operation from transport exposure
   */
  hidden?: boolean;
  /**
   * Mark the operation as deprecated
   */
  deprecated?: boolean;
  /**
   * Permission query to check before executing the operation
   */
  permission?: string;
  /**
   * Not supported: `webdac build` and the registration of the operation fail when it is present. Use `permission`
   */
  permissionQuery?: string;
  /**
   * Require the second factor to be verified within this duration (Duration syntax: `600`, `"10m"`)
   *
   * Implies a logged session with a verified second factor
   */
  maxMfaAge?: number | string;
  /**
   * REST transport hints
   */
  rest?: OperationDefinition["rest"];
  /**
   * GraphQL transport hints
   */
  graphql?: OperationDefinition["graphql"];
  /**
   * gRPC transport hints
   */
  grpc?: OperationDefinition["grpc"];
  /**
   * MCP transport hints
   */
  mcp?: OperationDefinition["mcp"];
  /**
   * Run the operation in a transaction of the registered participants, `false` to opt out
   */
  transaction?: boolean;
  /**
   * Feature flag gating the operation. When the flag is off for the caller
   * the operation answers NotFound and is left out of listings.
   * `true` uses the operation id as flag name.
   */
  featureFlag?: string | true;
  /**
   * How the operation behaves when the call runs in dry mode
   * - "execute": it has no side effects, so it runs normally (default for read-only operations)
   * - "delegate": the method is called and handles dry mode itself through `useDryRun()` ("dryable")
   * - "skip": the method is NOT called; the call is validated, logged and reported (default for everything else)
   */
  dryRun?: OperationDefinition["dryRun"];
}

function Operation<T = {}>(
  options?: T & OperationParameters
): (target: (this: OperationTarget, ...args: any) => any, context: ClassMethodDecoratorContext) => void;
function Operation(target: (this: OperationTarget, ...args: any) => any, context: ClassMethodDecoratorContext): void;
/**
 * Decorator that registers a class method as an operation with optional configuration
 * @param args - additional arguments
 * @returns the result
 */
function Operation(...args: any[]) {
  const annotate = (target: AnyMethod, context: ClassMethodDecoratorContext, options: any = {}) => {
    recordAction(context, options);
    // A subclass sees its parent's metadata through the prototype: copy it before adding, never push into the parent's
    if (!Object.hasOwn(context.metadata!, "webda.operations")) {
      context.metadata!["webda.operations"] = [...((context.metadata!["webda.operations"] as any[]) ?? [])];
    }
    (context.metadata!["webda.operations"] as any[]).push({
      id: context.name,
      ...options,
      _methodName: context.name,
      static: context.static,
      generator: isGeneratorFunction(target)
    });
    /**
     * Perform operation wrapper
     * @param {...any} args - the args
     * @returns the result
     */
    const wrapper = function operationWrapper(this: any, ...args: any[]) {
      return target.call(this, ...args);
    };
    (wrapper as any).__original = target;
    return wrapper;
  };
  if (args.length === 2 && args[1] instanceof Object && args[1].kind === "method") {
    return annotate(args[0], args[1]);
  }
  return (target: any, context: ClassMethodDecoratorContext) => {
    return annotate(target, context, args[0]);
  };
}

export { Operation };

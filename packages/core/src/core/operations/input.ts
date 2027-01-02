import { QueryValidator } from "@webda/ql";
import type { OperationDefinition } from "../icore.js";
import { OperationContext } from "../../contexts/operationcontext.js";
import { WebContext } from "../../contexts/webcontext.js";
import {
  DEFAULT_SANITIZE_OPTIONS,
  getSanitizeModes,
  sanitizeInput,
  type SanitizeModes
} from "../../contexts/sanitize.js";
import { getMarkdownBudget, MarkdownPace } from "../../contexts/markdownbudget.js";
import * as WebdaError from "../../errors/errors.js";
import { excerpt } from "../../errors/excerpt.js";
import {
  MAX_VALIDATION_ERRORS,
  validateSchema,
  validateSchemaDefinition,
  ValidationError
} from "../../schemas/hooks.js";
import { useApplication, useParameters } from "../../application/hooks.js";
import { bindRestInput, resolveInputSchema, type RestBinding } from "../../rest/binding.js";
import { useLog } from "@webda/workout";
import { AsyncQueue } from "../asyncqueue.js";
import { ARGUMENTS_KEYWORD, CONTEXT_KEYWORD, hasStreamedInput, STREAM_SCHEMA_KEYWORD, useOperations } from "./store.js";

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
export function refuseInvalidQueries(schema: any, input: any): void {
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
export function refuseUnknownInput(operation: OperationDefinition, schema: any, body: any): void {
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
export async function* readStreamedInput(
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
export function coerceParametersToSchema(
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
export function getOperationSanitizeModes(context: OperationContext, operationId: string): SanitizeModes {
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
export function getInputBinding(operation?: OperationDefinition): RestBinding | undefined {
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
export function ownsRequestBody(context: OperationContext, operation?: OperationDefinition): boolean {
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
export async function getOperationInput(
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
export function getArgumentPositions(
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
export function describesParameters(operation: OperationDefinition): boolean {
  return getArgumentPositions(operation) !== undefined;
}

/**
 * The `Output` views of the models as an answer is checked against them: without their required attributes
 */
/** Output schemas that could not be compiled */
const unusableOutputSchemas = new WeakSet<object>();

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
export function checkOperationOutput(operationId: string, operation: OperationDefinition, output: unknown): void {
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

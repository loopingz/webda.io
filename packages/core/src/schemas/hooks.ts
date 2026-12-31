import type { Ajv, ErrorObject, ValidateFunction } from "ajv";
import { useApplication, useModelId } from "../application/hooks.js";
import type { Model } from "@webda/models";
import { JSONUtils } from "@webda/utils";
import { JSONSchema7 } from "json-schema";
import { useLog } from "@webda/workout";
import { useContext } from "../contexts/execution.js";
import { getMarkdownBudget } from "../contexts/markdownbudget.js";
import { isLinearPattern, repeatsGroup } from "./patterncost.js";
import { type CompiledSchema, validateWithin } from "./validationbudget.js";
import { countsWork, createAjv, prepareSchema } from "./validator.js";

/**
 * No schema result type definition
 */
type NoSchemaResult = null;

/**
 * Schema valid result type definition
 */
type SchemaValidResult = true;

let ajvInstance: (Ajv & { rawSchema: Record<string, JSONSchema7> }) | null = null;

/**
 * Get or lazily create the singleton Ajv validator instance
 * @returns the result
 */
function getAjv(): Ajv & { rawSchema: Record<string, JSONSchema7> } {
  if (!ajvInstance) {
    const instance = createAjv() as Ajv & { rawSchema: Record<string, JSONSchema7> };
    instance.rawSchema ??= {};
    ajvInstance = instance;
  }
  ajvInstance.rawSchema ??= {};
  return ajvInstance;
}

/**
 * The instance that stops at the first error, for the large inputs: created by the first of them
 */
let firstErrorAjv: Ajv | undefined;

/**
 * Get a schema compiled to stop at the first error
 * @param name - the name of the schema
 * @returns the compiled schema
 */
function compileFirstError(name: string): ValidateFunction {
  firstErrorAjv ??= createAjv(undefined, false);
  // It can refer to the others. They were checked when they were registered
  for (const [key, schema] of Object.entries(getAjv().rawSchema)) {
    if (!firstErrorAjv.schemas[key]) firstErrorAjv.addSchema(schema, key, false, false);
  }
  return firstErrorAjv.getSchema(name) as ValidateFunction;
}

/**
 * Number of validation errors listed in an error: an input can hold millions of them
 */
export const MAX_VALIDATION_ERRORS = 100;

/**
 * The schemas already used, by name: finding them in Ajv takes longer than counting the work of a small input
 */
const compiledSchemas = new Map<string, CompiledSchema>();

/**
 * Copy from https://github.com/ajv-validator/ajv/blob/master/lib/runtime/validation_error.ts
 * It is not exported by ajv
 */
export class ValidationError extends Error {
  /**
   * Errors
   */
  readonly errors: Partial<ErrorObject>[];
  /**
   * Ajv
   */
  readonly ajv: true;
  /**
   * Validation
   */
  readonly validation: true;

  /** Create a new ValidationError
   * @param errors - the validation error objects
   */
  constructor(errors: Partial<ErrorObject>[]) {
    const omitted = errors.length - MAX_VALIDATION_ERRORS;
    const summary = errors
      .slice(0, MAX_VALIDATION_ERRORS)
      .map(e => e.message)
      .join("; ");
    super(`validation failed: ${summary}${omitted > 0 ? `; and ${omitted} more` : ""}`);
    this.errors = errors;
    this.ajv = this.validation = true;
  }
}

/**
 * Validate the model schema
 * @param webdaObject The WebDA object to validate
 * @param object The object to validate
 * @param ignoreRequired Whether to ignore required fields
 * @returns Whether the object is valid
 */
export function validateModelSchema(
  webdaObject: Model | string,
  object: any,
  ignoreRequired?: boolean
): NoSchemaResult | SchemaValidResult {
  const name = (typeof webdaObject === "string" ? webdaObject : useModelId(webdaObject))!;
  const cacheName = `$WEBDA_${name}`;
  const ajv = getAjv();
  if (!ajv.rawSchema[cacheName]) {
    const schema = useApplication()?.getSchema(name);
    if (!schema) {
      useLog("WARN", `No schema found for ${name}`);
      return null;
    }
    // , false, false to avoid revalidating schema?
    ajv.addSchema(schema, cacheName);
    ajv.rawSchema[cacheName] = schema;
  }
  return validateSchema(cacheName, object, ignoreRequired);
}

/**
 * Register a schema
 * @param name - the name to use
 * @param schema - the schema object
 * @param replace - replace a previously registered schema and invalidate its cached validators
 */
export function registerSchema(name: string, schema: object, replace: boolean = false): void {
  const ajv = getAjv();
  // The others can refer to it
  compiledSchemas.clear();
  firstErrorAjv = undefined;
  if (replace) {
    ajv.removeSchema(name);
    ajv.removeSchema(name + "?");
    delete ajv.rawSchema[name + "?"];
  }
  ajv.addSchema(schema, name);
  ajv.rawSchema[name] = schema;
}

/**
 * Validate the object with schema
 *
 * The work and the time it takes are limited, with the other validations of the same request.
 * @param schema path to use
 * @param object to validate
 * @param ignoreRequired - whether to ignore required fields
 * @returns the result
 * @throws ValidationError when the object does not match the schema
 * @throws ValidationTooComplex when it takes too much work
 * @throws ValidationTimeout when it takes too much time
 */
export function validateSchema(
  schema: string,
  object: any,
  ignoreRequired?: boolean
): NoSchemaResult | SchemaValidResult {
  const ajv = getAjv();
  if (!schema.endsWith("?") && ignoreRequired) {
    if (!ajv.rawSchema[schema + "?"] && ajv.rawSchema[schema]) {
      const newSchema = JSONUtils.duplicate(ajv.rawSchema[schema]);
      newSchema.required = [];
      ajv.addSchema(newSchema, schema + "?");
      ajv.rawSchema[schema + "?"] = newSchema;
    }
    schema += "?";
  }
  const known = compiledSchemas.get(schema);
  if (known) return validateCompiled(known, object);
  if (!ajv.rawSchema[schema]) {
    // Lazily register from the application schema registry
    const baseSchema = schema.endsWith("?") ? schema.slice(0, -1) : schema;
    try {
      const appSchema = useApplication()?.getSchema(baseSchema);
      if (appSchema) {
        ajv.addSchema(appSchema, baseSchema);
        ajv.rawSchema[baseSchema] = appSchema;
        // If ignoreRequired variant was requested, also create it
        if (schema.endsWith("?")) {
          const noReqSchema = JSONUtils.duplicate(appSchema);
          noReqSchema.required = [];
          ajv.addSchema(noReqSchema, schema);
          ajv.rawSchema[schema] = noReqSchema;
        }
      }
    } catch {
      // Application may not be available
    }
  }
  if (!ajv.rawSchema[schema]) {
    throw new Error(`Schema not found: ${schema}`);
  }
  const compiled = prepareSchema(ajv, ajv.getSchema(schema) as ValidateFunction, () => compileFirstError(schema));
  compiledSchemas.set(schema, compiled);
  return validateCompiled(compiled, object);
}

/**
 * Validate a value within the budget of the request
 * @param compiled - the compiled schema
 * @param object - the value
 * @returns true
 * @throws ValidationError when the object does not match the schema
 */
function validateCompiled(compiled: CompiledSchema, object: unknown): SchemaValidResult {
  const errors = validateWithin(compiled, object, () => getMarkdownBudget(useContext()).validation);
  if (errors) {
    throw new ValidationError(errors);
  }
  return true;
}

/**
 * Validate typed runtime configuration against a module's parameter schema.
 * @param schema - parameter schema
 * @param object - resolved parameters including defaults
 */
export function validateSchemaDefinition(schema: JSONSchema7, object: any): void {
  const ajv = getAjv();
  if (!ajv.validate(schema, object)) {
    throw new ValidationError(ajv.errors!);
  }
}

/**
 * Whether the work of the validations can be counted, with the installed version of Ajv
 * @returns false when the clock is their only limit
 */
export function isValidationCounted(): boolean {
  return countsWork(getAjv());
}

/**
 * List the patterns of a schema that repeat a group: a short text can take them seconds
 * @param schema - the schema
 * @returns the patterns
 */
export function findSlowPatterns(schema: object): string[] {
  const patterns = new Set<string>();
  const pending: unknown[] = [schema];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value !== "object" || value === null) continue;
    pending.push(...Object.values(value));
    const { pattern, patternProperties } = value as JSONSchema7;
    if (typeof pattern === "string") patterns.add(pattern);
    if (typeof patternProperties === "object") Object.keys(patternProperties).forEach(name => patterns.add(name));
  }
  return [...patterns].filter(pattern => !isLinearPattern(pattern) && repeatsGroup(pattern));
}

/**
 * Check whether a JSON schema is registered for the given model or schema key
 * @param webdaObject - the Webda object to validate
 * @returns true if the condition is met
 */
export function hasSchema(webdaObject: Model | string): boolean {
  let key: string;
  if (typeof webdaObject === "string") {
    key = webdaObject;
  } else {
    key = `$WEBDA_${useModelId(webdaObject)}`;
  }
  if (!key) {
    return false;
  }
  if (getAjv().rawSchema[key] !== undefined) {
    return true;
  }
  // Schemas baked into a package's `webda.module.json` (e.g. core's
  // `Webda/Binary.setMetadata.input`) are loaded into the application
  // registry but are only copied into ajv on first validation. `hasSchema`
  // is used at operation-registration time to choose between a typed input
  // schema and the generic `uuidRequest` fallback, so it must consult the
  // application registry too — otherwise behaviour-action arguments lose
  // their type info and `resolveArguments` drops every parameter past `uuid`.
  try {
    return useApplication()?.getSchema(key) !== undefined;
  } catch {
    return false;
  }
}

import type { OperationDefinition } from "../icore.js";
import { OperationContext } from "../../contexts/operationcontext.js";
import { useDryRunState } from "../../contexts/dryrun.js";
import { useModel, useParameters } from "../../application/hooks.js";
import { applyMask, getMaskedFields, MASKED_VALUE } from "../../models/decorator.js";
import { getArgumentPositions } from "./input.js";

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
export function useDryRunParameters(): any {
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
export function isDryRunRequested(context: OperationContext, dryRunConfig: any): boolean {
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

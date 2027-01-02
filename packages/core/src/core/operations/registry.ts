import { isGeneratorFunction } from "node:util/types";
import { AnyMethod } from "@webda/decorators";
import { useLog } from "@webda/workout";
import { recordAction } from "../../models/actionaccess.js";
import type { OperationDefinition, OperationDefinitionInfo } from "../icore.js";
import * as WebdaError from "../../errors/errors.js";
import { hasSchema } from "../../schemas/hooks.js";
import { useInstanceStorage } from "../instancestorage.js";
import { useModel } from "../../application/hooks.js";
import { useDynamicService } from "../hooks.js";
import { getOperationFeatureFlags } from "../../services/featureflags.js";
import { computeStreaming, type OperationTarget, useOperations } from "./store.js";
import { isReadOnlyOperation } from "./dryrun.js";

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

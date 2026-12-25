import { getMetadata } from "@webda/decorators";
import { isDeepStrictEqual } from "node:util";
import { FatalInitError } from "../errors/errors.js";
import type { ModelAction } from "./types.js";

/** Key of the options of the actions in the decorator metadata of a class */
const ACTIONS_KEY = "webda.actions";

/** An action as its decorator declares it */
type DeclaredAction = { method: string; static: boolean; options: Record<string, unknown> };

/**
 * Whether a value is a transport option
 * @param value - the value
 * @returns true for `false`, or the hints of the transport
 */
function isTransportOption(value: unknown): boolean {
  return value === false || (typeof value === "object" && value !== null);
}

/** Options that decide who may call an action and which transports serve it, with the values they take */
const ACCESS_OPTIONS = {
  hidden: (value: unknown) => typeof value === "boolean",
  permission: (value: unknown) => typeof value === "string" && value.trim() !== "",
  maxMfaAge: (value: unknown) => ["string", "number"].includes(typeof value),
  featureFlag: (value: unknown) => value === true || (typeof value === "string" && value !== ""),
  rest: isTransportOption,
  graphql: isTransportOption,
  grpc: isTransportOption,
  mcp: isTransportOption
} as const;

/** Access options of an action */
export type ActionAccess = Pick<ModelAction, keyof typeof ACCESS_OPTIONS>;

/**
 * Record the options of an `@Action` or `@Operation` on its class, for {@link resolveActionAccess}
 * @param context - the decorator context
 * @param options - the options of the decorator
 */
export function recordAction(context: ClassMethodDecoratorContext, options: object = {}): void {
  // A decorator applied by hand can have no metadata
  if (!context.metadata) return;
  // A subclass sees the list of its parent through the prototype: copy it, and add after it to override it
  const inherited = (context.metadata[ACTIONS_KEY] as DeclaredAction[]) ?? [];
  context.metadata[ACTIONS_KEY] = [...inherited, { method: context.name, static: context.static, options }];
}

/**
 * The access options the decorator of a method gives
 *
 * `rest` is only there when it is not an object: the route itself comes from the module.
 * @param clazz - the class of the model or the behavior
 * @param method - the method name
 * @param isStatic - whether it is a static method
 * @returns the options, empty without decorator
 */
export function declaredActionAccess(clazz: any, method: string, isStatic: boolean): Record<string, unknown> {
  const declared = ((getMetadata(clazz)?.[ACTIONS_KEY] as DeclaredAction[]) ?? [])
    .filter(action => action.method === method && action.static === isStatic)
    .pop();
  return Object.fromEntries(
    Object.keys(ACCESS_OPTIONS)
      .map(option => [option, declared?.options[option]] as const)
      .filter(([option, value]) => value !== undefined && !(option === "rest" && typeof value === "object" && value))
  );
}

/**
 * The access options of a decorator that the module does not have: it was built before it recorded them, or before
 * they changed
 * @param declared - the options of the decorator
 * @param action - the action metadata of the module
 * @returns the names of the options
 */
export function unrecordedAccess(declared: Record<string, unknown>, action: ModelAction): string[] {
  return Object.keys(declared).filter(
    option => !isDeepStrictEqual(declared[option], action[option as keyof ActionAccess])
  );
}

/**
 * The access options of an action: the ones of its decorator when the module does not have them
 *
 * The decorator is the source: without this check, a module built before the options were recorded leaves the action
 * more open than its code says.
 * @param label - the action, for the messages
 * @param declared - the options of the decorator
 * @param action - the action metadata of the module
 * @param warn - receives the message about a module to build again
 * @returns the options the action has
 * @throws FatalInitError when an option of the decorator cannot be applied
 */
export function resolveActionAccess(
  label: string,
  declared: Record<string, unknown>,
  action: ModelAction,
  warn: (message: string) => void
): ActionAccess {
  const unrecorded = unrecordedAccess(declared, action);
  const invalid = unrecorded.filter(option => !ACCESS_OPTIONS[option as keyof ActionAccess](declared[option]));
  if (invalid.length) {
    throw new FatalInitError(
      `Action ${label}: ${invalid.join(", ")} of its decorator is not valid. Fix it, then rebuild the module`
    );
  }
  if (unrecorded.length) {
    warn(
      `Action ${label}: its module does not have ${unrecorded.join(", ")} as in the decorator, which applies. ` +
        "Rebuild the module"
    );
  }
  const access = { ...action, ...declared } as ModelAction;
  return Object.fromEntries(
    Object.keys(ACCESS_OPTIONS)
      .filter(option => access[option as keyof ActionAccess] !== undefined)
      .map(option => [option, access[option as keyof ActionAccess]])
  );
}

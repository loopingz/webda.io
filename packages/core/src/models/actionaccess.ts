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
 * Record the options of an `@Action` or `@Operation` on its class, for {@link ActionAccessResolver}
 * @param context - the decorator context
 * @param options - the options of the decorator
 */
export function recordAction(context: ClassMethodDecoratorContext, options: object = {}): void {
  // Without metadata there is nowhere to record: the action is closed unless its module has the options
  if (!context.metadata) return;
  // A subclass sees the list of its parent through the prototype: copy it, and add after it to override it
  const inherited = (context.metadata[ACTIONS_KEY] as DeclaredAction[]) ?? [];
  context.metadata[ACTIONS_KEY] = [...inherited, { method: context.name, static: context.static, options }];
}

/**
 * The access options the decorator of a method gives
 *
 * `rest` is only there when it is not an object: the route itself comes from the module.
 * @param clazz - the class of the model or the behavior, undefined when it is not known
 * @param method - the method name
 * @param isStatic - whether it is a static method
 * @returns the options, undefined when the class has no record of the method: it has no decorator, or one of another
 * copy of the core
 */
export function declaredActionAccess(
  clazz: any,
  method: string,
  isStatic: boolean
): Record<string, unknown> | undefined {
  const actions: DeclaredAction[] =
    (clazz ? (getMetadata(clazz)?.[ACTIONS_KEY] as DeclaredAction[] | undefined) : undefined) ?? [];
  const declared = actions.filter(action => action.method === method && action.static === isStatic).pop();
  if (!declared) return undefined;
  return Object.fromEntries(
    [...Object.keys(ACCESS_OPTIONS), "permissionQuery"]
      .map(option => [option, declared.options[option]] as const)
      .filter(([option, value]) => value !== undefined && !(option === "rest" && typeof value === "object" && value))
  );
}

/**
 * The access options of the actions of a class, from its module and its decorators
 *
 * The decorator is the source. Without this check, an action of a module built before the options were recorded would be
 * more open than its code says.
 */
export class ActionAccessResolver {
  /** Actions whose options are not known */
  private readonly closed: string[] = [];
  /** Actions with options of the decorator that the module does not have */
  private readonly applied: string[] = [];
  /** Actions named as an operation of the domain whose options are not known */
  private readonly unchecked: string[] = [];

  /**
   * Resolve the actions of one class
   * @param name - the model, with the attribute for a behavior, for the messages
   * @param clazz - the class with the decorators, undefined when it is not known
   * @param recorded - whether the module states that it has the options (`ActionsAccess`)
   */
  constructor(
    private readonly name: string,
    private readonly clazz: any,
    private readonly recorded: boolean
  ) {}

  /**
   * The access options of an action: the ones of its decorator when the module does not have them, and closed when
   * nothing tells them
   * @param action - the action name
   * @param metadata - the action metadata of the module
   * @returns the options the action has
   * @throws FatalInitError when an option of the decorator cannot be applied
   */
  resolve(action: string, metadata: ModelAction): ActionAccess {
    const declared = this.declared(action, metadata);
    if (!declared && !this.recorded) {
      this.closed.push(action);
      return { ...pickAccess(metadata), hidden: true, permission: "FALSE" };
    }
    const unrecorded = Object.keys(declared ?? {}).filter(
      option => !isDeepStrictEqual(declared![option], metadata[option as keyof ActionAccess])
    );
    const invalid = unrecorded.filter(option => !ACCESS_OPTIONS[option as keyof ActionAccess](declared![option]));
    if (invalid.length) {
      throw new FatalInitError(
        `Action ${this.name}.${action}: ${invalid.join(", ")} of its decorator is not valid. Fix it, then rebuild ` +
          "the module"
      );
    }
    if (unrecorded.length) this.applied.push(`${action} (${unrecorded.join(", ")})`);
    return pickAccess({ ...metadata, ...declared });
  }

  /**
   * Check an action named as an operation of the domain: GraphQL and the synchronisation run it without its options
   * @param action - the action name
   * @param metadata - the action metadata of the module
   * @throws FatalInitError when its decorator has an access option
   */
  checkDomainOperation(action: string, metadata: ModelAction): void {
    const declared = this.declared(action, metadata);
    const options = Object.keys(declared ?? {});
    if (options.length) {
      throw new FatalInitError(
        `Action ${this.name}.${action}: ${options.join(", ")} cannot apply to an operation of the domain, use ` +
          "@Restrict or the canAct of the model"
      );
    }
    // `patch` is registered as an action too, see `resolve`
    if (!declared && !this.recorded && action !== "patch") this.unchecked.push(action);
  }

  /**
   * What the module of the class misses, in one message
   * @returns the message, undefined when the module has everything
   */
  report(): string | undefined {
    const parts = [
      this.closed.length && `only the system can call ${this.closed.join(", ")}`,
      this.applied.length && `the options of the decorator apply to ${this.applied.join(", ")}`,
      this.unchecked.length && `the options of ${this.unchecked.join(", ")}, if any, do not apply`
    ].filter(Boolean);
    if (!parts.length) return undefined;
    return `${this.name}: its module does not have the access options of its actions: ${parts.join("; ")}. Rebuild the module`;
  }

  /**
   * The options of the decorator of an action
   * @param action - the action name
   * @param metadata - the action metadata of the module
   * @returns the options, undefined when the class has no record of the action
   * @throws FatalInitError for `permissionQuery`, which nothing checks
   */
  private declared(action: string, metadata: ModelAction): Record<string, unknown> | undefined {
    const declared = declaredActionAccess(this.clazz, metadata.handler ?? action, metadata.global === true);
    if (declared && "permissionQuery" in declared) {
      throw new FatalInitError(`Action ${this.name}.${action}: permissionQuery is not supported, use permission`);
    }
    return declared;
  }
}

/**
 * The access options of an action metadata
 * @param action - the metadata
 * @returns the options it has
 */
function pickAccess(action: ModelAction): ActionAccess {
  return Object.fromEntries(
    Object.keys(ACCESS_OPTIONS)
      .filter(option => action[option as keyof ActionAccess] !== undefined)
      .map(option => [option, action[option as keyof ActionAccess]])
  );
}

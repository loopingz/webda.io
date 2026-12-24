import { createClassDecorator } from "@webda/decorators";
import { useLog } from "@webda/workout";
import { useApplication } from "../application/hooks.js";

/**
 * Operations the domain generates for every model, as `@Restrict` names them
 *
 * `update` is the full update (`PUT`) and `patch` the partial one (`PATCH`): each name covers only its own operation.
 */
export const MODEL_OPERATIONS = ["create", "get", "update", "patch", "delete", "query"] as const;

/**
 * Name of an operation generated for every model
 */
export type ModelOperationName = (typeof MODEL_OPERATIONS)[number];

/**
 * Name `@Restrict` takes: a generated operation, or an action the types do not know
 */
type RestrictableName = ModelOperationName | (string & {});

/**
 * What is restricted on a model: everything (`true`), or the operations of the set
 */
export type ModelRestrictions = true | ReadonlySet<string>;

/**
 * Decorator metadata key holding the restrictions a class declares
 */
const RESTRICT_KEY = "webda.restrict";

/**
 * Decorator metadata key holding how a class declares them, one entry per decorator. The names of a replacement are
 * also in {@link RESTRICT_KEY}: a reader that ignores this key adds them to the inherited ones.
 */
const RESTRICT_KIND_KEY = "webda.restrict.kind";

/**
 * Record a decorator of the family of `@Restrict`
 *
 * Kept at runtime too: a module file built before the decorator was added must not expose the model
 * @param metadata - the decorator metadata of the class
 * @param kind - the decorator
 * @param operations - its arguments, none restricts everything
 */
function recordRestriction(metadata: DecoratorMetadataObject, kind: "add" | "replace", operations: string[]): void {
  // Own keys only: the metadata of a subclass inherits from the one of its parent
  const own = (key: string): any => (Object.hasOwn(metadata, key) ? metadata[key] : []);
  const previous = own(RESTRICT_KEY);
  metadata[RESTRICT_KEY] = operations.length && previous !== true ? [...previous, ...operations] : true;
  metadata[RESTRICT_KIND_KEY] = [...own(RESTRICT_KIND_KEY), kind];
}

/**
 * Keep a model, or some of its operations, out of the domain: no transport (REST, GraphQL, gRPC, MCP...) serves them.
 *
 * - `@Restrict()` restricts everything: the generated operations and the actions, those of the behaviors included;
 * - `@Restrict("create", "delete")` restricts the listed operations only: the generated ones ({@link MODEL_OPERATIONS}),
 *   the actions by name, and the actions of a behavior attribute as `<attribute>.<action>`.
 *
 * An unknown name fails the build and the start of the application. The restrictions are inherited: `@Restrict` on a
 * subclass adds to them. `@Restrict.replace("delete")` states all the restrictions of the class instead, whatever it
 * inherits: it can open what a parent closes, for the class and its own subclasses.
 *
 * They hold for its objects reached through an exposed parent: a restricted operation answers as if the object did not
 * exist. The server code is not affected: repositories, queries and references keep working.
 *
 * The compiler reads the decorator into `webda.module.json`, so its arguments must be string literals.
 *
 * ```ts
 * @Restrict("create", "delete")
 * export class City extends UuidModel {}
 * ```
 */
export const Restrict = Object.assign(
  createClassDecorator((_value, context, ...operations: RestrictableName[]) =>
    recordRestriction(context.metadata, "add", operations)
  ),
  {
    /**
     * Restrict exactly the listed operations, discarding what the class inherits
     *
     * At least one name is needed: without any, the build and the start of the application fail. So does a class that
     * also has `@Restrict`.
     */
    replace: createClassDecorator((_value, context, ...operations: RestrictableName[]) =>
      recordRestriction(context.metadata, "replace", operations)
    ) as (
      ...operations: [RestrictableName, ...RestrictableName[]]
    ) => (value: abstract new (...args: any[]) => any, context: ClassDecoratorContext) => void
  }
);

/**
 * The restrictions a class declares itself, by its decorator and in its module metadata
 * @param clazz - a class
 * @returns the declarations, empty when there is none
 */
function declaredRestrictions(clazz: any): (true | string[])[] {
  const decorated = Object.hasOwn(clazz, Symbol.metadata) ? clazz[Symbol.metadata] : undefined;
  return [
    decorated && Object.hasOwn(decorated, RESTRICT_KEY) ? decorated[RESTRICT_KEY] : undefined,
    Object.hasOwn(clazz, "Metadata") ? clazz.Metadata?.Restrict : undefined
  ]
    .filter(declared => declared !== undefined)
    .map(declared => (Array.isArray(declared) ? declared : true));
}

/**
 * How a class declares its restrictions
 * @param clazz - a class
 * @returns one entry per decorator
 */
function restrictionKinds(clazz: any): ("add" | "replace")[] {
  const decorated = Object.hasOwn(clazz, Symbol.metadata) ? clazz[Symbol.metadata] : undefined;
  return decorated && Object.hasOwn(decorated, RESTRICT_KIND_KEY) ? decorated[RESTRICT_KIND_KEY] : [];
}

/**
 * Whether the module metadata of a class contradicts its `@Restrict.replace`: a module file built before it
 * @param clazz - a class
 * @returns true when the module gives restrictions and does not say that they replace the inherited ones
 */
function isReplacementUnbuilt(clazz: any): boolean {
  const metadata = Object.hasOwn(clazz, "Metadata") ? clazz.Metadata : undefined;
  return metadata?.Restrict !== undefined && !(Array.isArray(metadata.Restrict) && metadata.RestrictReplace === true);
}

/**
 * Whether a class discards the restrictions it inherits
 *
 * It needs the decorator itself, alone and with names, and a module that agrees. In doubt the inherited restrictions
 * stay: dropping them would expose operations.
 * @param clazz - a class
 * @returns true when they are discarded
 */
function replacesRestrictions(clazz: any): boolean {
  const kinds = restrictionKinds(clazz);
  return (
    kinds.length === 1 &&
    kinds[0] === "replace" &&
    clazz[Symbol.metadata][RESTRICT_KEY] !== true &&
    !isReplacementUnbuilt(clazz)
  );
}

/**
 * A class and its ancestors
 * @param clazz - a class
 * @returns the classes, nearest first
 */
function classChain(clazz: any): any[] {
  const chain: any[] = [];
  for (let current = clazz; typeof current === "function" && current !== Function.prototype;) {
    chain.push(current);
    current = Object.getPrototypeOf(current);
  }
  return chain;
}

/**
 * The restrictions of a model: its own `@Restrict` and those of its ancestors, up to the nearest class that replaces
 * them with `@Restrict.replace`
 * @param model - the model class
 * @returns true when everything is restricted, the restricted names otherwise
 */
export function getModelRestrictions(model: any): ModelRestrictions {
  const names = new Set<string>();
  for (const clazz of classChain(model)) {
    for (const declared of declaredRestrictions(clazz)) {
      if (declared === true) return true;
      declared.forEach(name => names.add(name));
    }
    if (replacesRestrictions(clazz)) break;
  }
  return names;
}

/**
 * Names `@Restrict` accepts on a model: the generated operations, its actions and those of its behaviors
 * @param model - the model class
 * @returns the names
 */
export function getRestrictableOperations(model: any): string[] {
  const metadata = Object.hasOwn(model, "Metadata") ? model.Metadata : undefined;
  return [
    ...new Set([
      ...MODEL_OPERATIONS,
      ...Object.keys(metadata?.Actions ?? {}),
      ...(metadata?.Relations?.behaviors ?? []).flatMap((relation: { attribute: string; behavior: string }) =>
        Object.keys(useApplication<any>()?.getBehaviorMetadata?.(relation.behavior)?.Actions ?? {}).map(
          action => `${relation.attribute}.${action}`
        )
      )
    ])
  ];
}

/**
 * Whether `@Restrict` keeps an operation of a model out of the domain
 * @param model - the model class
 * @param operation - the operation name; without it, whether nothing is left exposed on the model
 * @returns true when restricted
 */
export function isModelRestricted(model: any, operation?: string): boolean {
  const restrictions = getModelRestrictions(model);
  if (restrictions === true) return true;
  if (operation !== undefined) return restrictions.has(operation);
  return restrictions.size > 0 && getRestrictableOperations(model).every(name => restrictions.has(name));
}

/**
 * Whether the class of an object keeps out of the domain an operation that the class it is reached through serves:
 * the object is then a missing one for that operation
 * @param object - the object
 * @param operation - the operation name
 * @param model - the class the object is reached through
 * @returns true when the class of the object is another one and restricts the operation
 */
export function isInstanceRestricted(object: any, operation: string, model: any): boolean {
  const own = object?.constructor;
  return (
    typeof own === "function" &&
    model !== undefined &&
    own !== model &&
    isModelRestricted(own, operation) &&
    !isModelRestricted(model, operation)
  );
}

/**
 * Name of a class for the messages
 * @param clazz - a class
 * @returns its identifier, or its name when it is not registered: it would inherit the identifier of its parent
 */
function classLabel(clazz: any): string {
  return (Object.hasOwn(clazz, "Metadata") && clazz.Metadata?.Identifier) || clazz.name;
}

/**
 * Refuse a `@Restrict` naming an operation that does not exist: ignored, a typo would leave the operation exposed.
 * Refuse a `@Restrict.replace` without name, or on a class that has another decorator of the family
 * @param models - the model classes
 * @throws Error listing the problems
 */
export function checkModelRestrictions(models: Iterable<any>): void {
  const errors = new Set<string>();
  for (const model of models) {
    if (!model) continue;
    for (const clazz of classChain(model)) {
      const kinds = restrictionKinds(clazz);
      if (kinds.includes("replace")) {
        const label = classLabel(clazz);
        if (kinds.length > 1) {
          errors.add(`@Restrict.replace of ${label}: it must be the only @Restrict of the class`);
        } else if (clazz[Symbol.metadata][RESTRICT_KEY] === true) {
          errors.add(`@Restrict.replace of ${label}: name what stays restricted`);
        }
      }
      const names = declaredRestrictions(clazz).flatMap(declared => (declared === true ? [] : declared));
      if (!names.length) continue;
      // A static action is an operation of the class that declares it only, but the build copies the names a class
      // inherits into its metadata: they are known from the ancestors
      const known = [...new Set([model, ...classChain(clazz)].flatMap(getRestrictableOperations))];
      for (const name of names.filter(name => !known.includes(name))) {
        errors.add(
          `@Restrict of ${classLabel(clazz)}: unknown operation "${name}", ` + `use one of ${known.join(", ")}`
        );
      }
    }
  }
  if (errors.size) {
    throw new Error([...errors].join("\n"));
  }
}

/**
 * Warn about the models more restricted than their decorators say, as their module and their decorators disagree on a
 * replacement
 * @param models - the model classes
 */
export function warnUnbuiltReplacements(models: Iterable<any>): void {
  for (const clazz of new Set([...models].filter(Boolean).flatMap(classChain))) {
    const label = classLabel(clazz);
    if (restrictionKinds(clazz).includes("replace")) {
      if (isReplacementUnbuilt(clazz)) {
        useLog(
          "WARN",
          `${label} keeps the restrictions it inherits, its module does not have its replacement: run webdac build. ` +
            `The build only reads the literal form @Restrict.replace("<operation>")`
        );
      }
    } else if (
      Object.hasOwn(clazz, "Metadata") &&
      clazz.Metadata?.RestrictReplace &&
      !classChain(clazz).some(ancestor => restrictionKinds(ancestor).includes("replace"))
    ) {
      useLog("WARN", `The module of ${label} has a replacement its class no longer has: run webdac build`);
    }
  }
}

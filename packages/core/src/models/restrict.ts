import { createClassDecorator } from "@webda/decorators";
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
 * What is restricted on a model: everything (`true`), or the operations of the set
 */
export type ModelRestrictions = true | ReadonlySet<string>;

/**
 * Decorator metadata key holding the restrictions a class declares
 */
const RESTRICT_KEY = "webda.restrict";

/**
 * Keep a model, or some of its operations, out of the domain: no transport (REST, GraphQL, gRPC, MCP...) serves them.
 *
 * - `@Restrict()` restricts everything: the generated operations and the actions, those of the behaviors included;
 * - `@Restrict("create", "delete")` restricts the listed operations only: the generated ones ({@link MODEL_OPERATIONS}),
 *   the actions by name, and the actions of a behavior attribute as `<attribute>.<action>`.
 *
 * An unknown name fails the build and the start of the application. The restrictions are inherited: a subclass can add
 * some, not remove any. They hold for its objects reached through an exposed parent: a restricted operation answers as
 * if the object did not exist. The server code is not affected: repositories, queries and references keep working.
 *
 * The compiler reads the decorator into `webda.module.json`, so its arguments must be string literals.
 *
 * ```ts
 * @Restrict("create", "delete")
 * export class City extends UuidModel {}
 * ```
 */
export const Restrict = createClassDecorator(
  (_value, context, ...operations: (ModelOperationName | (string & {}))[]) => {
    // Also kept at runtime: a module file built before the decorator was added must not expose the model
    const previous = Object.hasOwn(context.metadata, RESTRICT_KEY) ? context.metadata[RESTRICT_KEY] : [];
    context.metadata[RESTRICT_KEY] =
      operations.length && previous !== true ? [...(previous as string[]), ...operations] : true;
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
 * The restrictions of a model: its own `@Restrict` and those of its ancestors
 * @param model - the model class
 * @returns true when everything is restricted, the restricted names otherwise
 */
export function getModelRestrictions(model: any): ModelRestrictions {
  const names = new Set<string>();
  for (const declared of classChain(model).flatMap(declaredRestrictions)) {
    if (declared === true) return true;
    declared.forEach(name => names.add(name));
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
 * Refuse a `@Restrict` naming an operation that does not exist: ignored, a typo would leave the operation exposed
 * @param models - the model classes
 * @throws Error listing the unknown names
 */
export function checkModelRestrictions(models: Iterable<any>): void {
  const errors = new Set<string>();
  for (const model of models) {
    if (!model) continue;
    for (const clazz of classChain(model)) {
      const names = declaredRestrictions(clazz).flatMap(declared => (declared === true ? [] : declared));
      if (!names.length) continue;
      // A static action belongs to the class that declares it: a subclass does not list it in its own actions
      const known = [...new Set([...getRestrictableOperations(model), ...getRestrictableOperations(clazz)])];
      for (const name of names.filter(name => !known.includes(name))) {
        errors.add(
          `@Restrict of ${clazz.Metadata?.Identifier ?? clazz.name}: unknown operation "${name}", ` +
            `use one of ${known.join(", ")}`
        );
      }
    }
  }
  if (errors.size) {
    throw new Error([...errors].join("\n"));
  }
}

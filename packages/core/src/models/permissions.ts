import { ComparisonExpression, LogicalExpression, projectFields, QueryValidator, type Expression } from "@webda/ql";
import { isComparablePath, isOutputPath, isServerOnlyPath, Model, ScanBudget, serverOnlySchemas } from "@webda/models";
import { useLog } from "@webda/workout";
import { createHash } from "node:crypto";
import { runWithContext } from "../contexts/execution.js";
import { runWithScanBudget } from "../contexts/scanbudget.js";
import { runWithQueryBudget } from "../contexts/querybudget.js";
import type { IOperationContext } from "../contexts/icontext.js";
import { toOperationOutputAsync } from "../contexts/output.js";
import * as WebdaError from "../errors/errors.js";
import { excerpt } from "../errors/excerpt.js";
import { useApplication, useModel, useParameters } from "../application/hooks.js";
import { useDynamicService, useModelMetadata } from "../core/hooks.js";
import { getModelSanitizeModes, getSanitizeMode, sanitizeString } from "../contexts/sanitize.js";
import { isInstanceRestricted, isModelRestricted } from "./restrict.js";
import { checkLiveSession } from "../session/live.js";
import type { CryptoService } from "../services/cryptoservice.service.js";

/**
 * The CryptoService, resolved at call time (a static import would make a cycle through the operations module)
 * @returns the CryptoService
 */
function useCrypto(): CryptoService {
  return useDynamicService<CryptoService>("CryptoService");
}

/**
 * Result of a model's static `getPermissionQuery(context)`
 */
export type PermissionQuery = {
  /**
   * WebdaQL filter ANDed with the client query (filter only: no ORDER BY, LIMIT or OFFSET)
   */
  query: string;
  /**
   * The filter only narrows the results: `canAct(context, "get")` decides for each of them
   */
  partial: boolean;
};

/**
 * A permission check: the static `canAct(context, action, object?)` of a model class, bound to it
 */
type PermissionCheck = (context: IOperationContext, action: string, object?: any) => any;

/**
 * Class of a model declaring a static `canAct`, when a class below it declares an instance `canAct`: the static form
 * would answer alone, and the rule of the subclass would never be asked
 * @param clazz - the model class
 * @returns the class declaring the static form and the one declaring the instance form, undefined otherwise
 */
export function getInstanceRuleBelowStatic(clazz: any): { static: any; instance: any } | undefined {
  if (!hasStaticPermissionCheck(clazz)) {
    return undefined;
  }
  const classes = { static: definingClass(clazz, "canAct", false), instance: definingClass(clazz, "canAct", true) };
  return classes.instance && classes.instance.prototype instanceof classes.static ? classes : undefined;
}

/**
 * Class of a model whose static `canAct` calls `super.canAct`, when the static form this reaches is above an instance
 * `canAct`: the instance form is not asked, while it is when `super.canAct` is the base one
 * @param clazz - the model class
 * @returns the class declaring the static form, the one `super.canAct` reaches and the one declaring the instance form
 * between them, undefined otherwise
 */
export function getInstanceRuleSkippedBySuper(clazz: any): { static: any; super: any; instance: any } | undefined {
  if (!hasStaticPermissionCheck(clazz)) {
    return undefined;
  }
  const lower = definingClass(clazz, "canAct", false);
  const parent = Object.getPrototypeOf(lower);
  if (!hasStaticPermissionCheck(parent) || !/\bsuper\s*\.\s*canAct\b/.test(String(lower.canAct))) {
    return undefined;
  }
  const classes: { static: any; super: any; instance: any } = {
    static: lower,
    super: definingClass(parent, "canAct", false),
    instance: undefined
  };
  classes.instance = definingClass(lower, "canAct", true);
  return classes.instance?.prototype instanceof classes.super ? classes : undefined;
}

/**
 * Classes whose source sets `canAct` on their instances, by class
 */
const propertyRules = new WeakMap<object, boolean>();

/**
 * Class of a model that seems to write its instance `canAct` as a property (`canAct = async () => ...`), which only
 * exists on the objects. Without object, the source of the class is all there is to read: use it for a warning, or to
 * be more careful, not to allow
 * @param clazz - the model class
 * @returns the class of the chain, undefined when none does
 */
export function getPropertyRule(clazz: any): any {
  for (
    let current = clazz;
    typeof current === "function" && current.prototype;
    current = Object.getPrototypeOf(current)
  ) {
    if (!propertyRules.has(current)) {
      const source = Function.prototype.toString.call(current);
      propertyRules.set(current, /(?:\bthis\.|(?<!\bstatic\s+)(?<![\w$.#]))canAct\s*=(?![=>])/.test(source));
    }
    if (propertyRules.get(current)) {
      return current;
    }
  }
  return undefined;
}

/**
 * The `canAct(context, action, object?)` of one model class
 *
 * When the class defines none (a plain object in a unit test, a class built without `@webda/models`), the base
 * {@link Model.canAct} semantics apply: delegate to the instance `canAct(context, action)`, otherwise deny.
 *
 * An instance form declared below the static one ({@link getInstanceRuleBelowStatic}) must allow the action too, and so
 * must one written as a property of the object, as nothing tells which class wrote it.
 * @param clazz - the model class
 * @returns the check, bound to its class
 */
function canActOf(clazz: any): PermissionCheck {
  if (hasStaticPermissionCheck(clazz)) {
    const below = getInstanceRuleBelowStatic(clazz) !== undefined;
    return async (context, action, target) => {
      const allowed = await clazz.canAct(context, action, target);
      // Without object (a static action) there is no instance to ask
      const asked =
        target !== undefined &&
        target !== null &&
        (below || (Object.prototype.hasOwnProperty.call(target, "canAct") && typeof target.canAct === "function"));
      return allowed === true && asked ? Model.canAct(context, action, target) : allowed;
    };
  }
  if (typeof clazz?.canAct === "function") {
    return (context, action, target) => clazz.canAct(context, action, target);
  }
  return (context, action, target) => Model.canAct(context, action, target);
}

/**
 * The permission check of an object reached through a model class: the one framework entry point
 *
 * Stores are polymorphic: an object reached through a model class (the route or query class) may belong to a
 * subclass with its own policy. The action is then allowed only when BOTH the reached class and the object's own
 * class allow it, `ReachedModel.canAct(ctx, action, object)` first. When the two are the same class (or there is
 * no object, as for a static action) the class is asked once.
 * @param model - the model class the object is reached through, when known
 * @param object - the object, if any
 * @returns the check
 */
function staticCanAct(model: any, object?: any): PermissionCheck {
  const own = object !== undefined && object !== null ? object.constructor : undefined;
  const reached = model ?? own;
  const classes = [reached];
  if (typeof model === "function" && own && own !== model && own !== Object) {
    if (!(object instanceof model)) {
      // A row of an unrelated class (a misconfigured shared repository): it is not an object of the reached model
      return () => `not a ${model.name}`;
    }
    classes.push(own);
  }
  const checks = classes.map(canActOf);
  if (checks.length === 1) {
    return checks[0];
  }
  return async (context, action, target) => {
    for (const check of checks) {
      const allowed = await check(context, action, target);
      if (allowed !== true) {
        return allowed;
      }
    }
    return true;
  };
}

/**
 * Whether a model class defines a static `canAct` of its own (not the base one)
 * @param model - the model class
 * @returns true when the static form is overridden
 */
export function hasStaticPermissionCheck(model: any): boolean {
  return typeof model?.canAct === "function" && model.canAct !== Model.canAct;
}

/**
 * Whether a model class defines a permission check at all: a static `canAct` of its own (not the base one), or an
 * instance `canAct` of its own (not the base one, which denies). A model with neither is refused on every transport.
 * Subclasses with their own check do not open a class that has none: an object reached through a class must be
 * allowed by that class too
 * @param model - the model class
 * @returns true when the model defines one of the two forms
 */
export function hasModelPermissionCheck(model: any): boolean {
  return (
    hasStaticPermissionCheck(model) ||
    (typeof model?.prototype?.canAct === "function" && model.prototype.canAct !== Model.prototype.canAct)
  );
}

/**
 * Run a check, turning a thrown error into a refusal: an error must not answer differently from a refusal, or it
 * would reveal that the object exists (non-HTTP errors are logged at WARN)
 * @param check - the static canAct
 * @param context - the caller context
 * @param action - the action
 * @param object - the object, if any
 * @returns true when allowed, otherwise the refusal (a reason string or false)
 */
async function askPermission(
  check: PermissionCheck,
  context: IOperationContext,
  action: string,
  object?: any
): Promise<any> {
  try {
    await checkLiveSession(context);
    const allowed = await check(context, action, object);
    if (allowed === true) {
      return true;
    }
    return allowed === false || allowed === undefined || allowed === null ? false : allowed;
  } catch (err) {
    if (!WebdaError.isHttpError(err)) {
      useLog("WARN", `canAct('${action}') failed on ${object?.constructor?.name ?? "model"}`, err);
    }
    return (err && typeof err === "object" && "message" in err ? err.message : undefined) ?? false;
  }
}

/**
 * Ask the model whether the current caller may perform `action` on an object
 *
 * The question goes through the static `canAct(context, action, object)` of the model class (see
 * {@link Model.canAct}): the base implementation delegates to the object's instance `canAct`, and denies when there
 * is none. `true` allows; anything else (`false`, a refusal reason string, `undefined`...) refuses, and so does a
 * `canAct` that throws.
 *
 * An object whose own class, a subclass of `model`, restricts the operation with `@Restrict` is refused without asking.
 *
 * @param object - the model instance (the new, unsaved object on create)
 * @param context - the caller context
 * @param action - the action name ("get", "create", "update", "delete", an action name or "attribute.action")
 * @param model - the model class (defaults to the object's class)
 * @param operation - the operation `@Restrict` names, when it is not the action (`patch` asks for `update`, `query`
 * for `get`)
 * @returns true when allowed, otherwise the refusal (a reason string or false)
 */
export async function getModelPermission(
  object: any,
  context: IOperationContext,
  action: string,
  model?: any,
  operation: string = action
): Promise<any> {
  if (isInstanceRestricted(object, operation, model)) {
    return false;
  }
  return askPermission(staticCanAct(model, object), context, action, object);
}

/**
 * Whether the current caller may perform `action` on a model instance (see {@link checkModelPermission}); it never
 * throws
 * @param object - the model instance
 * @param context - the caller context
 * @param action - the action name
 * @param model - the model class (defaults to the object's class)
 * @param operation - the operation `@Restrict` names, when it is not the action
 * @returns true when allowed
 */
export async function isModelActionAllowed(
  object: any,
  context: IOperationContext,
  action: string,
  model?: any,
  operation: string = action
): Promise<boolean> {
  return (await getModelPermission(object, context, action, model, operation)) === true;
}

/**
 * Message of the NotFound error for a missing object, also used for an object the caller may not read
 */
export const NOT_FOUND_MESSAGE = "Object not found";

/**
 * Load an object for an action as the caller: a missing object and an object the caller may not read throw the same
 * `NotFound("Object not found")`; a readable object whose action is refused throws `Forbidden`
 * @param model - the model class
 * @param key - the primary key
 * @param context - the caller context
 * @param action - the action ("get" to only read)
 * @returns the object
 * @throws SessionEnded or SessionUnverified when the session of an open connection is over
 */
export async function loadModelForAction<T = any>(
  model: any,
  key: any,
  context: IOperationContext,
  action: string
): Promise<T> {
  await checkLiveSession(context);
  let object: any;
  try {
    object = await model.ref(key).get();
  } catch (err) {
    // A key no repository accepts is refused as such: it names no object, so it reveals nothing about one
    if (WebdaError.isInvalidKey(err)) {
      throw err;
    }
    // Repositories throw when the object does not exist
  }
  if (!object || object.isDeleted?.()) {
    throw new WebdaError.NotFound(NOT_FOUND_MESSAGE);
  }
  await checkModelPermission(object, context, action, model);
  return object;
}

/**
 * The parent relation (`ModelParent`) of a model, if any
 * @param model - the model class
 * @returns the parent attribute and model identifier
 */
export function getParentRelation(model: any): { attribute: string; model: string } | undefined {
  try {
    return useModelMetadata(model)?.Relations?.parent;
  } catch {
    return undefined;
  }
}

/**
 * A child can only be attached to a parent the caller may read: a missing parent and an unreadable one throw the same
 * `NotFound("Object not found")`
 * @param model - the child model class
 * @param parentId - the parent primary key
 * @param context - the caller context
 */
export async function checkModelParent(model: any, parentId: any, context: IOperationContext): Promise<void> {
  const parent = getParentRelation(model);
  if (!parent || parentId === undefined || parentId === null || parentId === "") {
    return;
  }
  let parentModel: any;
  try {
    parentModel = useModel(parent.model);
  } catch {
    // Unknown parent model: treated as a missing parent
  }
  if (!parentModel) {
    throw new WebdaError.NotFound(NOT_FOUND_MESSAGE);
  }
  await loadModelForAction(parentModel, parentId, context, "get");
}

/**
 * The key of the parent an object belongs to
 * @param model - the model class
 * @param object - the object
 * @returns the serialized key, undefined when the object has no parent
 */
export function getParentKey(model: any, object: any): string | undefined {
  const parent = getParentRelation(model);
  let key = parent && object?.[parent.attribute];
  if (!parent || key === undefined || key === null || key === "") {
    return undefined;
  }
  if (typeof key === "object") {
    try {
      const parentModel: any = useModel(parent.model);
      key = parentModel.getRepository().getUID(key.getPrimaryKey?.() ?? key);
    } catch {
      // A link that points to nothing
      return undefined;
    }
  }
  return String(key);
}

/**
 * Whether the objects of a model always have a parent: its parent relation is not declared optional (`?`)
 * @param model - the model class
 * @returns false without parent relation, or when the schemas of the model do not say
 */
export function isParentRequired(model: any): boolean {
  const parent = getParentRelation(model);
  return (
    parent !== undefined && useModelMetadata(model)?.Schemas?.Stored?.required?.includes(parent.attribute) === true
  );
}

/**
 * Refuse to create an object without the parent its model requires
 * @param model - the model class
 * @param object - the object to save, once its server-managed attributes are set
 * @throws WebdaError.BadRequest naming the parent attribute
 */
export function checkParentPresence(model: any, object: any): void {
  const parent = getParentRelation(model);
  if (parent && isParentRequired(model) && getParentKey(model, object) === undefined) {
    throw new WebdaError.BadRequest(`"${parent.attribute}" is required`);
  }
}

/**
 * Whether an object is under a chain of parents, as in the URL of a nested route
 * @param model - the model class of the object
 * @param object - the object
 * @param ids - the serialized keys of the parents, the outermost first
 * @returns true when the last one is the parent of the object, the one before the parent of that parent, and so on
 */
export async function isUnderParents(model: any, object: any, ids: string[]): Promise<boolean> {
  const id = ids.at(-1);
  if (id === undefined) {
    return true;
  }
  return getParentKey(model, object) === id && (await isParentPath(model, ids));
}

/**
 * Whether a chain of parents exists, as in the URL of a nested route: each one belongs to the one before
 *
 * The last one alone is not looked up: without a parent before it, there is nothing to compare.
 * @param model - the model class of the children
 * @param ids - the serialized keys of the parents, the outermost first
 * @returns true when the chain holds
 */
export async function isParentPath(model: any, ids: string[]): Promise<boolean> {
  if (ids.length < 2) {
    return true;
  }
  const parentModel = useModel<any>(getParentRelation(model)!.model);
  let parent: any;
  try {
    parent = await parentModel.ref(ids.at(-1)).get();
  } catch {
    // Repositories throw when the object does not exist
  }
  return Boolean(parent) && !parent.isDeleted?.() && (await isUnderParents(parentModel, parent, ids.slice(0, -1)));
}

/**
 * When an update moves an object to another parent, the caller must be able to read the new parent; an update cannot
 * remove a parent the model requires
 * @param model - the model class
 * @param object - the stored object
 * @param input - the sanitized update input
 * @param context - the caller context
 */
export async function checkModelReparent(model: any, object: any, input: any, context: IOperationContext) {
  const parent = getParentRelation(model);
  const value = parent ? input?.[parent.attribute] : undefined;
  if (value === null || value === "") {
    checkParentPresence(model, input);
  }
  if (value === undefined || value === null || String(value) === (getParentKey(model, object) ?? "")) {
    return;
  }
  await checkModelParent(model, value, context);
}

/**
 * The key a link names: the key itself, a link object, or an object holding the key fields
 * @param pkFields - the primary key fields of the target model
 * @param item - the link
 * @returns the key, undefined when the item holds none
 */
function linkKeyOf(pkFields: string[], item: any): any {
  const key = typeof item?.getPrimaryKey === "function" ? item.getPrimaryKey() : item;
  if (typeof key !== "object" || key === null) {
    return ["string", "number"].includes(typeof key) && key !== "" ? key : undefined;
  }
  const values = pkFields.map(field => linkKeyOf(pkFields, key[field] ?? undefined));
  if (values.some(value => value === undefined || typeof value === "object")) {
    return undefined;
  }
  return values.length === 1 ? values[0] : Object.fromEntries(pkFields.map((field, i) => [field, values[i]]));
}

/**
 * The links an object can gain in one write when `parameters.maxInputLinks` does not say otherwise
 */
export const DEFAULT_MAX_INPUT_LINKS = 1000;

/**
 * Targets loaded at the same time to check the links of an input
 */
const LINK_CHECK_BATCH = 20;

/**
 * The links a client can add to an object in one write: `parameters.maxInputLinks` of the application
 * @returns the configured limit, the default one without application or when it is not a positive number
 */
function getMaxInputLinks(): number {
  let configured: unknown;
  try {
    configured = useParameters()?.maxInputLinks;
  } catch {
    // Outside an application
  }
  return typeof configured === "number" && configured > 0 ? configured : DEFAULT_MAX_INPUT_LINKS;
}

/**
 * The string form of a key, the same for every way to write it
 * @param target - the target model class
 * @param key - the key
 * @returns the string form, undefined when it is not a key of the model
 */
function linkUidOf(target: any, key: any): string | undefined {
  if (key === undefined) {
    return undefined;
  }
  try {
    return String(target.getRepository().getUID(key));
  } catch {
    return undefined;
  }
}

/**
 * The key of an entry of a link map: the one its value names, which is the target that is stored and followed
 * @param target - the target model class
 * @param pkFields - its primary key fields
 * @param name - the key of the entry
 * @param value - the value of the entry: the key fields of the target, a copy of other attributes, or both
 * @returns the key, undefined when the value names another target than the key of the entry
 */
function mapEntryKeyOf(target: any, pkFields: string[], name: string, value: any): any {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  if (typeof value.getPrimaryKey !== "function" && ["uuid", ...pkFields].every(field => value[field] === undefined)) {
    return name;
  }
  const uid = linkUidOf(target, linkKeyOf(pkFields, value));
  return uid !== undefined && uid === linkUidOf(target, name) ? name : undefined;
}

/**
 * The keys a relation attribute holds
 * @param target - the target model class
 * @param value - the attribute, as sent by a client or as stored
 * @param type - the kind of the relation, as compiled in `Relations.links`
 * @returns the keys, undefined for an item that is not a key
 */
function linkKeysOf(target: any, value: any, type: string): any[] {
  if (value === undefined || value === null || value === "") {
    return [];
  }
  const pkFields: string[] = useModelMetadata(target).PrimaryKey;
  if (type === "LINK") {
    return [linkKeyOf(pkFields, value)];
  }
  const list = typeof value[Symbol.iterator] === "function";
  if (typeof value !== "object" || list !== (type !== "LINKS_MAP")) {
    return [undefined];
  }
  return list
    ? Array.from(value as Iterable<any>, item => linkKeyOf(pkFields, item))
    : Object.entries(typeof value.toJSON === "function" ? value.toJSON() : value).map(([name, item]) =>
        mapEntryKeyOf(target, pkFields, name, item)
      );
}

/**
 * The links a client sets must target objects of the declared model it may read: a missing target and an unreadable
 * one are refused with the same `BadRequest`, naming the attribute only
 *
 * The links the stored object already holds are not checked again, so an object stays editable when one of its
 * targets was deleted or closed. The parent relation has its own check ({@link checkModelParent}). A model lists in
 * its optional static `getUnverifiedLinks()` the attributes whose targets the caller is not expected to read.
 *
 * The links are counted before any target is loaded, then each distinct target is loaded once.
 * @param model - the model class
 * @param input - the sanitized client input
 * @param context - the caller context
 * @param stored - the stored object, on an update
 * @throws WebdaError.BadRequest when a target is missing or not readable, or when the input adds more links than
 * `parameters.maxInputLinks`
 */
export async function checkModelLinks(model: any, input: any, context: IOperationContext, stored?: any): Promise<void> {
  let links: { attribute: string; model?: string; type: string; ownership?: string }[] | undefined;
  try {
    links = useModelMetadata(model)?.Relations?.links;
  } catch {
    // A class the application does not know has no declared relation
  }
  const refused = (attribute: string) => new WebdaError.BadRequest(`Unknown target in "${attribute}"`);
  const unverified: string[] = model.getUnverifiedLinks?.() ?? [];
  const added = new Map<string, { target: any; key: any; attribute: string }>();
  let count = 0;
  for (const link of links ?? []) {
    if (!link.model || input?.[link.attribute] === undefined || unverified.includes(link.attribute)) {
      continue;
    }
    let target: any;
    try {
      target = useModel(link.model);
    } catch {
      // Unknown model: no target can exist
    }
    if (!target) {
      throw refused(link.attribute);
    }
    const idOf = (key: any) => linkUidOf(target, key) ?? JSON.stringify(key);
    const known = new Set(linkKeysOf(target, stored?.[link.attribute], link.type).map(idOf));
    known.delete(undefined as any);
    for (const key of linkKeysOf(target, input[link.attribute], link.type)) {
      const id = idOf(key);
      if (id === undefined) {
        throw refused(link.attribute);
      }
      if (known.has(id)) {
        continue;
      }
      known.add(id);
      count++;
      const targetId = JSON.stringify([link.model, id]);
      if (!added.has(targetId)) {
        added.set(targetId, { target, key, attribute: link.attribute });
      }
    }
  }
  const max = getMaxInputLinks();
  if (count > max) {
    throw new WebdaError.BadRequest(`Input adds more than ${max} links`);
  }
  const targets = [...added.values()];
  for (let i = 0; i < targets.length; i += LINK_CHECK_BATCH) {
    const batch = targets.slice(i, i + LINK_CHECK_BATCH);
    const results = await Promise.allSettled(
      batch.map(({ target, key }) => loadModelForAction(target, key, context, "get"))
    );
    const missing = results.findIndex(result => result.status === "rejected");
    if (missing >= 0) {
      throw refused(batch[missing].attribute);
    }
  }
}

/**
 * Enforce a model's permission for an action on an object: the single check used by every client path (REST, gRPC,
 * MCP, GraphQL and any transport dispatching operations)
 *
 * A caller who may not read the object (`canAct(ctx, "get", object)` refused) gets exactly the error of a missing
 * object (`NotFound("Object not found")`), whatever the action, so a refusal never reveals that the key exists. A
 * caller who may read the object but not perform the action gets a `Forbidden`. On `"create"` the object does not
 * exist yet: a refusal is always a `Forbidden`.
 *
 * An object whose own class, a subclass of `model`, restricts the operation with `@Restrict` is a missing object too:
 * the operations of an exposed class do not reach what its subclasses keep out of the domain.
 *
 * The refusal reason returned by `canAct` is logged, never sent to the client.
 *
 * @param object - the model instance
 * @param context - the caller context
 * @param action - the action name
 * @param model - the model class (defaults to the object's class)
 * @param operation - the operation `@Restrict` names, when it is not the action (`patch` asks for `update`)
 * @throws WebdaError.NotFound when the caller may not read the object
 * @throws WebdaError.Forbidden when the caller may read the object but not perform the action
 * @throws SessionEnded or SessionUnverified when the session of an open connection is over
 */
export async function checkModelPermission(
  object: any,
  context: IOperationContext,
  action: string,
  model?: any,
  operation: string = action
): Promise<void> {
  await checkLiveSession(context);
  if (isInstanceRestricted(object, operation, model)) {
    throw new WebdaError.NotFound(NOT_FOUND_MESSAGE);
  }
  const check = staticCanAct(model, object);
  const allowed = await askPermission(check, context, action, object);
  if (allowed === true) {
    return;
  }
  useLog(
    "DEBUG",
    `Permission refused for '${action}' on ${object?.constructor?.name ?? "object"}`,
    typeof allowed === "string" ? allowed : ""
  );
  if (action !== "create" && (action === "get" || (await askPermission(check, context, "get", object)) !== true)) {
    throw new WebdaError.NotFound(NOT_FOUND_MESSAGE);
  }
  throw new WebdaError.Forbidden(`Action ${action} not allowed`);
}

/**
 * Enforce a model's permission for a static (class-level) action: `canAct(context, action)` without object
 *
 * There is no object to hide, so a refusal is always a `Forbidden`.
 * @param model - the model class
 * @param context - the caller context
 * @param action - the action name
 * @throws WebdaError.Forbidden when refused
 */
export async function checkStaticModelPermission(model: any, context: IOperationContext, action: string) {
  await checkLiveSession(context);
  const allowed = await askPermission(staticCanAct(model), context, action, undefined);
  if (allowed === true) {
    return;
  }
  useLog(
    "DEBUG",
    `Permission refused for static '${action}' on ${model?.name ?? "model"}`,
    typeof allowed === "string" ? allowed : ""
  );
  throw new WebdaError.Forbidden(`Action ${action} not allowed`);
}

/**
 * Persist a new object with the repository `create`, which refuses an existing key (atomically in every bundled
 * repository), instead of `save()`, which upserts
 * @param object - the new model instance
 * @returns the object
 * @throws WebdaError.Conflict when an object with the same primary key exists
 */
export async function createModel<T = any>(object: T): Promise<T> {
  try {
    await (object as any).getRepository().create(object);
  } catch (err: any) {
    if (/^Already exists/.test(`${err?.message}`)) {
      throw new WebdaError.Conflict("Object already exists");
    }
    throw err;
  }
  return object;
}

/**
 * AND the model's permission query into a client query
 *
 * Both sides are parsed and combined on the expression tree, so a client `OR` keeps its precedence. The client
 * ORDER BY, LIMIT and OFFSET are kept.
 *
 * @param query - the client query
 * @param permission - the permission query, if any
 * @returns the query to run
 * @throws SyntaxError if the client query is invalid
 */
export function mergePermissionQuery(query: string, permission?: PermissionQuery | null): string {
  if (!permission?.query) {
    return query;
  }
  return new QueryValidator(query ?? "").merge(permission.query, "AND").toString();
}

/**
 * Highest LIMIT a client query can ask for: larger LIMITs are lowered to it
 */
export const MAX_QUERY_LIMIT = 1000;
/**
 * Highest total counted for a client query: above it, the total is returned as "at least MAX_QUERY_COUNT"
 * (`relation: "gte"`)
 */
export const MAX_QUERY_COUNT = 10_000;
/**
 * Rows a permission-filtered query scans to fill one page: ten times the page LIMIT, at least
 * {@link MIN_SCANNED_ROWS}, at most {@link MAX_SCANNED_ROWS}
 */
export const SCAN_FACTOR = 10;
/**
 * Lower bound of the scan budget of a permission-filtered page
 */
export const MIN_SCANNED_ROWS = 100;
/**
 * Absolute bound of the scan budget of a permission-filtered page
 */
export const MAX_SCANNED_ROWS = 10000;
/**
 * Most store pages read to fill one page, whatever their size
 */
export const MAX_REFILL_PAGES = 100;
/**
 * Context extension of a query a transport added a condition to (the parent of a nested route): the parts of `query`,
 * so that the condition of the server is not taken for one of the client. Holds a {@link ConditionedQuery}
 */
export const CONDITIONED_QUERY = "conditionedQuery";
/**
 * A client query and the condition the server added to it
 */
export type ConditionedQuery = {
  /**
   * The whole query, as the operation receives it
   */
  query: string;
  /**
   * What the client sent
   */
  client: string;
  /**
   * What the server added
   */
  condition: string;
};
/**
 * Context extension of an operation called through a nested route: the parents its URL names. Holds a
 * {@link RouteParents}
 */
export const ROUTE_PARENTS = "routeParents";
/**
 * The parents in the URL of a nested route, and the operation they are about
 */
export type RouteParents = {
  /**
   * The `context` of the definition of the operation: another operation called along the way is not concerned
   */
  operationContext: any;
  /**
   * The serialized keys of the parents, the outermost first
   */
  ids: string[];
};
/**
 * Lifetime of a continuation token (one hour): paging has to resume within it
 */
export const CONTINUATION_TOKEN_TTL_MS = 60 * 60 * 1000;

/**
 * The model classes whose objects a query on a model returns: the class and its subclasses
 * @param model - the model class
 * @returns the classes, the ones of other modules included
 */
function queriedClasses(model: any): any[] {
  let registered: any[] = [];
  try {
    // The metadata of a class may not name the subclasses of other modules
    registered = Object.values(useApplication().getModels()).filter(
      clazz => typeof clazz === "function" && clazz.prototype instanceof model
    );
  } catch {
    // No application: the metadata only
  }
  return [...new Set([model, ...subclassesOf(model), ...registered])];
}

/**
 * The schemas saying what the objects of a class store and send
 *
 * A class defined without metadata inherits the `Metadata` of its parent class: they do not describe a `toDTO()` or a
 * `toJSON()` it overrides.
 * @param model - the model class
 * @returns the schemas, undefined when none describes the class
 */
function schemasOf(model: any): any {
  let described = model;
  while (described && !Object.hasOwn(described, "Metadata")) {
    described = Object.getPrototypeOf(described);
  }
  const inherited = ["toDTO", "toJSON"].every(name => model.prototype?.[name] === described?.prototype?.[name]);
  return described && inherited ? described.Metadata?.Schemas : undefined;
}

/**
 * Check that a client query only reads what a client can see: the one rule of every client query, whatever its transport
 *
 * An attribute a filter compares or an `ORDER BY` sorts on tells its value through which rows match, and in which order.
 * It must be in the output schema of the queried model, and in the one of each of its subclasses, whose rows the query
 * returns too: see `isComparablePath` of `@webda/models`. The attributes marked `@serverOnly` and the ones a `toDTO()`
 * removes are not in it.
 *
 * The fields of a SELECT are taken from the public form of each row: see {@link assertSelectFields}.
 *
 * The answer comes from the schemas, never from the rows, and is the same for an attribute that does not exist. The code
 * of the application (`Model.query()`, a permission query) is not limited.
 * @param query - the parsed client query
 * @param model - the model the query runs on
 * @throws WebdaError.BadRequest naming the path a client cannot read
 */
export function assertVisibleFields(query: QueryValidator, model: any): void {
  const classes = queriedClasses(model);
  const schemas = classes.map(schemasOf);
  // The ones of the parent classes too: the default `toDTO()` removes what they keep for the server
  const serverOnly = [...new Set(classes.flatMap(serverOnlySchemas))];
  const check = (path: string[], nullOnly?: boolean): void => {
    if (
      !schemas.every(known => isComparablePath(known, path, nullOnly)) ||
      serverOnly.some(kept => isServerOnlyPath(kept, path))
    ) {
      throw unknownField(path.join("."));
    }
  };
  const visit = (expression: Expression): void => {
    if (expression instanceof LogicalExpression) {
      expression.children.forEach(visit);
    } else if (expression instanceof ComparisonExpression) {
      check(expression.attribute, expression.rawValue === null);
    }
  };
  visit(query.getExpression());
  const parsed = query.getQuery();
  [...(parsed.orderBy ?? []), ...(parsed.assignments ?? [])].forEach(({ field }) => check(field.split(".")));
}

/**
 * The refusal of a path a client cannot read, whether it is hidden or does not exist
 * @param field - the path
 * @returns the error
 */
function unknownField(field: string): WebdaError.BadRequest {
  return new WebdaError.BadRequest(`Unknown field "${excerpt(field)}"`);
}

/**
 * Refuse anything but a filter query: DELETE and UPDATE statements, and SELECT field lists
 *
 * For the client paths that return or store whole objects: GraphQL (its selection sets choose the fields), the
 * offline sync filters and `Audit.Query`. The Query operations (REST, gRPC, MCP) accept a field list, see
 * {@link assertQueryStatement}.
 * @param query - the parsed client query
 * @throws WebdaError.BadRequest for a DELETE or UPDATE statement, or a SELECT field list
 */
export function assertFilterOnly(query: QueryValidator): void {
  const { type, fields } = query.getQuery();
  if (type === "DELETE" || type === "UPDATE") {
    throw new WebdaError.BadRequest(`${type} statements are not accepted by queries`);
  }
  if (fields !== undefined) {
    throw new WebdaError.BadRequest("SELECT field lists are not accepted by queries");
  }
}

/**
 * Most field paths a client query can select
 */
export const MAX_SELECT_FIELDS = 64;
/**
 * Most segments of a selected field path (`a.b.c` has three)
 */
export const MAX_SELECT_DEPTH = 16;

/**
 * Refuse what the Query operations do not run: DELETE and UPDATE statements, and aggregations
 *
 * Statements are parsed by WebdaQL and run by the repositories (`deleteMany`, `updateMany`), never through the
 * Query operations exposed to clients; aggregations go through `Model.aggregate()`. A plain filter and a
 * `SELECT f1, f2.g` field list are accepted: the field list projects the results
 * ({@link queryModelWithPermissions}).
 * @param query - the parsed client query
 * @throws WebdaError.BadRequest for a DELETE or UPDATE statement, or an aggregation
 */
export function assertQueryStatement(query: QueryValidator): void {
  const { type, aggregation } = query.getQuery();
  if (type === "DELETE" || type === "UPDATE") {
    throw new WebdaError.BadRequest(`${type} statements are not accepted by queries`);
  }
  if (aggregation !== undefined) {
    throw new WebdaError.BadRequest("Aggregations are not accepted by queries");
  }
}

/**
 * The primary key fields of a model, from its metadata
 * @param model - the model class
 * @returns the field names, `["uuid"]` by default
 */
function primaryKeyFields(model: any): string[] {
  let fields: unknown;
  try {
    fields = useModelMetadata(model)?.PrimaryKey;
  } catch {
    // A class registered without metadata
  }
  return Array.isArray(fields) && fields.length ? fields.map(String) : ["uuid"];
}

/**
 * Check the field list of a client query (`SELECT f1, f2.g`) against what a client can see of the model
 *
 * A selected path must be in the Output schema of the model or of one of its subclasses (a query on a model returns the
 * rows of its subclasses), or be a primary key field. The Stored and Input schemas are not used: they can name
 * server-only fields. A model without Output schema metadata of its own is not checked: the fields are taken from the
 * public form of each row, so a path it does not have is absent from the results.
 *
 * The error names the refused path only, and is decided from the schema, never from the rows.
 * @param model - the queried model class
 * @param query - the parsed client query
 * @throws WebdaError.BadRequest for more than {@link MAX_SELECT_FIELDS} paths, a path deeper than
 * {@link MAX_SELECT_DEPTH}, a `constructor` or `prototype` segment, or a path that is not in the Output schema
 */
export function assertSelectFields(model: any, query: QueryValidator): void {
  const fields = query.getQuery().fields;
  if (fields === undefined) {
    return;
  }
  if (fields.length > MAX_SELECT_FIELDS) {
    throw new WebdaError.BadRequest(`A query cannot select more than ${MAX_SELECT_FIELDS} fields`);
  }
  const outputOf = (clazz: any) =>
    clazz && Object.hasOwn(clazz, "Metadata") ? clazz.Metadata?.Schemas?.Output : undefined;
  const outputs = outputOf(model)?.properties && queriedClasses(model).map(outputOf);
  const keys = primaryKeyFields(model);
  for (const field of fields) {
    const segments = field.split(".");
    if (segments.length > MAX_SELECT_DEPTH) {
      throw new WebdaError.BadRequest(`A selected field cannot have more than ${MAX_SELECT_DEPTH} segments`);
    }
    if (
      segments.some(segment => segment === "__proto__" || segment === "constructor" || segment === "prototype") ||
      (outputs && !keys.includes(field) && !outputs.some((output: any) => isOutputPath(output, segments)))
    ) {
      throw unknownField(field);
    }
  }
}

/**
 * What a continuation token is bound to: it is only accepted back for the same model, the same query (filter and
 * ORDER BY) and the same caller
 */
export type ContinuationTokenBinding = {
  /**
   * Model identifier
   */
  model: string;
  /**
   * The query the token continues: filter and ORDER BY, without LIMIT and OFFSET
   */
  query: string;
  /**
   * Caller id, "anonymous" when not logged in
   */
  user: string;
};

/**
 * Type tag of a sealed continuation token, so no other ciphertext of the application can be sent as one
 */
const TOKEN_TYPE = "webda-query-token";

/**
 * Query hash
 * @param binding - the token binding
 * @returns the short hash of the query
 */
function queryHash(binding: ContinuationTokenBinding): string {
  return createHash("sha256").update(binding.query).digest("base64url").substring(0, 32);
}

/**
 * Seal a store continuation token: encrypted with the CryptoService (random IV, padded to 64 bytes) so its value
 * cannot be read, compared or forged by the client; bound to the model, the query and the caller; and expiring
 * after `ttl` ({@link CONTINUATION_TOKEN_TTL_MS})
 * @param token - the store token
 * @param binding - what the token is bound to
 * @param ttl - lifetime in milliseconds
 * @returns the opaque token
 */
export async function sealContinuationToken(
  token: string,
  binding: ContinuationTokenBinding,
  ttl: number = CONTINUATION_TOKEN_TTL_MS
): Promise<string> {
  const payload = {
    typ: TOKEN_TYPE,
    t: token,
    m: binding.model,
    q: queryHash(binding),
    u: binding.user,
    exp: Date.now() + ttl,
    p: ""
  };
  const base = JSON.stringify(payload).length;
  return useCrypto().encrypt({ ...payload, p: "=".repeat((64 - (base % 64)) % 64) }, TOKEN_TYPE, { shortLived: true });
}

/**
 * Open a token produced by {@link sealContinuationToken}
 * @param token - the opaque token
 * @param binding - what the token must be bound to
 * @returns the store token
 * @throws WebdaError.BadRequest when the token was not produced by this application for this model, query and
 * caller, or has expired
 */
export async function unsealContinuationToken(token: string, binding: ContinuationTokenBinding): Promise<string> {
  let data: any;
  try {
    data = await useCrypto().decrypt(token, TOKEN_TYPE);
  } catch {
    // Invalid, forged or expired key
  }
  if (
    data?.typ === TOKEN_TYPE &&
    typeof data.t === "string" &&
    data.m === binding.model &&
    data.q === queryHash(binding) &&
    data.u === binding.user &&
    typeof data.exp === "number" &&
    data.exp > Date.now()
  ) {
    return data.t;
  }
  throw new WebdaError.BadRequest("Invalid continuation token");
}

/**
 * Return its identifier, or its class name for classes registered without metadata
 * @param model - the model class
 * @returns its identifier, or its class name for classes registered without metadata
 */
function modelIdentifier(model: any): string {
  try {
    return useModelMetadata(model)?.Identifier ?? model?.name ?? "model";
  } catch {
    return model?.name ?? "model";
  }
}

/**
 * Total number of objects matching a client query, in the Elasticsearch shape: with `relation: "gte"` the real total
 * is at least `value`
 */
export type QueryTotal = {
  value: number;
  relation: "eq" | "gte";
};

/**
 * JSON schema of a {@link QueryTotal}, used by the query result schemas (REST, OpenAPI)
 */
export const QUERY_TOTAL_SCHEMA = {
  type: "object",
  properties: {
    value: { type: "integer" },
    relation: { type: "string", enum: ["eq", "gte"] }
  },
  required: ["value", "relation"]
};

/**
 * Description of the query input of the Query operations, used by their schemas (OpenAPI, MCP tools, gRPC, CLI)
 */
export const QUERY_DESCRIPTION =
  "WebdaQL filter, or `SELECT f1, f2.g WHERE ...` to return only those fields plus the primary key";
/**
 * Description of the `results` of a query, used by the query result schemas
 */
export const QUERY_RESULTS_DESCRIPTION =
  "Objects matching the query: items are partial when the query has a field list";

/**
 * A client query checked and merged with the model's permission query
 */
type ClientQuery = {
  /**
   * The client query
   */
  client: QueryValidator;
  /**
   * The model's permission query, if any
   */
  permission?: PermissionQuery | null;
  /**
   * The client query ANDed with the permission query
   */
  merged: QueryValidator;
};

/**
 * Check a client query: no field a client cannot see, no DELETE, UPDATE or aggregation, and a field list the model allows
 * @param model - the model class
 * @param query - the client query
 * @returns the parsed client query
 * @throws WebdaError.BadRequest when refused
 */
function checkClientQuery(model: any, query: string): QueryValidator {
  const client = new QueryValidator(query ?? "");
  assertQueryStatement(client);
  assertVisibleFields(client, model);
  assertSelectFields(model, client);
  return client;
}

/**
 * Sanitize the string literals of a client query the way the texts they are compared with were sanitized when they
 * were written
 *
 * A client query is not HTML-sanitized as a whole, on any transport: its grammar is its validation, and escaping it
 * breaks `<` and `>`. But the texts it is compared with are stored sanitized (`R&D` is stored `R&amp;D` in an
 * attribute with the default sanitization, as written in a `@sanitize none` one). So each string literal, and each
 * string of an `IN` list, is sanitized with the mode of the attribute it is compared with, by the functions of the
 * write path (`sanitizeString`): a client finds a text with the value it sent.
 *
 * - the mode comes from the Input schema of `model` (the queried model: a subclass tagging the same attribute
 *   another way is not looked at); an attribute the schema does not know, or that is not a text, gets the default;
 * - a `CONTAINS` literal has the mode of the items of the attribute (`tags.*`);
 * - numbers, booleans, null and dynamic values (`NOW()`) are left alone;
 * - the parsed query is changed, never its text: a literal cannot alter the structure of the query.
 *
 * Only for queries written by a client. A query written by the application (`Model.query()`, a permission query)
 * compares with the stored values as they are: nothing is rewritten.
 * @param model - the model class the query is run on
 * @param query - the parsed client query, modified in place
 * @param context - the context of the request, whose Markdown texts share a budget (default the current one)
 * @returns true when a literal was changed
 * @throws SanitizerUnavailable when a literal is compared with a `markdown` attribute and micromark is not installed
 * @throws MarkdownTooComplex when a Markdown literal takes too much to parse, naming its attribute
 */
export async function sanitizeQueryLiterals(model: any, query: QueryValidator, context?: object): Promise<boolean> {
  const modes = getModelSanitizeModes(model);
  let changed = false;
  /**
   * Sanitize a literal
   * @param value - the literal
   * @param path - the path of the texts it is compared with
   * @returns the sanitized literal
   */
  const literal = async function literal(value: unknown, path: string[]): Promise<any> {
    if (typeof value !== "string") {
      return value;
    }
    const sanitized = await sanitizeString(value, getSanitizeMode(modes, path), path.join("."), context);
    changed ||= sanitized !== value;
    return sanitized;
  };
  /**
   * Sanitize the literals of an expression
   * @param expression - the expression
   */
  const visit = async function visit(expression: Expression): Promise<void> {
    if (expression instanceof LogicalExpression) {
      for (const child of expression.children) {
        await visit(child);
      }
    } else if (expression instanceof ComparisonExpression) {
      const raw = expression.rawValue;
      if (Array.isArray(raw)) {
        expression.rawValue = await Promise.all(raw.map(item => literal(item, expression.attribute)));
      } else {
        const path = expression.operator === "CONTAINS" ? [...expression.attribute, "*"] : expression.attribute;
        expression.rawValue = await literal(raw, path);
      }
    }
  };
  await visit(query.getExpression());
  return changed;
}

/**
 * Check a client query, sanitize its literals ({@link sanitizeQueryLiterals}) and merge the model's permission
 * query into it
 *
 * @param model - the model class
 * @param query - the client query
 * @param context - the caller context
 * @param condition - a condition of the server, ANDed into the client query
 * @returns the checked queries, undefined when the model defines no permission check (no row can be read)
 * @throws WebdaError.BadRequest for a field a client cannot see ({@link assertVisibleFields}), a statement
 * ({@link assertQueryStatement}) or a field list the model does not allow ({@link assertSelectFields})
 */
async function prepareClientQuery(
  model: any,
  query: string,
  context: IOperationContext,
  condition?: string
): Promise<ClientQuery | undefined> {
  await checkLiveSession(context);
  const client = checkClientQuery(model, query);
  if (!hasModelPermissionCheck(model)) {
    return undefined;
  }
  // Before the permission query is merged (its literals are the application's) and before the query is bound to
  // the continuation token: the same client query always gives the same sanitized query
  const sanitized = (await sanitizeQueryLiterals(model, client, context)) ? client.toString() : (query ?? "");
  const text = condition ? new QueryValidator(sanitized).merge(condition).toString() : sanitized;
  const permission: PermissionQuery | null | undefined =
    typeof model.getPermissionQuery === "function" ? model.getPermissionQuery(context) : undefined;
  return { client, permission, merged: new QueryValidator(mergePermissionQuery(text, permission)) };
}

/**
 * Return the class of the chain of `start` defining `key`, undefined when none does
 * @param start - a class
 * @param key - a member name
 * @param onPrototype - look for an instance member instead of a static one
 * @returns the class of the chain of `start` defining `key`, undefined when none does
 */
function definingClass(start: any, key: string, onPrototype: boolean): any {
  for (let clazz = start; clazz && clazz !== Function.prototype; clazz = Object.getPrototypeOf(clazz)) {
    const target = onPrototype ? clazz.prototype : clazz;
    if (target && Object.prototype.hasOwnProperty.call(target, key)) {
      return clazz;
    }
  }
  return undefined;
}

/**
 * Return every subclass of the model, transitively, from its metadata
 * @param model - a model class
 * @param seen - the subclasses found so far
 * @returns every subclass of the model, transitively, from its metadata
 */
function subclassesOf(model: any, seen: Set<any> = new Set()): any[] {
  let metadata: any;
  try {
    metadata = useModelMetadata(model);
  } catch {
    // A class registered without metadata
  }
  for (const sub of (metadata ?? model?.Metadata)?.Subclasses ?? []) {
    if (typeof sub === "function" && !seen.has(sub)) {
      seen.add(sub);
      subclassesOf(sub, seen);
    }
  }
  return [...seen];
}

/**
 * Whether a subclass of the model restricts an operation the model serves, so that some of the objects reached through
 * the model may have to be hidden
 * @param model - a model class
 * @param operation - the operation
 * @returns true when at least one subclass restricts it
 */
export function hasRestrictedSubclass(model: any, operation: string): boolean {
  if (typeof model !== "function" || isModelRestricted(model, operation)) {
    return false;
  }
  return queriedClasses(model).some(clazz => clazz !== model && isModelRestricted(clazz, operation));
}

/**
 * Whether the `partial: false` statement of a model's permission query covers every `canAct` its rows are checked
 * with: a `canAct` overridden below the class declaring `getPermissionQuery` (a subclass adding restrictions while
 * inheriting the filter, or a subclass whose rows are reached through the model) can refuse rows the filter keeps
 * @param model - the model class
 * @returns true when no `canAct` is declared below `getPermissionQuery`
 */
function permissionQueryCoversCanAct(model: any): boolean {
  const declaring = definingClass(model, "getPermissionQuery", false);
  const atOrBelow = (clazz: any, ancestor: any) =>
    clazz === ancestor || (typeof clazz === "function" && clazz.prototype instanceof ancestor);
  return [model, ...subclassesOf(model)].every(clazz =>
    [definingClass(clazz, "canAct", false), definingClass(clazz, "canAct", true), getPropertyRule(clazz)].every(
      check => check === undefined || atOrBelow(declaring, check)
    )
  );
}

/**
 * Count a prepared client query, when the store count matches what the caller can read
 * @param model - the model class
 * @param prepared - the checked queries
 * @param context - the caller context
 * @returns the total, undefined when it cannot be given
 */
async function countClientQuery(
  model: any,
  prepared: ClientQuery | undefined,
  context: IOperationContext
): Promise<QueryTotal | undefined> {
  // Rows are filtered with canAct after the store query: the store count only matches the readable rows when the
  // model states that its permission query alone decides (partial: false)
  if (
    prepared?.permission?.partial !== false ||
    typeof model.count !== "function" ||
    !permissionQueryCoversCanAct(model) ||
    // The store also counts the rows of the subclasses the query drops
    hasRestrictedSubclass(model, "query")
  ) {
    return undefined;
  }
  try {
    // The filter only: ORDER BY, LIMIT and OFFSET do not change a count
    const { value, relation } = await runWithScanBudget(new ScanBudget(), () =>
      runWithQueryBudget(context, () =>
        model.count(prepared.merged.getExpression().toString(), undefined, { max: MAX_QUERY_COUNT })
      )
    );
    return { value, relation };
  } catch (err) {
    if ((err as any)?.code === "AGGREGATION_NOT_NATIVE") {
      // The store has no native count and its aggregationFallback is deny: the client pages without a total
      useLog("DEBUG", `No total for ${modelIdentifier(model)}: ${(err as Error).message}`);
      return undefined;
    }
    throw err;
  }
}

/**
 * Count the objects a client query matches, as the caller
 *
 * The client query is checked like {@link queryModelWithPermissions} (400 for a hidden field or a statement) and
 * counted with the model's permission query ANDed into it, without field list, ORDER BY, LIMIT or OFFSET, up to
 * {@link MAX_QUERY_COUNT}. `queryModelWithPermissions` drops the rows refused by `canAct` after the store query, so a
 * store count would count rows the caller cannot read and reveal them: a total is only given when the model's static
 * `getPermissionQuery(context)` returns `{ partial: false }`, its statement that the filter alone decides. The
 * statement only covers the `canAct` declared at or above the class declaring `getPermissionQuery`: no total is given
 * when the model or one of its subclasses overrides `canAct` below it (it may refuse rows the filter keeps), nor when a
 * subclass restricts `query` with `@Restrict` (its rows are dropped from the results).
 *
 * @param model - the model class
 * @param query - the client query
 * @param context - the caller context
 * @param options - `condition` is a condition of the server
 * @param options.condition - a condition ANDed into the client query, which may read any attribute
 * @returns the total, undefined when the model defines no permission check, its permission query is missing or
 * partial, or its store refuses an in-memory count (`aggregationFallback: "deny"`)
 */
export async function countModelWithPermissions(
  model: any,
  query: string,
  context: IOperationContext,
  options?: { condition?: string }
): Promise<QueryTotal | undefined> {
  return countClientQuery(model, await prepareClientQuery(model, query, context, options?.condition), context);
}

/**
 * Query a model as the caller
 *
 * - the client query may only read what a client sees (400, {@link assertVisibleFields}), and its LIMIT is lowered to
 *   {@link MAX_QUERY_LIMIT};
 * - `options.condition` is the condition of the server (the parent of a nested route, a relation): it is ANDed into the
 *   client query and may read any attribute;
 * - the client query is a filter, optionally with a field list: DELETE, UPDATE and aggregations are refused (400,
 *   {@link assertQueryStatement});
 * - a model defining neither `canAct` form refuses every row: the store is not asked;
 * - the model's static `getPermissionQuery(context)` is ANDed into the query;
 * - every result is checked with the static `canAct(context, "get", row)` and refused ones are dropped, like the rows
 *   of a subclass that restricts `query` with `@Restrict`. Refused rows
 *   are replaced by continuing the scan (next store pages, asking only for the missing rows), within a budget of
 *   `SCAN_FACTOR` x LIMIT rows (between `MIN_SCANNED_ROWS` and `MAX_SCANNED_ROWS`) and {@link MAX_REFILL_PAGES}
 *   store pages;
 * - the items the store reads for these pages, matching or not, and the time it takes are bounded
 *   ({@link runWithScanBudget}): past it the page is returned as it is, even empty, with a token to continue;
 * - while every row is refused it reads on, within the same limits, to where the same query matching nothing ends: both
 *   answer the same. Past the limits the token is given: only a precise `getPermissionQuery` hides that rows match;
 * - what the process evaluates of the query is bounded for the whole request ({@link runWithQueryBudget}): past it the
 *   query is refused with a 400;
 * - the continuation token is sealed ({@link sealContinuationToken}): a store token counting or naming rows
 *   (Postgres/Firestore offsets, Dynamo keys, memory offsets) would otherwise reveal hidden matches. It is bound to
 *   the model, the query and the caller, expires after {@link CONTINUATION_TOKEN_TTL_MS}, and is sent back as is in
 *   `OFFSET`; any other value is a 400;
 * - with `options.count`, the total ({@link countModelWithPermissions}) is counted concurrently with the page and
 *   returned as `total` when it can be given. Clients ask for it on the first page only;
 * - with a field list (`SELECT a, b.c WHERE ...`, checked by {@link assertSelectFields}), each result is the public
 *   form of the row (`toDTO()`, built as the caller) reduced to the selected paths plus the primary key
 *   (`projectFields` of `@webda/ql`). The field list is applied last and never reaches the store: the rows are read
 *   whole, so the permission query, `canAct` and `toDTO()` see every field, and the page, the token and the total are
 *   those of the same query without field list. A token can be sent back with another field list.
 *
 * @param model - the model class
 * @param query - the client query
 * @param context - the caller context
 * @param options - `count` adds the total of the query, `condition` is a condition of the server
 * @param options.count - count the total of the query
 * @param options.condition - a condition ANDed into the client query, which may read any attribute
 * @returns the query results the caller may read (partial plain objects with a field list), and the total when
 * asked and allowed
 */
export async function queryModelWithPermissions<T = any>(
  model: any,
  query: string,
  context: IOperationContext,
  options?: { count?: boolean; condition?: string }
): Promise<{ results: T[]; continuationToken?: string; total?: QueryTotal }> {
  const prepared = await prepareClientQuery(model, query, context, options?.condition);
  if (!prepared) {
    // Deny by default: no row can be read, the store is not even asked
    return { results: [], continuationToken: undefined };
  }
  const { client, merged } = prepared;
  const limit = Math.min(client.getLimit(), MAX_QUERY_LIMIT);
  // The query without its LIMIT and OFFSET: filter and ORDER BY
  const orderBy = (merged.getQuery().orderBy ?? []).map(o => `${o.field} ${o.direction}`).join(", ");
  const base = `${merged.getExpression().toString()}${orderBy ? ` ORDER BY ${orderBy}` : ""}`.trim();
  const binding: ContinuationTokenBinding = {
    model: modelIdentifier(model),
    query: base,
    user: context.getCurrentUserId() || "anonymous"
  };
  let offset = client.getOffset();
  if (offset) {
    offset = await unsealContinuationToken(offset, binding);
  }
  // Started before the first page: the latency is the longest of the two, not their sum
  const counting = options?.count ? countClientQuery(model, prepared, context) : undefined;
  // A failing page must not leave a failing count unhandled: its error is raised when it is awaited
  counting?.catch(() => {});
  /**
   * Count
   * @param count - the LIMIT
   * @param token - the store OFFSET
   * @returns the query to send to the store
   */
  const page = (count: number, token?: string) =>
    new QueryValidator(base).merge(`LIMIT ${count}${token ? ` OFFSET ${JSON.stringify(token)}` : ""}`).toString();
  const budget = Math.min(Math.max(limit * SCAN_FACTOR, MIN_SCANNED_ROWS), MAX_SCANNED_ROWS);
  const results: T[] = [];
  let scanned = 0;
  let pages = 1;
  // Shared by the pages: a store reading many items for a few rows does not start again with each refill
  const scan = new ScanBudget();
  const runPage = (count: number, from?: string, within: ScanBudget = scan) =>
    runWithScanBudget(within, () => runWithQueryBudget(context, () => model.query(page(count, from)) as Promise<any>));
  // Each row is checked with the queried class and, for a subclass row, its own class too
  const check = (rows: any[]) =>
    Promise.all(rows.map(row => isModelActionAllowed(row, context, "get", model, "query")));
  let from = offset;
  let res = await runPage(limit, from);
  let read = 0;
  let token: string | undefined;
  while (true) {
    let rows = res.results ?? [];
    let readable = await check(rows);
    const missing = limit - results.length;
    if (readable.filter(Boolean).length > missing) {
      // Asked for more than the rows missing: again, up to the one filling the page, where its token starts
      let found = 0;
      const last = readable.findIndex(allowed => allowed && ++found === missing);
      res = await runPage(last + 1, from, new ScanBudget());
      rows = res.results;
      readable = await check(rows);
    }
    scanned += rows.length;
    results.push(...rows.filter((_r: any, i: number) => readable[i]));
    token = res.continuationToken;
    if (!token || results.length >= limit) {
      // Store exhausted, or page full
      break;
    }
    // A page can be empty because the store dropped everything it read
    const progressed = rows.length > 0 || scan.used > read;
    read = scan.used;
    // Without results it reads on to where the same query matching nothing ends, within the same budget: a token given
    // before would tell that rows were refused
    const most = results.length ? budget : scan.limits.maxItems;
    if (scan.exhausted || !progressed || (scanned > 0 && (scanned >= most || pages >= MAX_REFILL_PAGES))) {
      token = results.length || progressed ? token : undefined;
      break;
    }
    // Refill: continue after the last scanned row, with only the rows still missing, or larger and larger pages while
    // every row is refused
    pages++;
    from = token;
    const count = results.length ? limit - results.length : Math.min(Math.max(limit, scanned), MAX_QUERY_LIMIT);
    res = await runPage(Math.min(count, most - scanned), from);
  }
  const total = await counting;
  const fields = client.getQuery().fields;
  // The public form is built as the caller: a model can hide fields per caller in toDTO()
  const project = async (paths: string[]): Promise<T[]> => {
    const rows: any[] = await runWithContext(context as any, () => toOperationOutputAsync(results));
    return rows.map(row => projectFields(row, paths) as T);
  };
  return {
    results: fields === undefined ? results : await project([...primaryKeyFields(model), ...fields]),
    continuationToken: token ? await sealContinuationToken(String(token), binding) : undefined,
    ...(total ? { total } : {})
  };
}

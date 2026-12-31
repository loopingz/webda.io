import {
  CoreModel,
  hasAsyncDTO,
  modelDTO,
  runWithContext,
  serverOnlySchemas,
  useModelMetadata,
  type WebContext
} from "@webda/core";
import {
  defaultFieldResolver,
  getNamedType,
  getNullableType,
  isListType,
  isObjectType,
  type GraphQLField,
  type GraphQLFieldConfig,
  type GraphQLOutputType,
  type GraphQLSchema
} from "graphql";
import { operationError } from "./mutations.js";
import { publicCopyAsync } from "./operations.js";
import { AnyScalarType } from "./types/any.js";

/**
 * Public form of the objects being resolved, by the path of the object: a path belongs to one object of one
 * execution, so to one caller
 */
const publicForms = new WeakMap<object, any>();

/**
 * Whether what a client receives of an object is not the object itself: its class, or a parent one, overrides
 * `toDTO()` or `toJSON()`, has a `toDTOAsync()`, or holds a `@serverOnly` attribute at any depth
 * @param object - an object, or the prototype of a model
 * @returns true when the object must not be read directly
 */
export function hidesAttributes(object: any): boolean {
  if (typeof object?.toDTO !== "function") {
    return false;
  }
  return overridesPublicForm(object) || serverOnlySchemas(object.constructor).length > 0;
}

/**
 * Whether a class decides itself of the public form of its objects
 * @param object - a model, or the prototype of a model
 * @returns true when its class, or a parent one, overrides `toDTO()` or `toJSON()`, or has a `toDTOAsync()`
 */
function overridesPublicForm(object: any): boolean {
  return (
    hasAsyncDTO(object) || object.toDTO !== CoreModel.prototype.toDTO || object.toJSON !== CoreModel.prototype.toJSON
  );
}

/**
 * Public form of an object, the one the other transports send: its `toDTOAsync()` or its `toDTO()`, run as the
 * caller, once per object of the answer
 * @param object - the model instance
 * @param context - the caller context
 * @param path - the path of the object in the answer
 * @returns the public form, or the promise of it for a model that has a `toDTOAsync()`
 * @throws GraphQLError when it throws or rejects, an unexpected error without its details
 */
function publicForm(object: any, context: WebContext, path: object): any {
  if (!publicForms.has(path)) {
    const dto = asCaller(context, () => modelDTO(object));
    publicForms.set(
      path,
      typeof dto?.then === "function"
        ? dto.then(
            (value: any) => value ?? {},
            (err: any) => {
              throw operationError(err);
            }
          )
        : (dto ?? {})
    );
  }
  return publicForms.get(path);
}

/**
 * Make a field of a model type read the public form of the object: an attribute that `toDTO()` removes is null, one
 * that it changes has the changed value. An object that hides nothing is read directly
 * @param config - the field config
 * @param relation - the attribute of a relation: its resolver needs the relation object, which `toDTO()` replaces by
 * its key
 * @returns the field config
 */
export function publicField(
  config: GraphQLFieldConfig<any, any>,
  relation: string | undefined
): GraphQLFieldConfig<any, any> {
  const resolve = config.resolve ?? defaultFieldResolver;
  return {
    ...config,
    resolve: (source, args, context, info) => {
      // The default public form only removes `@serverOnly` attributes: they are no relation field
      if (!hidesAttributes(source) || (relation !== undefined && !overridesPublicForm(source))) {
        return resolve(source, args, context, info);
      }
      const read = (dto: any) => {
        if (relation === undefined) {
          return resolve(dto, args, context, info);
        }
        if (JSON.stringify(dto[relation]) === JSON.stringify(source[relation])) {
          return resolve(source, args, context, info);
        }
        const value = dto[relation] ?? null;
        return value === null ? null : resolve({ [relation]: value }, args, context, info);
      };
      const dto = publicForm(source, context, info.path.prev!);
      return typeof dto.then === "function" ? dto.then(read) : read(dto);
    }
  };
}

/**
 * Build a value sent to a client, as the caller
 * @param context - the caller context
 * @param build - builds the value
 * @returns the value
 * @throws GraphQLError when it cannot be built, an unexpected error without its details
 */
function asCaller<T>(context: WebContext, build: () => T): T {
  try {
    return runWithContext(context, build);
  } catch (err) {
    throw operationError(err);
  }
}

/**
 * The JSON form of a value of the `Object` scalar, every model in it as its `toDTO()`
 *
 * The scalar passes its value through, so what is not converted here is sent as it is stored: promises are awaited at
 * any depth, and the objects that are not plain are read like `JSON.stringify()` does.
 *
 * Call it within the context of the caller.
 * @param value - the value
 * @param parents - the objects holding it
 * @param encoded - whether the value is the result of `toJSON()`, which is only called once
 * @returns the value to send
 * @throws TypeError for a value that cannot be read as JSON: a circular one, a stream
 */
async function publicValue(value: any, parents: object[] = [], encoded: boolean = false): Promise<any> {
  // Not JSON; a `toJSON` copied with its object would be called again when the answer is written
  if (typeof value === "function") {
    return undefined;
  }
  if (!value || typeof value !== "object" || value instanceof Date || Buffer.isBuffer(value)) {
    return value;
  }
  if (typeof value.then === "function") {
    return publicValue(await value, parents, encoded);
  }
  if (typeof value.toDTO === "function") {
    return modelDTO(value);
  }
  if (!encoded && typeof value.toJSON === "function") {
    return publicValue(value.toJSON(""), parents, true);
  }
  if (parents.includes(value) || typeof value[Symbol.asyncIterator] === "function") {
    throw new TypeError("The value of an Object field is circular or holds a stream");
  }
  const path = [...parents, value];
  if (Array.isArray(value)) {
    return Promise.all(value.map(item => publicValue(item, path)));
  }
  return Object.fromEntries(
    await Promise.all(Object.entries(value).map(async ([key, item]) => [key, await publicValue(item, path)]))
  );
}

/**
 * Convert what a field of the `Object` scalar, or of a list of it, resolves to. The items of a list are converted one
 * by one: one that fails does not fail the others
 * @param result - the value, or its promise
 * @param type - the type of the field
 * @param context - the caller context
 * @returns the value to send
 * @throws GraphQLError when it cannot be converted, an unexpected error without its details
 */
async function publicResult(result: any, type: GraphQLOutputType, context: WebContext): Promise<any> {
  const value = await result;
  const list = getNullableType(type);
  if (!isListType(list)) {
    try {
      return await runWithContext(context, () => publicValue(value));
    } catch (err) {
      throw operationError(err);
    }
  }
  if (typeof value?.[Symbol.asyncIterator] === "function") {
    return publicItems(value, list.ofType, context);
  }
  // Anything else is refused by GraphQL, a string included
  return typeof value === "object" && typeof value?.[Symbol.iterator] === "function"
    ? Array.from(value, item => publicResult(item, list.ofType, context))
    : value;
}

/**
 * Convert the items of a list as they are produced
 * @param items - the items
 * @param type - the type of an item
 * @param context - the caller context
 * @yields the items to send
 */
async function* publicItems(
  items: AsyncIterable<unknown>,
  type: GraphQLOutputType,
  context: WebContext
): AsyncGenerator<unknown> {
  for await (const item of items) {
    yield publicResult(item, type, context);
  }
}

/**
 * Fields already converted: a type shared by two schemas is not converted twice
 */
const converted = new WeakSet<GraphQLField<any, any>>();

/**
 * Make every field of the `Object` scalar send the models of its value in their public form, built as the caller
 *
 * The scalar passes its value through and does not know the caller. It is done on the schema, so a field added by
 * another service is covered too.
 * @param schema - the schema
 * @returns the schema
 */
export function convertObjectFields(schema: GraphQLSchema): GraphQLSchema {
  for (const type of Object.values(schema.getTypeMap()).filter(isObjectType)) {
    for (const field of Object.values(type.getFields())) {
      if (getNamedType(field.type) !== AnyScalarType || converted.has(field)) {
        continue;
      }
      converted.add(field);
      const resolve = field.resolve ?? defaultFieldResolver;
      /**
       * The resolver of the field, its value converted
       * @param source - the parent value
       * @param args - the arguments
       * @param context - the caller context
       * @param info - the field being resolved
       * @returns the value to send
       */
      field.resolve = async function convertedResolve(source, args, context, info) {
        return publicResult(resolve(source, args, context, info), field.type, context);
      };
    }
  }
  return schema;
}

/**
 * The classes the objects of a model may be of
 * @param model - the model class
 * @returns the model and its subclasses
 */
function classesOf(model: any): any[] {
  return [model, ...(useModelMetadata(model)?.Subclasses ?? []).flatMap(classesOf)];
}

/** What a repository event may hold as raw data: the object before and after a write, and the write itself */
const RAW_KEYS = ["object", "previous", "patch", "partial_update"];

/**
 * The attributes a client may know of: those of the `Output` schema of the classes
 * @param classes - the model classes
 * @returns the attribute names
 */
function declaredAttributes(classes: any[]): Set<string> {
  return new Set(classes.flatMap(type => Object.keys(useModelMetadata(type)?.Schemas?.Output?.properties ?? {})));
}

/**
 * Raw data of a model without its `@serverOnly` attributes, at any depth
 * @param data - the data
 * @param model - the model class, without `toDTO()` nor `toJSON()` of its own
 * @returns the default public form of an object holding this data
 */
function withoutServerOnly(data: object, model: any): object {
  return Object.create(model.prototype, Object.getOwnPropertyDescriptors(data)).toDTO();
}

/**
 * A repository event as a subscriber may see it: the models in it as their DTO
 *
 * No `toDTO()` applies to the raw data of a write. When the objects of the model may hide attributes, `object`,
 * `previous` and `patch` are sent with the attributes the model declares only (a write may name an attribute by its
 * path, `"password.hash"`), without the `@serverOnly` ones, or left out when a class overrides `toDTO()` or
 * `toJSON()`: what it would hide is unknown. `partial_update`, which names attributes and conditions, is
 * always left out.
 * @param evt - the event
 * @param model - the model class
 * @param context - the subscriber context
 * @returns the payload to send
 */
export async function publicEvent(evt: any, model: any, context: WebContext): Promise<unknown> {
  const isModel = (value: any) => typeof value?.toDTO === "function";
  const classes = [...classesOf(model), ...(isModel(evt.object) ? [evt.object.constructor] : [])];
  if (!classes.some(type => hidesAttributes(type.prototype))) {
    return publicCopyAsync(evt, context);
  }
  const overridden = classes.some(type => overridesPublicForm(type.prototype));
  const declared = declaredAttributes(classes);
  const payload: Record<string, unknown> = {};
  for (const [key, value] of Object.entries<any>(evt)) {
    if (!RAW_KEYS.includes(key) || isModel(value)) {
      payload[key] = value;
    } else if (!overridden && key !== "partial_update" && value && typeof value === "object") {
      const known = Object.fromEntries(Object.entries(value).filter(([name]) => declared.has(name)));
      payload[key] = classes.reduce(withoutServerOnly, known);
    }
  }
  return publicCopyAsync(payload, context);
}

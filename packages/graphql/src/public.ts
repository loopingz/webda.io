import {
  CoreModel,
  getServerOnlySchema,
  runWithContext,
  toOperationOutput,
  useModelMetadata,
  type WebContext
} from "@webda/core";
import {
  defaultFieldResolver,
  getNamedType,
  isObjectType,
  type GraphQLField,
  type GraphQLFieldConfig,
  type GraphQLSchema
} from "graphql";
import { operationError } from "./mutations.js";
import { publicCopy } from "./operations.js";
import { AnyScalarType } from "./types/any.js";

/**
 * Public form of the objects being resolved, by the path of the object: a path belongs to one object of one
 * execution, so to one caller
 */
const publicForms = new WeakMap<object, any>();

/**
 * Whether what a client receives of an object is not the object itself: its class, or a parent one, overrides
 * `toDTO()` or `toJSON()`, or holds a `@serverOnly` attribute at any depth
 * @param object - an object, or the prototype of a model
 * @returns true when the object must not be read directly
 */
export function hidesAttributes(object: any): boolean {
  if (typeof object?.toDTO !== "function") {
    return false;
  }
  return overridesPublicForm(object) || getServerOnlySchema(object.constructor) !== undefined;
}

/**
 * Whether a class decides itself of the public form of its objects
 * @param object - a model, or the prototype of a model
 * @returns true when its class, or a parent one, overrides `toDTO()` or `toJSON()`
 */
function overridesPublicForm(object: any): boolean {
  return object.toDTO !== CoreModel.prototype.toDTO || object.toJSON !== CoreModel.prototype.toJSON;
}

/**
 * Public form of an object, the one the other transports send: its `toDTO()`, run as the caller, once per object of
 * the answer
 * @param object - the model instance
 * @param context - the caller context
 * @param path - the path of the object in the answer
 * @returns the public form
 * @throws GraphQLError when `toDTO()` throws, an unexpected error without its details
 */
function publicForm(object: any, context: WebContext, path: object): any {
  if (!publicForms.has(path)) {
    publicForms.set(path, asCaller(context, () => object.toDTO()) ?? {});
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
      const dto = publicForm(source, context, info.path.prev!);
      if (relation === undefined) {
        return resolve(dto, args, context, info);
      }
      if (JSON.stringify(dto[relation]) === JSON.stringify(source[relation])) {
        return resolve(source, args, context, info);
      }
      const value = dto[relation] ?? null;
      return value === null ? null : resolve({ [relation]: value }, args, context, info);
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
        const value = await resolve(source, args, context, info);
        return asCaller(context, () => toOperationOutput(value));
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
 * `previous` and `patch` are sent without their `@serverOnly` attributes, or left out when a class overrides
 * `toDTO()` or `toJSON()`: what it would hide is unknown. `partial_update`, which names attributes and conditions, is
 * always left out.
 * @param evt - the event
 * @param model - the model class
 * @param context - the subscriber context
 * @returns the payload to send
 */
export function publicEvent(evt: any, model: any, context: WebContext): unknown {
  const isModel = (value: any) => typeof value?.toDTO === "function";
  const classes = [...classesOf(model), ...(isModel(evt.object) ? [evt.object.constructor] : [])];
  if (!classes.some(type => hidesAttributes(type.prototype))) {
    return publicCopy(evt, context);
  }
  const overridden = classes.some(type => overridesPublicForm(type.prototype));
  const payload: Record<string, unknown> = {};
  for (const [key, value] of Object.entries<any>(evt)) {
    if (!RAW_KEYS.includes(key) || isModel(value)) {
      payload[key] = value;
    } else if (!overridden && key !== "partial_update" && value && typeof value === "object") {
      payload[key] = classes.reduce(withoutServerOnly, value);
    }
  }
  return publicCopy(payload, context);
}

import { CoreModel, getServerOnlySchema, runWithContext, useModelMetadata, type WebContext } from "@webda/core";
import { defaultFieldResolver, type GraphQLFieldConfig } from "graphql";
import { publicCopy } from "./operations.js";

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
 */
function publicForm(object: any, context: WebContext, path: object): any {
  if (!publicForms.has(path)) {
    publicForms.set(path, runWithContext(context, () => object.toDTO()) ?? {});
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
 * Whether the objects of a model, those of its subclasses included, may hide attributes
 * @param model - the model class
 * @returns true when one of the classes does
 */
function modelHidesAttributes(model: any): boolean {
  return hidesAttributes(model.prototype) || (useModelMetadata(model)?.Subclasses ?? []).some(modelHidesAttributes);
}

/**
 * A repository event as a subscriber may see it
 *
 * The raw data of a write (`patch`, `partial_update`, a plain `object`) is not a model: no `toDTO()` filters it, so it
 * is left out when the objects of the model may hide attributes.
 * @param evt - the event
 * @param model - the model class
 * @param context - the subscriber context
 * @returns the payload to send
 */
export function publicEvent(evt: any, model: any, context: WebContext): unknown {
  if (modelHidesAttributes(model) || hidesAttributes(evt.object)) {
    const { patch: _patch, partial_update: _partialUpdate, object, ...payload } = evt;
    evt = typeof object?.toDTO === "function" ? { ...payload, object } : payload;
  }
  return publicCopy(evt, context);
}

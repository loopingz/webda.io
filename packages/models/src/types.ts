import { Attributes, FilterAttributes, Merge } from "@webda/utils";

/** Any function signature. */
type AnyMethod = (...args: any[]) => any;

/**
 * Extract only data properties from T, filtering out symbol keys and methods.
 */
type HelperProperties<T> = {
  [K in keyof T as K extends symbol ? never : T[K] extends AnyMethod ? never : K]: T[K];
};

/**
 * Default helper shape for a model.
 *
 * Filters out functions and symbol keys, leaving only data properties.
 */
export type DefaultHelper<T extends object> = HelperProperties<T>;
//  Pick<HelperProperties<T>, FilterOutAttributes<HelperProperties<T>, Date>> & {
//   [K in keyof T as T[K] extends Date ? K : never]: string | number | Date;
// };

/**
 * Allow passing objects with values that can be deserialized into the original type.
 */
export type Helpers<T extends object> = DefaultHelper<T>;

/**
 * Proxy type for models that will define getters/setters for any properties that have
 * more than one possible type (like Date which can be a string, number or Date)
 *
 * Will need to use dynamic module and type to generate the ProxyInterface at build time
 * Goal is to use a 'webda.d.ts' file that will be generated at build time and use a @webda/types module
 * for virtual import
 *
 * for now we just return the original type
 */
/**
 * Proxy helper type for models.
 *
 * Intended to expose properties with multiple input forms (e.g. `Date | string | number`).
 * Currently returns the original type.
 */
export type ProxiedHelpers<T extends object> = T;
/**
 * Define Webda fields on a class
 *
 *  - Requires to have the .webda/module.d.ts file in your tsconfig "types" array
 *  - Webda will automatically pick up the fields defined here for serialization, deserialization, validation, etc.
 *
 * @returns The same class constructor, unchanged.
 */
export function WebdaFieldsMixIn<T extends object>(clazz: { new (...args: any[]): T }): { new (...args: any[]): T } {
  return clazz;
}
/**
 * Parameters accepted by `Model.load`, combining model properties and helper overrides.
 */
export type LoadParameters<Model extends object, Helpers extends object = DefaultHelper<Model>> = Partial<
  Merge<Model, Helpers>
>;

/**
 * JSON-friendly view of a type.
 *
 * If the object has `toJSON()`, use its return type; otherwise, fallback to
 * attributes-only object or the original type.
 */
export type JSONed<T> = T extends { toJSON: () => any }
  ? ReturnType<T["toJSON"]>
  : T extends Array<any>
    ? T // TODO Recursive check for elements
    : T extends object
      ? Pick<T, Extract<Attributes<T>, string>>
      : T;

/** The attributes of an object that are sent: named by a string, and not a method */
type DataKey<T, K extends keyof T> = K extends string ? (T[K] extends Function ? never : K) : never;
/**
 * DTO representation of a type: what its `toDTOAsync()` resolves to if it has one, or what its `toDTO()` returns.
 */
export type DTO<T> = T extends { toDTOAsync: () => infer R }
  ? Awaited<R>
  : T extends { toDTO: () => infer R }
    ? R
    : SelfDTO<T>;
/**
 * What the default `toDTO()` gives for a value. For an object: its attributes, each in its public form, without its
 * methods and without the attributes named by a symbol. Its own `toDTO()` is not read: {@link DTO} does.
 */
export type SelfDTO<T> = T extends bigint | Date | RegExp
  ? string
  : T extends Array<infer U>
    ? Array<DTOValue<U>>
    : T extends Map<string, infer MV>
      ? Record<string, DTOValue<MV>>
      : T extends Set<infer US>
        ? Array<DTOValue<US>>
        : T extends object
          ? { [K in keyof T as DataKey<T, K>]: DTOValue<T[K]> }
          : T;
/**
 * The public form of a value held by an object: a model is replaced by its own DTO, a link or a behavior by what its
 * `toJSON()` returns, a date by a string
 */
type DTOValue<T> = T extends { toDTOAsync: () => infer R }
  ? Awaited<R>
  : T extends { toDTO: () => infer R }
    ? R
    : T extends Date
      ? string
      : T extends { toJSON: () => infer R }
        ? R
        : SelfDTO<T>;
/**
 * Serialized representation of a type, respecting `toJSON()` if available.
 */
export type Serialized<T> = T extends { toJSON: () => infer R } ? R : SelfSerialized<T>;
/**
 * Deep serialization of objects into JSON-compatible shapes.
 */
export type SelfSerialized<T> = T extends bigint | RegExp
  ? string
  : T extends Array<infer U>
    ? Array<Serialized<U>>
    : T extends Map<string, infer MV>
      ? Record<string, Serialized<MV>>
      : T extends Set<infer US>
        ? Array<Serialized<US>>
        : T extends object
          ? { [K in keyof T as DataKey<T, K>]: Serialized<T[K]> }
          : T;
/**
 * JSON-safe mapping of a model's attributes.
 */
export type SelfJSONed<T extends object> = {
  [K in Extract<Attributes<T>, string>]: JSONed<T[K]>;
};

/**
 * Partial JSON-safe patch payload for a model, preserving known keys on polymorphic `this`.
 */
export type ModelPatch<T extends object> = {
  [K in keyof T as T[K] extends Function ? never : K extends string ? K : never]?: JSONed<T[K]>;
};

/**
 * Map of custom deserializers per attribute.
 */
export type Deserializers<T extends { load: (data: T) => any }> = {
  [K in Attributes<T>]?: (v: any) => T[K];
};

/**
 * Return all properties of a type that are not functions.
 */
type PropertyNames<T extends object> = {
  [K in keyof T]: T[K] extends Function ? never : K;
}[keyof T];
/**
 * Return dot-notated paths for non-function properties, recursing into sub-objects.
 *
 * If Filter type is specified, only returns paths where the property type extends Filter.
 *
 * Example: { a: { b: string } } -> "a" | "a.b"
 * Example with Filter=string: { a: string, b: { c: string, d: number } } -> "a" | "b.c"
 */
export type PropertyPaths<T extends object, Filter = never> = [Filter] extends [never]
  ? _NonFunctionPropertyPaths<T>
  : _FilteredPropertyPaths<T, Filter>;
/** JavaScript primitive types. */
type Primitive = string | number | boolean | bigint | symbol | null | undefined;
/**
 * A reference to another object, as a link is: it is stored as the key of its target, so the paths stop at it
 *
 * Without it the model a hydrated link holds (`loaded`) would be followed, endlessly when a model links to itself.
 */
type Reference = { getPrimaryKey(): any; get(...args: any[]): Promise<any> };
/** Recursively builds dot-notated paths for non-function properties. */
type _NonFunctionPropertyPaths<T> = {
  [K in Extract<keyof T, string>]: T[K] extends Function
    ? never
    : T[K] extends Primitive | Date | RegExp | Reference
      ? K
      : T[K] extends Array<any> | Map<any, any> | Set<any>
        ? K
        : T[K] extends object
          ? K | `${K}.${_NonFunctionPropertyPaths<T[K]>}`
          : K;
}[Extract<keyof T, string>];
/** Recursively builds dot-notated paths for properties whose type extends Filter. */
type _FilteredPropertyPaths<T, Filter> = {
  [K in Extract<keyof T, string>]: T[K] extends Function
    ? never
    : | (T[K] extends Filter ? K : never)
      | (T[K] extends Reference ? never : T[K] extends object ? `${K}.${_FilteredPropertyPaths<T[K], Filter>}` : never);
}[Extract<keyof T, string>];
/**
 * Return dot-notated paths for non-function properties, recursing into sub-objects.
 *
 * Example: { a: { b: number }, c: number } -> "a.b" | "c"
 */
export type NumericPropertyPaths<T extends object> = PropertyPaths<T, number>;

/** Resolve the type at a dot-notated path K in T. */
type _PropertyPathType<T, K extends string> = K extends `${infer Head}.${infer Tail}`
  ? Head extends keyof T
    ? _PropertyPathType<T[Head], Tail>
    : never
  : K extends keyof T
    ? T[K]
    : never;

/**
 * Get the type of the property at the given dot-notation path K in T.
 * e.g. PropertyPathType<{ a: { b: number } }, "a.b"> → number
 */
export type PropertyPathType<T extends object, K extends PropertyPaths<T>> = _PropertyPathType<T, K>;

/**
 * The values of a patch that are named by a nested path: `{ "settings.theme": "dark" }`
 *
 * A path writes the value it names and nothing around it. Its last key is removed when the value is `undefined`.
 */
export type PathPatch<T extends object> = {
  [K in Extract<PropertyPaths<T>, `${string}.${string}`>]?: PropertyPathType<T, K> | JSONed<PropertyPathType<T, K>>;
};

/** The value a key or a nested path of a patch names, read through the constraint of a polymorphic `this` */
type SelfPatchValue<T, K> = K extends `${infer Head}.${infer Tail}`
  ? SelfPatchValue<T[Head & keyof T], Tail>
  : T[K & keyof T];

/**
 * A patch a model gives to itself from one of its methods: `this.patch({ done: true })`
 *
 * Inside a class `this` is polymorphic, and the compiler does not list the attributes of `ModelPatch<this>`. This type
 * checks the literal `D` it is given instead: each of its keys is an attribute or a nested path of the model, with a
 * value of the type of the attribute. A method is not an attribute.
 */
export type SelfPatch<T extends object, D extends object> = {
  [K in keyof D]: D[K] extends Function ? never : SelfPatchValue<T, K> | undefined;
};

/**
 * A patch whose keys are not checked against a model: the nested paths a repository accepts next to the attributes
 */
export type AnyPathPatch = { [path: `${string}.${string}`]: unknown };

/** The methods that a model read from its repository does not have: it is written through its editable form */
type WriteMethods = "save" | "load" | "setPrimaryKey" | "forUpdate";

/**
 * A model as it is read from its repository: its attributes cannot be assigned and it has no `save()`
 *
 * `forUpdate()` gives the editable form of the same object. Only the attributes of the model itself are read-only:
 * an object or a list it holds can still be changed, but nothing records it before `forUpdate()` is called.
 */
export type ReadOnly<T> = 0 extends 1 & T
  ? any
  : {
      readonly [K in keyof T as K extends WriteMethods | "getPrimaryKey" ? never : K]: T[K];
    } & {
      /**
       * Get the editable form of this object: the same object, with a `save()` that writes what was changed through it
       */
      forUpdate(): T;
    } & (T extends { getPrimaryKey: (...args: any[]) => infer Key }
        ? {
            /**
             * Get the primary key of this object. Declared here: the one of a model only accepts the model itself
             */
            getPrimaryKey(): Key;
          }
        : unknown);

/**
 * Detect whether `T` is `any`.
 */
export type IsAny<T> = 0 extends 1 & NoInfer<T> ? true : false;
/**
 * Determine whether `Key` is optional in `Type`.
 */
export type IsOptionalKeyOf<Type extends object, Key extends keyof Type> =
  IsAny<Type | Key> extends true
    ? never
    : Key extends keyof Type
      ? Type extends Record<Key, Type[Key]>
        ? false
        : true
      : false;
/**
 * Extract optional keys from a type.
 */
export type OptionalKeysOf<Type extends object> = Type extends unknown // For distributing `Type`
  ? keyof { [Key in keyof Type as IsOptionalKeyOf<Type, Key> extends false ? never : Key]: never } & keyof Type // Intersect with `keyof Type` to ensure result of `OptionalKeysOf<Type>` is always assignable to `keyof Type`
  : never; // Should never happen

/** Non-optional, non-function property keys of a type. */
type RequiredAttributes<Type extends object> = Exclude<Exclude<PropertyNames<Type>, OptionalKeysOf<Type>>, undefined>;

/**
 * Extract the parameter type accepted by `Model.load`.
 */
export type PartialModelParameters<T extends { load: (data: any) => any }> = Parameters<T["load"]>[0];
/**
 * Parameters for `Model.load`, with required keys enforced.
 */
export type ModelParameters<T extends { load: (data: any) => any }, K extends keyof T = RequiredAttributes<T>> =
  Required<Pick<PartialModelParameters<T>, K>> | Partial<Omit<PartialModelParameters<T>, K>>;

/**
 * Map type to only numeric properties.
 */
export type OnlyNumbers<T> = {
  [K in keyof T as T[K] extends number ? K : never]: T[K];
};

/**
 * Plain JSON-able object representation of a type.
 */
export type Pojo<T extends object> = {
  [P in Extract<keyof Omit<T, FilterAttributes<T, Function>>, string | number>]: JSONed<T[P]>;
};

/**
 * Extract the parameter type of a `set()` method if present.
 */
type SetMethodParam<T> = T extends { set(value: infer V): any } ? V : never;

/**
 * Coercion rules: widen known types that accept alternate input forms.
 * Mirrors DEFAULT_COERCIONS from @webda/content-mapper.
 */
type Coerce<T> = T extends Date ? string | number | Date : never;

/**
 * Resolve what a property setter accepts.
 *
 * 1. If the type has a set() method → use its parameter type (union with T)
 * 2. If the type is a known coercion target (Date) → widen
 * 3. Otherwise → T unchanged
 */
type SetterOf<T> = [SetMethodParam<T>] extends [never]
  ? [Coerce<T>] extends [never]
    ? T
    : Coerce<T>
  : SetMethodParam<T> | T;

/**
 * What an attribute of type `T` accepts when it is assigned: the key or the object for a link, a string or a number
 * for a date, `T` itself in every case
 */
export type SettableValue<T> = SetterOf<T>;

/**
 * Give an attribute a value that its setter accepts, where TypeScript only knows the type the attribute is read with
 *
 * The compiler of the framework gives each attribute a setter that takes these values, so `post.author = userId`
 * compiles with it. A tool that reads the sources as they are written (an editor without the plugin, `tsc`, a test
 * runner) only sees `author: ModelLink<User>` and refuses the key: write `post.author = settable(userId)`. The value
 * is returned as it is, the setter of the attribute converts it.
 * @param value - a value the attribute accepts
 * @returns the same value, typed as the attribute
 */
export function settable<T>(value: SettableValue<NoInfer<T>>): T {
  return value as T;
}

/**
 * The "setter view" of an object: each data property is mapped
 * to the type it accepts on assignment.
 */
export type Settable<T extends object> = {
  [K in Extract<keyof T, string> as T[K] extends Function ? never : K]: SetterOf<T[K]>;
};

/**
 * Marker interface to opt a class into automatic accessor generation.
 *
 * Classes implementing this interface will have their properties whose types
 * have a `set` method (or are in the coercion registry) transformed into
 * getter/setter pairs — just like model classes.
 *
 * @example
 * ```typescript
 * class MFA implements Accessors {
 *   secret!: SecretString; // SecretString has set(value: string)
 *   // → getter returns SecretString, setter accepts string | SecretString
 * }
 * ```
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface Accessors {}

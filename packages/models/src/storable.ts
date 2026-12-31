import type { FilterAttributes, IsUnion, ReadonlyKeys } from "@webda/utils";
import type { QueryParameters } from "@webda/ql";
import type { ModelRefWithCreate, ModelRelated } from "./relations.js";
import type { JSONed, ReadOnly, Settable } from "./types.js";

/**
 * Define the model primary key
 */
export const WEBDA_PRIMARY_KEY: unique symbol = Symbol("Primary key");
/**
 * REST API and other system may require a string representation of the primary key
 * We concatenate the primary key fields with the separator '_'
 *
 * If one of these fields can contain a _ you can pick a different separator
 */
export const WEBDA_PRIMARY_KEY_SEPARATOR: unique symbol = Symbol("Primary key separator");
/**
 * Define the model plural key
 * We might go back to a JSDoc @WebdaPlural annotation later
 * @default <modelName>s
 */
export const WEBDA_PLURAL: unique symbol = Symbol("Plural definition");
/**
 * Define the model events key
 */
export const WEBDA_EVENTS: unique symbol = Symbol("Events definition");
/**
 * Symbol for internal storage of model properties that require custom getters/setters (e.g. for handling multiple input types like Date).
 */
/**
 * Set on the `toJSON()` that the compiler adds to a model: it is not a stored form the model wrote for itself
 */
export const WEBDA_GENERATED: unique symbol = Symbol.for("webda.generated");

export const WEBDA_STORAGE: unique symbol = Symbol("Storage definition");
/**
 * Key of the type of the default public form of a model, in its type only: no object has it
 *
 * `Model.toDTO()` returns `this[typeof WEBDA_DTO]`. It is read as the attributes of the model in their public form,
 * and an override may return any other object.
 */
export const WEBDA_DTO: unique symbol = Symbol("Default DTO");
/**
 * Raw storage key carried (non-enumerable) by a primary key parsed from a legacy UID
 *
 * A model class may declare `static parseLegacyUID(uid: string): Record<string, any> | undefined` to accept
 * storage keys written under an older key layout (e.g. v3 `"<uid>_<provider>"` idents now keyed
 * `"<providerUid>:<provider>"`). Repositories consult it only when a key does not split into the
 * composite primary key; the parsed key then serializes back to the raw legacy key, so `get`, `exists`
 * and `delete` address the legacy record on every store.
 */
export const WEBDA_LEGACY_UID: unique symbol = Symbol("Legacy UID");

/**
 * Define the events for the model
 */
export type Eventable = {
  [WEBDA_EVENTS]?: any;
};

/**
 * A Storable object is an object that can be stored in a database or anywhere else
 * and can be retrieved later
 *
 * It has a primary key, a toJSON method and an Events object
 *
 */
export interface Storable<T = any, PrimaryKeyProperties extends keyof T = any> extends Eventable {
  /**
   * Define the primary key for your model
   */
  [WEBDA_PRIMARY_KEY]: readonly PrimaryKeyProperties[];
  /**
   * Define the separator to use when concatenating primary key fields (for UUID generation)
   */
  [WEBDA_PRIMARY_KEY_SEPARATOR]?: string;
  /**
   * Define the plural for your model
   */
  [WEBDA_PLURAL]?: string;
  /**
   * Return the primary key
   */
  getPrimaryKey(): IsUnion<PrimaryKeyProperties> extends true ? Pick<T, PrimaryKeyProperties> : T[PrimaryKeyProperties];
  /**
   * Return the string version of the primary key
   */
  getUUID(): string;
  /**
   * Load the serialized version of itself
   */
  load(params: any): this;
}

/**
 * A concrete storable is a storable that has a constructor that can be used to create a new instance
 */
export type ConcreteStorable<T = any, K extends keyof T = any> = Storable<T, K> & (new (arg: any) => any);

/**
 * Constructor interface for Model classes.
 *
 * Provides static methods for CRUD operations, querying, and serialization.
 */
export interface ModelClass<S extends Storable = Storable> {
  new (arg: any): S;
  /**
   * Prototype
   */
  prototype: S;
  /**
   * Perform ref
   */
  ref<T extends ModelClass>(this: T, key: SettablePrimaryKey<InstanceType<T>>): ModelRefWithCreate<InstanceType<T>>;
  /**
   * Perform iterate
   */
  iterate<T extends ModelClass>(
    this: T,
    query: string,
    params?: QueryParameters
  ): AsyncGenerator<ReadOnly<InstanceType<T>>, any, any>;
  /**
   * Create operation
   */
  create<T extends ModelClass>(this: T, data: ConstructorParameters<T>[0], save?: boolean): Promise<InstanceType<T>>;
  /**
   * Query operation
   */
  query<T extends ModelClass>(
    this: T,
    query: string,
    params?: QueryParameters
  ): Promise<{
    results: ReadOnly<InstanceType<T>>[];
    continuationToken?: string;
  }>;
  /**
   * Register serializer
   */
  registerSerializer(overwrite?: boolean, identifier?: string): void;
  /**
   * Get the deserializers
   */
  getDeserializers<T extends ModelClass>(): Partial<Record<keyof InstanceType<T>, (value: any) => any>> | undefined;
}

/**
 * Check if the object is a Model class
 * @param object - the value to check
 * @returns true if it is a ModelClass
 */
export function isModelClass(object: any): object is ModelClass {
  return (
    typeof object === "function" &&
    typeof object.prototype?.getPrimaryKey === "function" &&
    typeof object.getDeserializers === "function"
  );
}

/**
 * All storable need to have a constructor that take an object as argument
 */
export type StorableConstructor<T extends new (arg: any) => any = any> = new (arg: ConstructorParameters<T>[0]) => T;

/** Extract the first parameter type of a `set` method, if present. */
type FirstSetArg<X> = X extends { set: (...args: infer A) => any } ? A[0] : never;

/** Resolve the accepted value type for an attribute: uses `set` arg if available, otherwise `JSONed<X> | X`. */
type AttributeValue<X> = X extends { set: Function } ? FirstSetArg<X> : JSONed<X> | X;

/** Keys where the `set` method's first arg is optional or includes undefined. */
type OptionalArgKeys<T extends Storable> = {
  [P in StorableAttributes<T>]-?: T[P] extends { set: any } ? (undefined extends FirstSetArg<T[P]> ? P : never) : never;
}[StorableAttributes<T>];

/** Keys whose `set` arg is required (complement of OptionalArgKeys). */
type RequiredArgKeys<T extends Storable> = Exclude<StorableAttributes<T>, OptionalArgKeys<T>>;

/**
 * Build the argument type for creating/updating a Storable.
 *
 * Properties with a required `set` arg are required; those with an optional `set` arg are optional.
 */
export type AttributesArgument<T extends Storable> = {
  [P in Extract<RequiredArgKeys<T>, string | number>]: AttributeValue<T[P]>;
} & {
  [P in Extract<OptionalArgKeys<T>, string | number>]?: AttributeValue<T[P]>;
};

// export type AttributesArgument<T extends Storable> = {
//   [P in StorableAttributes<T>]: T[P] extends { set: Function } ? FunctionArgs<T[P]["set"]>[0] : JSONed<T[P]> | T[P];
// };

/**
 * Resolve the primary key type: if T is a union of keys, returns `Pick<K, T>`;
 * if T is a single key, returns `K[T]` directly.
 */
export type PK<K, T extends keyof K> = IsUnion<T> extends true ? Pick<K, T> : K[T];

/**
 * Get the primary key type of the object
 *
 * The main difference with the PrimaryKey<T> type is that if the primary key is a not union type, it will
 * be returned as a single type, otherwise it will be returned as a Pick type
 *
 * The PrimaryKey<T> will always return a Pick type
 */
export type PrimaryKeyType<T extends Storable<any, any>> = PK<T, T[typeof WEBDA_PRIMARY_KEY][number]> & {
  toString(): string;
};

/**
 * A widened version of PrimaryKeyType that accepts setter-compatible values.
 *
 * For composite keys (objects), applies Settable to widen properties that have
 * a `set()` method (e.g. ModelLink accepts string).
 * For single keys (string/number), returns the type as-is.
 */
export type SettablePrimaryKey<T extends Storable<any, any>> =
  PrimaryKeyType<T> extends object ? Settable<PrimaryKeyType<T>> | PrimaryKeyType<T> : PrimaryKeyType<T>;
/**
 * Get the primary key of the object
 *
 * The main difference with the PrimaryKeyType<T> type is that it will always return a Pick type
 *
 * The PrimaryKeyType<T> will return a Pick type only if the primary key is a union type
 */
export type PrimaryKey<T extends Storable<any, any>> = Pick<T, T[typeof WEBDA_PRIMARY_KEY][number]> & {
  toString(): string;
};
/**
 * Get the primary key attributes of the object
 */
export type PrimaryKeyAttributes<T extends Storable<any, any>> = keyof PrimaryKey<T>;

/**
 * Compare two primary keys for equality
 * @param a - the first primary key or storable
 * @param b - the second primary key or storable
 * @returns true if the keys are equal
 */
export function PrimaryKeyEquals(a: PrimaryKeyType<any> | Storable, b: PrimaryKeyType<any> | Storable): boolean {
  if (isStorable(a)) {
    a = a.getPrimaryKey();
  }
  if (isStorable(b)) {
    b = b.getPrimaryKey();
  }
  if (a instanceof Object && b instanceof Object) {
    return (
      a.constructor === b.constructor &&
      Object.keys(a)
        .filter(k => typeof a[k] !== "function")
        .every(key => a[key] === b[key])
    );
  }
  return a === b;
}

/**
 * Check if the object is a Storable object
 * @param object - the value to check
 * @returns true if it is a Storable
 */
export function isStorable<T = any>(object: any): object is Storable<T> {
  return typeof object.getPrimaryKey === "function" && Array.isArray(object[WEBDA_PRIMARY_KEY]);
}

//export type ReadonlyKeys<T> = { [P in keyof T]: "readonly" extends keyof T[P] ? P : never }[keyof T];

/** Remove symbol-keyed properties from a type. */
type ExcludeSymbols<T> = {
  [P in keyof T as P extends symbol ? never : P]: T[P];
};
/**
 * Get the model attributes without the internal properties
 *
 * Used for the create method
 */
export type StorableAttributes<T extends Storable, U = any> = FilterAttributes<
  Omit<
    ExcludeSymbols<T>,
    | FilterAttributes<T, Function>
    | FilterAttributes<T, ModelRelated<any, any, any>>
    | ReadonlyKeys<T>
    | Extract<keyof T, symbol>
  >,
  U
>;

/**
 * Get the model attributes without the primary key properties
 *
 * Used for the update method
 */
export type UpdatableAttributes<T extends Storable, U = any> = Exclude<
  StorableAttributes<T, U>,
  PrimaryKeyAttributes<T> | ReadonlyKeys<T>
>;

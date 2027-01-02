import { WebdaError } from "@webda/core";
import type { JSONSchema7 } from "json-schema";
import { decodeName, UPDATE_MASK_NUMBER } from "./proto-generator.js";

/** The part of a field descriptor of `@grpc/proto-loader` the conversion uses */
interface FieldType {
  /** Name */
  name: string;
  /** Number */
  number: number;
  /** `LABEL_REPEATED` for a list */
  label: string;
  /** `TYPE_MESSAGE`, `TYPE_INT64`... */
  type: string;
  /** Name of the message type, as the proto file writes it */
  typeName: string;
}

/** The part of a message descriptor the conversion uses */
export interface MessageType {
  /** Fields */
  field: FieldType[];
  /** Message types declared in this one: the entries of its `map` fields */
  nestedType?: { name: string }[];
}

/** Finds a message type by the name a field gives */
export type TypeResolver = (typeName: string) => MessageType | undefined;

const STRUCT = "google.protobuf.Struct";
const FIELD_MASK = "google.protobuf.FieldMask";

/** Decoded as strings, as they may not fit in a number */
const LONG_TYPES = ["TYPE_INT64", "TYPE_UINT64", "TYPE_SINT64", "TYPE_FIXED64", "TYPE_SFIXED64"];

/**
 * The JSON value of a `google.protobuf.Value`
 * @param value - decoded message
 * @returns the value; null for a message without a value
 */
function fromValue(value: any): unknown {
  if (value.structValue) return fromStruct(value.structValue);
  if (value.listValue) return (value.listValue.values ?? []).map(fromValue);
  return value.stringValue ?? value.numberValue ?? value.boolValue ?? null;
}

/**
 * The JSON object of a `google.protobuf.Struct`
 * @param struct - decoded message
 * @returns the object
 */
function fromStruct(struct: any): Record<string, unknown> {
  return Object.fromEntries(Object.entries(struct.fields ?? {}).map(([key, value]) => [key, fromValue(value)]));
}

/**
 * The `google.protobuf.Value` of a JSON value
 * @param value - the value
 * @returns the message
 */
function toValue(value: unknown): Record<string, unknown> {
  switch (typeof value) {
    case "string":
      return { stringValue: value };
    case "number":
      return { numberValue: value };
    case "boolean":
      return { boolValue: value };
  }
  if (Array.isArray(value)) return { listValue: { values: value.map(toValue) } };
  return value ? { structValue: toStruct(value) } : { nullValue: 0 };
}

/**
 * The `google.protobuf.Struct` of a JSON object
 * @param value - the object
 * @returns the message
 */
function toStruct(value: object): Record<string, unknown> {
  return {
    fields: Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .map(([key, item]) => [key, toValue(item)])
    )
  };
}

/**
 * Whether a value is an object, not a list
 * @param value - the value
 * @returns true for an object
 */
function isObject(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Follow the local reference of a schema
 * @param schema - the schema
 * @param root - the schema that has the definitions
 * @returns the schema it stands for
 */
function resolveSchema(schema: any, root: any): any {
  const name = /^#\/definitions\/(.+)$/.exec(schema?.$ref)?.[1];
  return name ? (root.definitions?.[name] ?? root.definitions?.[decodeName(name)]) : schema;
}

/**
 * Whether a schema takes a number
 * @param schema - the schema
 * @returns true when it does
 */
function isNumeric(schema: any): boolean {
  return ["number", "integer"].includes(schema?.type) || !!(schema?.anyOf ?? schema?.oneOf)?.some(isNumeric);
}

/**
 * The number of a 64-bit integer
 * @param value - its digits
 * @param name - the name of the field
 * @returns the number
 * @throws Error when no number has this exact value
 */
function toSafeNumber(value: string, name: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number))
    throw new WebdaError.CodeError("GRPC_ERROR", `${name}: ${value} is too large to be stored exactly`);
  return number;
}

/**
 * Convert the fields of a message that are messages themselves
 * @param message - the message
 * @param type - its type
 * @param resolve - finds the type of a field
 * @param convert - converts the value of a field, an item of it for a list
 * @returns a converted copy
 */
function mapFields(
  message: Record<string, any>,
  type: MessageType,
  resolve: TypeResolver,
  convert: (value: any, field: FieldType, type: MessageType | undefined) => unknown
): Record<string, any> {
  const result = { ...message };
  for (const field of type.field) {
    const value = result[field.name];
    // The entries of a `map` field are not converted: a generated file has none
    if (value === undefined || value === null || type.nestedType?.some(nested => nested.name === field.typeName)) {
      continue;
    }
    const fieldType = field.type === "TYPE_MESSAGE" ? resolve(field.typeName) : undefined;
    result[field.name] =
      field.label === "LABEL_REPEATED" && Array.isArray(value)
        ? value.map(item => convert(item, field, fieldType))
        : convert(value, field, fieldType);
  }
  return result;
}

/**
 * The JSON input of an operation for a decoded message
 *
 * A field that was not sent stays absent, whatever its default value is. A list cannot tell: an empty one is not sent
 * either. It is absent too, unless the schema requires it.
 * @param message - decoded message, with only the fields that were sent
 * @param type - its type
 * @param resolve - finds the type of a field
 * @param schema - the schema of the input
 * @param root - the schema that has the definitions
 * @returns the input
 */
export function fromMessage(
  message: Record<string, any>,
  type: MessageType,
  resolve: TypeResolver,
  schema?: any,
  root: JSONSchema7 = schema
): Record<string, any> {
  const definition = resolveSchema(schema, root);
  const result = mapFields(message, type, resolve, (value, field, fieldType) => {
    if (field.typeName === STRUCT) return fromStruct(value);
    const property = resolveSchema(definition?.properties?.[field.name], root);
    const fieldSchema = field.label === "LABEL_REPEATED" ? resolveSchema(property?.items, root) : property;
    if (fieldType) return fromMessage(value, fieldType, resolve, fieldSchema, root);
    return LONG_TYPES.includes(field.type) && isNumeric(fieldSchema) ? toSafeNumber(value, field.name) : value;
  });
  for (const { name, label } of type.field) {
    if (label === "LABEL_REPEATED" && definition?.required?.includes(name)) result[name] ??= [];
  }
  return result;
}

/**
 * Empty the list or the map a path of an update mask names, unless the message has a value for it
 * @param input - the input
 * @param path - the names of the attributes down to it
 * @param type - the type of the message
 * @param resolve - finds the type of a field
 * @returns what is wrong with the path, undefined when it is applied
 */
function emptyAttribute(
  input: Record<string, any>,
  path: string[],
  type: MessageType,
  resolve: TypeResolver
): string | undefined {
  const [name, ...rest] = path;
  const field = type.field.find(item => item.name === name && item.number !== UPDATE_MASK_NUMBER);
  if (!field) return "is not an attribute";
  const isMap = field.typeName === STRUCT || type.nestedType?.some(nested => nested.name === field.typeName);
  const isList = field.label === "LABEL_REPEATED" && !isMap;
  if (rest.length > 0) {
    const nestedType = isMap || isList || field.type !== "TYPE_MESSAGE" ? undefined : resolve(field.typeName);
    if (!nestedType) return "is not an attribute";
    return isObject(input[name])
      ? emptyAttribute(input[name], rest, nestedType, resolve)
      : `needs ${name} in the message`;
  }
  if (isMap || isList) {
    input[name] ??= isMap ? {} : [];
    return undefined;
  }
  return input[name] === undefined ? "has no value: only a list or a map can be emptied" : undefined;
}

/**
 * Take the update mask out of an input, and empty the lists and maps it names
 *
 * An empty list is not on the wire: the mask tells the one to empty from the one that was not sent.
 * @param input - the input, modified
 * @param type - the type of its message
 * @param resolve - finds the type of a field
 * @param update - whether an attribute that is not sent is kept: an empty map then counts as not sent
 * @throws Error when the mask names something else than an attribute, or one that cannot be emptied
 */
export function applyUpdateMask(
  input: Record<string, any>,
  type: MessageType,
  resolve: TypeResolver,
  update: boolean
): void {
  const mask = type.field.find(field => field.number === UPDATE_MASK_NUMBER && field.typeName === FIELD_MASK);
  const paths: string[] = (mask && input[mask.name]?.paths) ?? [];
  if (mask) delete input[mask.name];
  if (update) {
    for (const { name, typeName, label } of type.field) {
      if (typeName === STRUCT && label !== "LABEL_REPEATED" && input[name] && !Object.keys(input[name]).length) {
        delete input[name];
      }
    }
  }
  for (const path of new Set(paths)) {
    const problem = emptyAttribute(input, path.split("."), type, resolve);
    if (problem) throw new WebdaError.CodeError("GRPC_ERROR", `${mask!.name}: "${path}" ${problem}`);
  }
}

/**
 * The message for the JSON output of an operation
 * @param output - the output
 * @param type - the type of the message
 * @param resolve - finds the type of a field
 * @returns the message
 */
export function toMessage(output: Record<string, any>, type: MessageType, resolve: TypeResolver): Record<string, any> {
  return mapFields(output, type, resolve, (value, field, fieldType) => {
    if (!isObject(value)) return value;
    if (field.typeName === STRUCT) return toStruct(value);
    return fieldType ? toMessage(value, fieldType, resolve) : value;
  });
}

import type * as ProtoLoader from "@grpc/proto-loader";

/** The part of a field descriptor of `@grpc/proto-loader` the conversion uses */
interface FieldType {
  /** Name */
  name: string;
  /** Number */
  number: number;
  /** `LABEL_REPEATED` for a list */
  label: string;
  /** Name of the message type, as the proto file writes it */
  typeName: string;
}

/** The part of a message descriptor the conversion uses */
interface MessageType {
  /** Fields */
  field: FieldType[];
}

const STRUCT = "google.protobuf.Struct";
const FIELD_MASK = "google.protobuf.FieldMask";

/** Number `GrpcService` gives to the field that names the lists and maps to empty */
const UPDATE_MASK_NUMBER = 536870911;

/**
 * Whether a value is an object, not a list
 * @param value - the value
 * @returns true for an object
 */
function isObject(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The JSON form of a value, as REST sends it: a date, a model or a link is not a plain value
 * @param value - the value
 * @returns the value to send; bytes as they are
 */
function jsonOf(value: any): any {
  return typeof value?.toJSON === "function" && !(value instanceof Uint8Array) ? value.toJSON() : value;
}

/**
 * The `google.protobuf.Struct` of an object
 * @param value - the object
 * @returns the message
 */
function toStruct(value: Record<string, any>): Record<string, unknown> {
  return {
    fields: Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .map(([key, item]) => [key, toValue(item)])
    )
  };
}

/**
 * The `google.protobuf.Value` of a value, in its JSON form
 * @param item - the value
 * @returns the message
 */
function toValue(item: any): Record<string, unknown> {
  const value = jsonOf(item);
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
 * The object of a `google.protobuf.Struct`
 * @param struct - the message
 * @returns the object
 */
function fromStruct(struct: any): Record<string, unknown> {
  return Object.fromEntries(Object.entries(struct.fields ?? {}).map(([key, value]) => [key, fromValue(value)]));
}

/**
 * The value of a `google.protobuf.Value`
 * @param value - the message
 * @returns the value
 */
function fromValue(value: any): unknown {
  if (value.structValue) return fromStruct(value.structValue);
  if (value.listValue) return (value.listValue.values ?? []).map(fromValue);
  return value.stringValue ?? value.numberValue ?? value.boolValue ?? null;
}

/** Converts the inputs and outputs of the operations from and to the messages of a `.proto` file */
export class MessageConverter {
  /**
   * Create a new MessageConverter instance
   * @param definition - the loaded file
   * @param packageName - its package
   */
  constructor(
    private readonly definition: ProtoLoader.PackageDefinition,
    private readonly packageName: string
  ) {}

  /**
   * Make a method take and return the objects of its operation
   * @param method - the method, as loaded from the file
   * @returns the method, converting its messages
   */
  convert(method: ProtoLoader.MethodDefinition<any, any>): ProtoLoader.MethodDefinition<any, any> {
    const request = method.requestType?.type as MessageType | undefined;
    const response = method.responseType?.type as MessageType | undefined;
    if (!request || !response) return method;
    return {
      ...method,
      requestSerialize: (input: Record<string, any>) => method.requestSerialize(this.toRequest(input, request)),
      responseDeserialize: (buffer: Buffer) => this.fromMessage(method.responseDeserialize(buffer), response)
    };
  }

  /**
   * The request for an input, with the mask of its empty lists and maps when the method has one: they are not on the
   * wire
   * @param input - the input
   * @param type - the type of the request
   * @returns the message
   */
  private toRequest(input: Record<string, any>, type: MessageType): Record<string, any> {
    const paths: string[] = [];
    const message = this.toMessage(input, type, "", paths);
    const mask = type.field.find(field => field.number === UPDATE_MASK_NUMBER && field.typeName === FIELD_MASK);
    return mask && paths.length > 0 ? { ...message, [mask.name]: { paths } } : message;
  }

  /**
   * Find the type of a field
   * @param field - the field
   * @returns the type, undefined when it is not a message of the file
   */
  private typeOf(field: FieldType): MessageType | undefined {
    const found = this.definition[`${this.packageName}.${field.typeName}`] ?? this.definition[field.typeName];
    return (found as { type?: MessageType } | undefined)?.type;
  }

  /**
   * The message for an object
   * @param input - the object
   * @param type - the type of the message
   * @param prefix - the path of the object in the request
   * @param empty - receives the paths of the empty lists and maps; undefined in a list, that no path goes through
   * @returns the message
   */
  private toMessage(input: any, type: MessageType, prefix: string, empty?: string[]): Record<string, any> {
    const result = { ...jsonOf(input) };
    for (const field of type.field) {
      const value = jsonOf(result[field.name]);
      if (field.number === UPDATE_MASK_NUMBER || value === undefined || value === null) continue;
      const path = prefix + field.name;
      if (Array.isArray(value)) {
        if (value.length === 0) empty?.push(path);
        result[field.name] = value.map(item => this.toField(jsonOf(item), field, path));
      } else {
        if (field.typeName === STRUCT && Object.keys(value).length === 0) empty?.push(path);
        result[field.name] = this.toField(value, field, path, empty);
      }
    }
    return result;
  }

  /**
   * The value of a field, an item of it for a list
   * @param value - the value
   * @param field - the field
   * @param path - its path in the request
   * @param empty - see `toMessage`
   * @returns the value to send
   */
  private toField(value: any, field: FieldType, path: string, empty?: string[]): unknown {
    if (!isObject(value)) return value;
    if (field.typeName === STRUCT) return toStruct(value);
    const nested = this.typeOf(field);
    return nested?.field ? this.toMessage(value, nested, `${path}.`, empty) : value;
  }

  /**
   * The object of a message
   * @param message - the message
   * @param type - its type
   * @returns the object
   */
  private fromMessage(message: Record<string, any>, type: MessageType): Record<string, any> {
    const result = { ...message };
    for (const field of type.field) {
      const value = message[field.name];
      const nested = this.typeOf(field);
      if (!nested?.field || value === undefined) continue;
      const convert = (item: any) => (field.typeName === STRUCT ? fromStruct(item) : this.fromMessage(item, nested));
      result[field.name] = Array.isArray(value) ? value.map(convert) : convert(value);
    }
    return result;
  }
}

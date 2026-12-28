import type { OperationDefinition } from "@webda/core";
import type { JSONSchema7 } from "json-schema";

/**
 * Number of the field that names the lists and maps a client empties: the last one protobuf allows. The attributes are
 * numbered from 1, so none can take it
 */
export const UPDATE_MASK_NUMBER = 536870911;

/** Methods of the `DomainService` that change a stored object */
const UPDATE_METHODS = ["modelUpdate", "modelPatch"];

/**
 * Whether an operation changes a stored object: an attribute that its request does not have is kept
 * @param operation - the operation
 * @param operation.method - the method it calls
 * @returns true for `Update` and `Patch`
 */
export function isUpdate(operation: { method?: string }): boolean {
  return UPDATE_METHODS.includes(operation.method ?? "");
}

/**
 * The declaration of the update mask of a message
 *
 * The server and the SDK find it by its number: its name only has to be free. Two names are the same for protobuf when
 * their JSON form is (`update_mask` and `updateMask`).
 * @param attributes - the names of the other fields
 * @returns the field
 */
function updateMaskField(attributes: string[]): string {
  const jsonName = (name: string) => name.replace(/_+(.?)/g, (_, letter) => letter.toUpperCase());
  const taken = new Set(attributes.map(jsonName));
  let name = "update_mask";
  for (let i = 2; taken.has(jsonName(name)); i++) name = `update_mask_${i}`;
  return `  optional google.protobuf.FieldMask ${name} = ${UPDATE_MASK_NUMBER};`;
}

/**
 * Generate a .proto file from registered operations and their schemas.
 *
 * Groups operations by prefix (e.g., "Post.Create" → service PostService)
 * and converts JSON Schema input/output types to protobuf messages.
 * @param operations - map of operation IDs to their definitions
 * @param schemas - all known JSON schemas keyed by schema reference name
 * @param packageName - protobuf package name to use in the generated file
 * @param inputSchemas - what an operation accepts for a schema, when it differs from what operations return
 *   for it: the input schema of a model. Such a schema gets a `<Name>Input` message, used by the operations
 *   taking it as input, next to the `<Name>` message of `schemas`
 * @returns the complete .proto file content as a string
 */
export function generateProto(
  operations: Record<string, Omit<OperationDefinition, "service" | "method"> & { method?: string }>,
  schemas: Record<string, JSONSchema7>,
  packageName: string = "webda",
  inputSchemas: Record<string, JSONSchema7> = {}
): string {
  const lines: string[] = [];
  const messages = new Map<string, string>(); // messageName → proto definition

  lines.push('syntax = "proto3";');
  lines.push("");
  lines.push(`package ${packageName};`);
  lines.push("");
  lines.push('import "google/protobuf/empty.proto";');
  lines.push('import "google/protobuf/field_mask.proto";');
  lines.push('import "google/protobuf/struct.proto";');
  lines.push("");

  // Group operations by service prefix
  const serviceGroups = new Map<string, { opId: string; op: any; rpcName: string }[]>();
  for (const [opId, op] of Object.entries(operations)) {
    if (op.hidden) continue;
    const dotIdx = opId.indexOf(".");
    const prefix = dotIdx > 0 ? opId.substring(0, dotIdx) : "Default";
    // proto3 RPC method names must match `[A-Za-z_][A-Za-z0-9_]*` — dots are
    // namespace separators and rejected by the parser. Behavior operations
    // are namespaced as `<Model>.<Attribute>.<Action>` (e.g.
    // `Post.MainImage.Delete`), so the trailing portion still carries a
    // dot. Flatten to underscore so the parser accepts the rpc name.
    const rpcName = (dotIdx > 0 ? opId.substring(dotIdx + 1) : opId).replace(/\./g, "_");
    if (!serviceGroups.has(prefix)) {
      serviceGroups.set(prefix, []);
    }
    serviceGroups.get(prefix)!.push({ opId, op, rpcName });
  }

  // Webda operation inputs ending in `?` are the "ignoreRequired" variant of
  // the base schema; strip the suffix when looking the schema up since only
  // the base key exists in the registry.
  const resolveSchemaRef = (ref?: string): string | undefined => {
    if (!ref || ref === "void") return undefined;
    if (schemas[ref]) return ref;
    if (ref.endsWith("?") && schemas[ref.slice(0, -1)]) return ref.slice(0, -1);
    return undefined;
  };

  // Hoist every operation schema's local `definitions` block into the flat
  // schema registry so $refs like `#/definitions/BinaryMap<T>` (which the
  // schema generator emits next to its hoisted definitions block) resolve
  // to a real shape instead of falling back to `google.protobuf.Struct`.
  // The compiler's `normalizeSchemaDefinitions` already lifted these to the
  // schema root; we just need to fold them into the flat registry the proto
  // walker consults.
  const enrichedSchemas: Record<string, JSONSchema7> = { ...schemas };
  for (const op of Object.values(operations)) {
    if (op.hidden) continue;
    for (const ref of [op.input, op.output]) {
      if (!ref || ref === "void") continue;
      const baseRef = ref.endsWith("?") ? ref.slice(0, -1) : ref;
      const target = enrichedSchemas[baseRef];
      const localDefs = (target as any)?.definitions;
      if (!localDefs) continue;
      for (const [k, v] of Object.entries(localDefs)) {
        if (!(k in enrichedSchemas)) {
          enrichedSchemas[k] = v as JSONSchema7;
        }
      }
    }
  }

  // Generate messages for all referenced schemas
  for (const op of Object.values(operations)) {
    if (op.hidden) continue;
    const inputRef = resolveSchemaRef(op.input);
    if (inputRef) {
      const msgName = inputMessageName(inputRef, inputSchemas);
      if (!messages.has(msgName)) {
        const schema = inputSchemas[inputRef] ?? enrichedSchemas[inputRef];
        messages.set(msgName, jsonSchemaToMessage(msgName, schema, enrichedSchemas, messages));
      }
    }
    const outputRef = resolveSchemaRef(op.output);
    if (outputRef) {
      const msgName = schemaToMessageName(outputRef);
      if (!messages.has(msgName)) {
        messages.set(msgName, jsonSchemaToMessage(msgName, enrichedSchemas[outputRef], enrichedSchemas, messages));
      }
    }
  }

  const updated = new Set<string>();
  for (const op of Object.values(operations)) {
    const inputRef = !op.hidden && isUpdate(op) ? resolveSchemaRef(op.input) : undefined;
    const msgName = inputRef && inputMessageName(inputRef, inputSchemas);
    if (!msgName || updated.has(msgName)) continue;
    updated.add(msgName);
    const { properties } = inputSchemas[inputRef] ?? enrichedSchemas[inputRef];
    messages.set(msgName, messages.get(msgName)!.replace(/}$/, `${updateMaskField(Object.keys(properties ?? {}))}\n}`));
  }

  // Write all messages
  for (const [, msgDef] of messages) {
    lines.push(msgDef);
    lines.push("");
  }

  // Write services
  for (const [prefix, ops] of serviceGroups) {
    lines.push(`service ${prefix}Service {`);
    for (const { op, rpcName } of ops) {
      const inputType = getInputType(op, schemas, inputSchemas);
      const outputType = getOutputType(op, schemas, messages);
      const streaming = op.streaming || (typeof op.grpc === "object" && op.grpc?.streaming) || "none";

      const inputMod = streaming === "client" || streaming === "bidi" ? "stream " : "";
      const outputMod = streaming === "server" || streaming === "bidi" ? "stream " : "";

      if (op.summary) {
        lines.push(`  // ${op.summary}`);
      }
      lines.push(`  rpc ${rpcName}(${inputMod}${inputType}) returns (${outputMod}${outputType});`);
    }
    lines.push("}");
    lines.push("");
  }

  return lines.join("\n");
}

/**
 * Convert a schema reference name to a protobuf message name.
 * "WebdaSample/Post" → "Post", "uuidRequest" → "UuidRequest"
 * @param schemaRef - the schema reference string, e.g. "MyApp/Post" or "uuidRequest"
 * @returns the PascalCase protobuf message name derived from the reference
 */
function schemaToMessageName(schemaRef: string): string {
  // JSON-Pointer escapes (`%3C%7B%7D%3E`) survive into `$ref` strings when the
  // schema generator names a definition like `BinaryFileInfo<{}>`. Decode
  // them first so we can strip the generic-bracket noise rather than emitting
  // `BinaryFileInfo%3C%7B%7D%3E` as a proto identifier (which the parser
  // rejects as an illegal token).
  let decoded: string;
  try {
    decoded = decodeURIComponent(schemaRef);
  } catch {
    decoded = schemaRef;
  }
  const tail = (decoded.includes("/") ? decoded.split("/").pop() : decoded) ?? decoded;
  // Drop generic args (`<...>`) entirely — proto3 has no generic concept and
  // the unresolved `T` made the generated schema collapse them to `<{}>`.
  let stripped = tail;
  let prev: string;
  do {
    prev = stripped;
    stripped = stripped.replace(/<[^>]*>/g, "");
  } while (stripped !== prev);
  // Sanitize anything left that proto3 doesn't accept in an identifier.
  // proto3 idents match `[A-Za-z_][A-Za-z0-9_]*`; splitting on every other
  // char and PascalCasing keeps the original word boundaries readable.
  const cleaned =
    stripped
      .split(/[^A-Za-z0-9]+/)
      .filter(Boolean)
      .map(s => s.charAt(0).toUpperCase() + s.slice(1))
      .join("") || "Empty";
  // proto3 identifiers must start with a letter or underscore; underscore
  // prefix the cleaned name when it begins with a digit (e.g. `1Metadata`
  // from a `&1$metadata` schema-generator artefact for unbound generics).
  return /^[A-Za-z_]/.test(cleaned) ? cleaned : `_${cleaned}`;
}

/**
 * Get the protobuf input type for an operation.
 * Merges parameters + input into a single request message if both exist.
 * @param op - the operation definition containing optional input and parameters schema references
 * @param schemas - all known JSON schemas keyed by schema reference name
 * @param inputSchemas - the schemas with their own input message
 * @returns the protobuf type name to use as the RPC input type
 */
function getInputType(
  op: any,
  schemas: Record<string, JSONSchema7>,
  inputSchemas: Record<string, JSONSchema7>
): string {
  const ref =
    op.input && op.input !== "void"
      ? schemas[op.input]
        ? op.input
        : op.input.endsWith("?") && schemas[op.input.slice(0, -1)]
          ? op.input.slice(0, -1)
          : undefined
      : undefined;
  if (ref) {
    return inputMessageName(ref, inputSchemas);
  }
  return "google.protobuf.Empty";
}

/**
 * The message an operation takes for a schema: `<Name>Input` when the schema has its own input shape
 * @param ref - the schema reference
 * @param inputSchemas - the schemas with their own input message
 * @returns the protobuf message name
 */
function inputMessageName(ref: string, inputSchemas: Record<string, JSONSchema7>): string {
  const name = schemaToMessageName(ref);
  return inputSchemas[ref] ? `${name}Input` : name;
}

/**
 * Get the protobuf output type for an operation.
 * @param op - the operation definition containing an optional output schema reference
 * @param schemas - all known JSON schemas keyed by schema reference name
 * @param messages - accumulator map of already-generated protobuf message definitions
 * @returns the protobuf type name to use as the RPC output type
 */
function getOutputType(op: any, schemas: Record<string, JSONSchema7>, messages: Map<string, string>): string {
  if (op.output && op.output !== "void" && schemas[op.output]) {
    return schemaToMessageName(op.output);
  }
  return "google.protobuf.Empty";
}

/**
 * Convert a JSON Schema object to a protobuf message definition.
 * @param name - the protobuf message name to assign to this definition
 * @param schema - the JSON Schema object describing the message fields
 * @param allSchemas - all known JSON schemas, used to resolve nested references
 * @param messages - accumulator map updated with any nested message definitions generated
 * @returns the protobuf message block as a string
 */
function jsonSchemaToMessage(
  name: string,
  schema: JSONSchema7,
  allSchemas: Record<string, JSONSchema7>,
  messages: Map<string, string>
): string {
  const lines: string[] = [];
  lines.push(`message ${name} {`);

  if (schema.properties) {
    // Every field is `optional`, required ones included: proto3 does not send a field without it when its value is
    // "", 0 or false, so the server could not tell it from one that is not set (`Patch` takes the same message)
    let fieldNum = 1;
    for (const [propName, propSchema] of Object.entries(schema.properties)) {
      const prop = resolveAlias(propSchema as JSONSchema7, allSchemas);
      const protoType = jsonTypeToProto(propName, prop, name, allSchemas, messages);
      const fieldType =
        prop.type === "array"
          ? jsonTypeToProto(propName, (prop.items as JSONSchema7) || {}, name, allSchemas, messages)
          : protoType;
      if (prop.type === "array") {
        lines.push(`  repeated ${fieldType} ${propName} = ${fieldNum};`);
      } else if (`_${propName}` in schema.properties) {
        // `optional` declares a hidden `_<name>`: with an attribute of that name, the file could not be loaded
        lines.push(`  ${protoType} ${propName} = ${fieldNum};`);
      } else {
        lines.push(`  optional ${protoType} ${propName} = ${fieldNum};`);
      }
      fieldNum++;
    }
  }

  lines.push("}");
  return lines.join("\n");
}

/**
 * The name of a definition in a reference, where it may be percent-encoded
 * @param name - the name in the reference
 * @returns the decoded name, the same one when it is not a valid encoding
 */
export function decodeName(name: string): string {
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/**
 * Follow a reference to a named type that is not a message: a map, a list, a scalar or a union
 *
 * Such a type has no fields: the message of its name would be empty, and its values lost.
 * @param schema - the schema
 * @param allSchemas - all known JSON schemas
 * @returns the schema it stands for; the same one when it is no reference, or one to an object with properties
 */
function resolveAlias(schema: JSONSchema7, allSchemas: Record<string, JSONSchema7>): JSONSchema7 {
  const seen = new Set<string>();
  let current = schema;
  while (current.$ref && !seen.has(current.$ref)) {
    seen.add(current.$ref);
    const name = current.$ref.replace(/^#\/(definitions|components\/schemas)\//, "");
    const target = allSchemas[name] ?? allSchemas[decodeName(name)];
    if (!target) return schema;
    current = target;
  }
  return current.properties || current.$ref ? schema : current;
}

/**
 * Map a JSON Schema type to a protobuf type.
 * @param fieldName - the property name in the parent schema, used to derive nested message names
 * @param schema - the JSON Schema describing this field's type
 * @param parentName - the name of the enclosing protobuf message, used for nested message naming
 * @param allSchemas - all known JSON schemas, used to resolve nested references
 * @param messages - accumulator map updated with any nested message definitions generated
 * @returns the protobuf scalar or message type name for this field
 */
function jsonTypeToProto(
  fieldName: string,
  schema: JSONSchema7,
  parentName: string,
  allSchemas: Record<string, JSONSchema7>,
  messages: Map<string, string>
): string {
  if (schema.$ref) {
    const alias = resolveAlias(schema, allSchemas);
    if (alias !== schema) {
      // A list of lists has no protobuf type
      return alias.type === "array"
        ? "google.protobuf.Struct"
        : jsonTypeToProto(fieldName, alias, parentName, allSchemas, messages);
    }
    // Distinguish two ref shapes:
    //   - `#/components/schemas/<name>` points at a top-level schema in the
    //     OpenAPI components registry. The original behaviour was to emit
    //     the bare message name and trust that some other schema source
    //     defines it; preserve that to keep `componentsSchemaRef` passing.
    //   - `#/definitions/<name>` is the typescript-json-schema shape: refs
    //     are local to the same schema's `definitions` block. The compiler
    //     already hoists those into `allSchemas` for us. If the lookup
    //     misses, we have a genuinely-unresolvable inline ref (e.g. a
    //     dropped placeholder from a generic-class method) — fall back to
    //     `google.protobuf.Struct` so proto-loader doesn't reject the
    //     output.
    const isComponentsRef = schema.$ref.startsWith("#/components/schemas/");
    const rawRefName = schema.$ref.replace("#/definitions/", "").replace("#/components/schemas/", "");
    const decodedRefName = decodeName(rawRefName);
    const msgName = schemaToMessageName(rawRefName);
    const targetSchema = allSchemas[rawRefName] || allSchemas[decodedRefName];
    if (!messages.has(msgName) && targetSchema) {
      messages.set(msgName, ""); // placeholder to break recursion cycles
      messages.set(msgName, jsonSchemaToMessage(msgName, targetSchema, allSchemas, messages));
    }
    if (!isComponentsRef && !targetSchema && !messages.has(msgName)) {
      return "google.protobuf.Struct";
    }
    return msgName;
  }

  // A union with one scalar type among its members is that scalar: `string | null`, or a link, which is
  // returned as its key and accepts the key, an object or anything as input
  const union = (schema.anyOf ?? schema.oneOf) as JSONSchema7[] | undefined;
  if (!schema.type && union) {
    const scalars = new Set<string>();
    for (const member of union) {
      if (["string", "number", "integer", "boolean"].includes(member.type as string)) {
        scalars.add(jsonTypeToProto(fieldName, member, parentName, allSchemas, messages));
      }
    }
    return scalars.size === 1 ? [...scalars][0] : "google.protobuf.Struct";
  }

  switch (schema.type) {
    case "string":
      if (schema.format === "date-time" || schema.format === "date") return "string"; // Timestamps as ISO strings
      if (schema.format === "int64") return "int64";
      return "string";
    case "number":
      if (schema.format === "float") return "float";
      if (schema.format === "int32" || schema.format === "integer") return "int32";
      if (schema.format === "int64") return "int64";
      return "double";
    case "integer":
      if (schema.format === "int64") return "int64";
      return "int32";
    case "boolean":
      return "bool";
    case "object":
      if (schema.properties) {
        // Nested message
        const nestedName = `${parentName}${fieldName.charAt(0).toUpperCase() + fieldName.slice(1)}`;
        if (!messages.has(nestedName)) {
          messages.set(nestedName, jsonSchemaToMessage(nestedName, schema, allSchemas, messages));
        }
        return nestedName;
      }
      return "google.protobuf.Struct";
    case "array":
      // Handled by caller
      return jsonTypeToProto(fieldName, (schema.items as JSONSchema7) || {}, parentName, allSchemas, messages);
    default:
      return "google.protobuf.Struct";
  }
}

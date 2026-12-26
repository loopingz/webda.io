/**
 * Deepest schema level walked: a guard against a schema referencing itself without consuming any value
 */
const MAX_DEPTH = 64;

/**
 * The schemas a value has to follow at one place: the schema itself with its `$ref` resolved, and the branches of its
 * `anyOf`, `oneOf` and `allOf`
 * @param schema - the schema at this place
 * @param root - the schema holding the definitions
 * @param seen - schemas already listed, a definition referencing itself is listed once
 * @returns the schemas, without `$ref`
 */
function schemaBranches(schema: any, root: any, seen: Set<any> = new Set()): any[] {
  let node = schema;
  for (let hops = 0; typeof node?.$ref === "string" && hops < MAX_DEPTH; hops++) {
    const raw = node.$ref.replace(/^#\/(definitions|\$defs)\//, "");
    const name = decodeURIComponent(raw);
    const definitions = root?.definitions ?? root?.$defs ?? {};
    node = Object.hasOwn(definitions, name)
      ? definitions[name]
      : Object.hasOwn(definitions, raw)
        ? definitions[raw]
        : undefined;
  }
  if (!node || typeof node !== "object" || seen.has(node)) {
    return [];
  }
  seen.add(node);
  return [
    node,
    ...[...(node.anyOf ?? []), ...(node.oneOf ?? []), ...(node.allOf ?? [])].flatMap(branch =>
      schemaBranches(branch, root, seen)
    )
  ];
}

/**
 * Remove from a JSON value the properties its schema marks `serverOnly` (`@serverOnly` on the attribute), at any depth:
 * in the model, in a behavior or an object it holds, in the items of an array and the values of a record
 *
 * The compiler records them for a model in its `ServerOnly` schema (`Metadata.Schemas.ServerOnly`), read from the
 * declared shape of the model: a model overriding `toJSON()` keeps them.
 * A value can be circular, and its schema recursive: each object is read once with each schema.
 * @param value - a JSON value, modified in place
 * @param schema - its schema
 * @param root - the schema holding the definitions (the schema itself by default)
 * @param visited - the schemas each object was already read with, to share between calls on the same objects
 * @returns the value
 */
export function stripServerOnly<T = any>(
  value: T,
  schema: any,
  root: any = schema,
  visited: WeakMap<object, Set<any>> = new WeakMap()
): T {
  // Not recursive: the depth of the value is not limited by the stack
  const pending: [any, any][] = [[value, schema]];
  while (pending.length) {
    const [current, currentSchema] = pending.pop()!;
    if (!current || typeof current !== "object" || !currentSchema) {
      continue;
    }
    const schemas = visited.get(current) ?? new Set();
    if (schemas.has(currentSchema)) {
      continue;
    }
    visited.set(current, schemas.add(currentSchema));
    for (const node of schemaBranches(currentSchema, root)) {
      if (Array.isArray(current)) {
        if (node.items && typeof node.items === "object") {
          current.forEach((item, index) =>
            pending.push([item, Array.isArray(node.items) ? node.items[index] : node.items])
          );
        }
        continue;
      }
      const properties: Record<string, any> = node.properties ?? {};
      for (const name of Object.keys(current)) {
        if (Object.hasOwn(properties, name)) {
          if (properties[name]?.serverOnly === true) {
            delete current[name];
          } else {
            pending.push([current[name], properties[name]]);
          }
        } else if (node.additionalProperties && typeof node.additionalProperties === "object") {
          pending.push([current[name], node.additionalProperties]);
        }
      }
    }
  }
  return value;
}

/**
 * Whether a field path reads a property its schema marks `serverOnly`, or anything below one
 *
 * The index of an array item is optional in the path: `items.secret` and `items.0.secret` both read the `secret` of the
 * items.
 * @param schema - the schema the path starts from (the `ServerOnly` schema of a model)
 * @param path - the segments of the path
 * @param root - the schema holding the definitions (the schema itself by default)
 * @param depth - current depth
 * @returns true when the path reads a server-only property
 */
export function isServerOnlyPath(schema: any, path: string[], root: any = schema, depth: number = 0): boolean {
  if (!schema || path.length === 0 || depth > MAX_DEPTH) {
    return false;
  }
  const [segment, ...rest] = path;
  return schemaBranches(schema, root).some(node => {
    if (node.items && typeof node.items === "object") {
      const next = /^(\d+|\*)$/.test(segment) ? rest : path;
      const items: any[] = Array.isArray(node.items) ? node.items : [node.items];
      if (items.some(item => isServerOnlyPath(item, next, root, depth + 1))) {
        return true;
      }
    }
    const properties: Record<string, any> = node.properties ?? {};
    if (Object.hasOwn(properties, segment)) {
      return properties[segment]?.serverOnly === true || isServerOnlyPath(properties[segment], rest, root, depth + 1);
    }
    return (
      !!node.additionalProperties &&
      typeof node.additionalProperties === "object" &&
      isServerOnlyPath(node.additionalProperties, rest, root, depth + 1)
    );
  });
}

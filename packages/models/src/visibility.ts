/**
 * Longest chain of `$ref` followed: a guard against definitions only referencing each other
 */
const MAX_HOPS = 64;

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
  for (let hops = 0; typeof node?.$ref === "string" && hops < MAX_HOPS; hops++) {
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
 * What a key or a property name must hold to be read as a path
 */
const PATH_CHARACTERS = /[.[\]]/;

/**
 * The segments of a key written as a path, whatever its notation: `auth.hash`, `items[0].hash`, `auth["hash"]`,
 * `auth..hash`
 * @param key - the key
 * @returns its segments, without the empty ones
 */
function toSegments(key: string): string[] {
  return key
    .split(/\[["'`]?|["'`]?\]|\./)
    .map(segment => segment.trim())
    .filter(segment => segment !== "");
}

/**
 * Every place of a schema a path may lead to. A path has several readings: the key of a record and the name of a
 * property may hold dots, the index of an array item is optional
 *
 * The places are found one segment after the other, each schema once per segment: the walk is linear in the length of
 * the path and ends on a schema describing itself.
 * @param schema - the schema the path starts from
 * @param path - the segments of the path
 * @param root - the schema holding the definitions
 * @param entries - whether the path is a whole key when the schema is a record: it is only read as the path of a
 * declared attribute then
 * @returns the schemas of the value at this path, `undefined` when a reading goes through a server-only property
 */
function readPath(schema: any, path: string[], root: any, entries: boolean = false): Set<any> | undefined {
  const places = Array.from({ length: path.length + 1 }, () => new Set<any>());
  places[0].add(schema);
  // The values of the records met: the key of a record takes one or more segments
  const records = new Set<any>();
  for (let i = 0; i < path.length; i++) {
    const segment = path[i];
    // A set grows while it is iterated: a schema added at this segment is read too
    for (const place of places[i]) {
      for (const node of schemaBranches(place, root)) {
        for (const item of [node.items].flat()) {
          places[/^(-?\d+|\*)$/.test(segment) ? i + 1 : i].add(item);
        }
        const properties: Record<string, any> = node.properties ?? {};
        for (const name of Object.keys(properties)) {
          const segments = PATH_CHARACTERS.test(name) ? toSegments(name) : [name];
          if (segments.length === 0 || segments.some((part, index) => part !== path[i + index])) {
            continue;
          }
          if (properties[name]?.serverOnly === true) {
            return undefined;
          }
          places[i + segments.length].add(properties[name]);
        }
        // A declared attribute is not the key of a record
        if ((i > 0 || !entries) && (path.length > 1 || !Object.hasOwn(properties, segment))) {
          records.add(node.additionalProperties);
        }
      }
    }
    records.forEach(value => places[i + 1].add(value));
  }
  return places[path.length];
}

/**
 * The schemas each object was already read with, by the schema holding their definitions: the same reference leads to
 * another definition in another one
 */
export type VisitedSchemas = WeakMap<object, Map<any, Set<any>>>;

/**
 * Remove from a JSON value the properties its schema marks `serverOnly` (`@serverOnly` on the attribute), at any depth:
 * in the model, in a behavior or an object it holds, in the items of an array and the values of a record
 *
 * The compiler records them for a model in its `ServerOnly` schema (`Metadata.Schemas.ServerOnly`), read from the
 * declared shape of the model: a model overriding `toJSON()` keeps them. A value stored under the path of an attribute
 * (`"password.hash"`, written by `setAttribute()`) is treated as that attribute; a key with several readings is removed
 * when one of them is server-only. Such a path is only written at the root of a model: in a record below it, a key
 * holding an object is the key of an entry, which is kept without its server-only attributes. An object an application
 * writes itself under such a path in a record (`{ map: { "a.hash": {...} } }`) is therefore sent as is: applications must
 * write nested objects instead (`{ map: { a: { hash: {...} } } }`).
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
  visited: VisitedSchemas = new WeakMap()
): T {
  // Not recursive: the depth of the value is not limited by the stack
  const pending: [any, any][] = [[value, schema]];
  for (let isRoot = true; pending.length; isRoot = false) {
    const [current, currentSchema] = pending.pop()!;
    if (!current || typeof current !== "object" || !currentSchema) {
      continue;
    }
    const roots = visited.get(current) ?? new Map<any, Set<any>>();
    const schemas = roots.get(root) ?? new Set();
    // The root may have been read below another object, where the keys of a record are not paths
    if (schemas.has(currentSchema) && !isRoot) {
      continue;
    }
    visited.set(current, roots.set(root, schemas.add(currentSchema)));
    if (!Array.isArray(current)) {
      for (const key of Object.keys(current).filter(name => PATH_CHARACTERS.test(name))) {
        const path = toSegments(key);
        const isEntry = !isRoot && typeof current[key] === "object";
        const places = readPath(currentSchema, path.length > 0 ? path : [key], root, isEntry);
        if (places) {
          places.forEach(place => pending.push([current[key], place]));
        } else {
          delete current[key];
        }
      }
    }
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
 * items. The key of a record and the name of a property may hold dots: a path with several readings is server-only when
 * one of them is. Empty segments are ignored.
 * @param schema - the schema the path starts from (the `ServerOnly` schema of a model)
 * @param path - the segments of the path
 * @param root - the schema holding the definitions (the schema itself by default)
 * @returns true when the path reads a server-only property
 */
export function isServerOnlyPath(schema: any, path: string[], root: any = schema): boolean {
  return readPath(schema, path.flatMap(toSegments), root) === undefined;
}

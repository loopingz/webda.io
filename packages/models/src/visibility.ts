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
 * The `ServerOnly` schemas of a model class and of its parent classes
 *
 * What a class keeps for the server is kept by the classes extending it. The schema of a subclass alone does not always
 * say it: the module of an application may have been written by a former compiler, which did not see the attributes of a
 * model of another package. Each schema has its own definitions.
 * @param model - the model class
 * @returns the schemas, the one of the class first
 */
export function serverOnlySchemas(model: any): any[] {
  const schemas = new Set<any>();
  for (let type = model; type; type = Object.getPrototypeOf(type)) {
    schemas.add(type.Metadata?.Schemas?.ServerOnly);
  }
  schemas.delete(undefined);
  return [...schemas];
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

/** Where a path leads in a schema: what is needed to read its next key without reading the path again */
export interface ServerOnlyPlace {
  /** The schema holding the definitions */
  root: any;
  /** The schemas of the value */
  schemas: any[];
  /** The values of the records met: the key of a record takes one or more segments */
  records: any[];
  /** The attributes whose name has more segments, with the ones left */
  names: { left: string[]; schema: any }[];
}

/**
 * The place a schema starts from, to follow a value along it with {@link serverOnlyBelow}
 * @param schema - the `ServerOnly` schema of a model
 * @returns the place
 */
export function serverOnlyPlace(schema: any): ServerOnlyPlace {
  return { root: schema, schemas: [schema], records: [], names: [] };
}

/**
 * Follow a key from a place: the same reading as {@link isServerOnlyPath}, whose cost depends on the key and on the
 * schema, not on the depth of the place
 * @param from - the place of the value holding the key
 * @param key - the key, which can be written as a path
 * @returns the place of the value of the key, `true` when it is server-only, `undefined` when nothing is below it
 */
export function serverOnlyBelow(from: ServerOnlyPlace, key: string): ServerOnlyPlace | true | undefined {
  const { root } = from;
  let place = from;
  for (const segment of toSegments(key)) {
    const next = new Set<any>();
    const records = new Set(place.records);
    const names: ServerOnlyPlace["names"] = [];
    const candidates = [...place.names];
    // Grows while it is read: the index of an array item is optional
    const schemas = new Set(place.schemas);
    for (const schema of schemas) {
      for (const node of schemaBranches(schema, root)) {
        for (const item of [node.items ?? []].flat()) {
          (/^(-?\d+|\*)$/.test(segment) ? next : schemas).add(item);
        }
        for (const [name, property] of Object.entries<any>(node.properties ?? {})) {
          candidates.push({ left: PATH_CHARACTERS.test(name) ? toSegments(name) : [name], schema: property });
        }
        if (node.additionalProperties) {
          records.add(node.additionalProperties);
        }
      }
    }
    for (const { left, schema } of candidates) {
      if (left[0] !== segment) {
        continue;
      }
      if (left.length > 1) {
        names.push({ left: left.slice(1), schema });
      } else if (schema?.serverOnly === true) {
        return true;
      } else {
        next.add(schema);
      }
    }
    records.forEach(value => next.add(value));
    if (next.size + names.length === 0) {
      return undefined;
    }
    place = { root, schemas: [...next], records: [...records], names };
  }
  return place;
}

/** What an attribute holds, when it is not only scalars */
type Shape =
  /** An object, or a list of objects */
  | "object"
  /** Anything: its schema does not say */
  | "open";

/**
 * Whether a schema says nothing of the value: `any`, an untyped record, an object whose `toJSON()` is not declared
 * @param node - a schema, its `$ref` resolved
 * @returns true when the attributes of the value are not known
 */
function isOpen(node: any): boolean {
  return (
    String(node.$webda ?? "").endsWith("$open") ||
    (node.type === "object" && !node.properties && node.additionalProperties === undefined) ||
    !["type", "const", "enum", "not", "properties", "anyOf", "oneOf", "allOf"].some(keyword => keyword in node)
  );
}

/**
 * The schemas of an attribute of a value, the index of an array item being optional
 * @param places - the schemas of the value
 * @param segment - the attribute, the key of a record or the index of an item
 * @param root - the schema holding the definitions
 * @returns the schemas of the attribute, none when they do not declare it
 */
function attributeOf(places: any[], segment: string, root: any): any[] {
  const found: any[] = [];
  // Grows while it is read: the items of an array are read too, each once
  const pending = new Set(places);
  for (const place of pending) {
    for (const node of schemaBranches(place, root)) {
      const properties: Record<string, any> = node.properties ?? {};
      if (isOpen(node)) {
        found.push({});
      } else if (node.type === "array" || node.items) {
        const target = /^\d+$/.test(segment) ? found : pending;
        [node.items ?? {}].flat().forEach(item => (target === found ? found.push(item) : pending.add(item)));
      } else if (Object.hasOwn(properties, segment)) {
        // Stored for the server only, whatever is sent under its name
        if (properties[segment]?.serverOnly !== true) {
          found.push(properties[segment]);
        }
      } else if (node.additionalProperties && !node.propertyNames?.not?.enum?.includes(segment)) {
        found.push(node.additionalProperties === true ? {} : node.additionalProperties);
      }
    }
  }
  return found;
}

/**
 * What a value holds: its scalar types (`string`, `number`, `boolean`) and constants, `[]` before the ones of a list
 * @param places - the schemas of the value
 * @param root - the schema holding the definitions
 * @param seen - the schemas already read, a list of itself is read once
 * @returns the types, with {@link Shape} for the parts that are not scalars
 */
function typesOf(places: any[], root: any, seen: Set<any> = new Set()): Set<string | Shape> {
  const types = new Set<string>();
  for (const node of places.flatMap(place => schemaBranches(place, root))) {
    if (seen.has(node)) {
      continue;
    }
    seen.add(node);
    if (isOpen(node)) {
      types.add("open");
    } else if ("const" in node || node.enum) {
      (node.enum ?? [node.const]).forEach((value: any) =>
        types.add(value && typeof value === "object" ? "object" : JSON.stringify(value))
      );
    } else {
      for (const type of [node.type ?? (node.properties ? "object" : [])].flat()) {
        if (type === "array") {
          typesOf([node.items ?? {}].flat(), root, seen).forEach(item =>
            types.add(item === "object" || item === "open" ? item : `[]${item}`)
          );
        } else if (type !== "null") {
          types.add(type === "integer" ? "number" : type);
        }
      }
    }
  }
  types.delete("null");
  return types;
}

/**
 * Whether what is stored is what is sent: each stored type is one the output schema has
 * @param stored - the types of the stored attribute
 * @param sent - the types of the attribute in the output schema
 * @returns true when they agree
 */
function sameTypes(stored: Set<string>, sent: Set<string>): boolean {
  return [...stored].every(type => {
    const [, list, value] = /^((?:\[\])*)(.*)$/s.exec(type)!;
    return sent.has(type) || (/^["\d-]|^true$|^false$/.test(value) && sent.has(list + typeof JSON.parse(value)));
  });
}

/**
 * Whether a client can see the attribute at a path, from the output schema of the model
 * @param output - the output schema of the model (`Schemas.Output`)
 * @param path - the segments of the path
 * @returns true when the schema declares it, or leaves it under an attribute it does not describe
 */
export function isOutputPath(output: any, path: string[]): boolean {
  return path.reduce((places, segment) => attributeOf(places, segment, output), [output]).length > 0;
}

/**
 * Whether a client query can compare or sort on the attribute at a path: which objects match tells its value, so it has
 * to be a value the client sees
 *
 * The output schema of the model has to declare the attribute, and to say what it holds:
 *
 * - nothing is comparable without output schema, or with one that does not describe what is sent: marked `$open` (the
 *   `toDTO()` or `toJSON()` of the model does not declare its return type), or written by a former compiler
 *   (`toDto$auto`), which did not read `toDTO()`;
 * - nor is what is under an open part (`any`, an untyped record);
 * - nor is an object: a store may compare its whole JSON text, with the attributes that are not sent. Whether it is null
 *   can be asked;
 * - nor is an attribute stored with another type than the one sent (`Schemas.Stored`): the client sees something
 *   computed from it;
 * - nor is what the model keeps for the server (`Schemas.ServerOnly`), even named by the declared type of its `toJSON()`:
 *   the default `toDTO()` removes it.
 * @param schemas - the schemas of the model
 * @param path - the segments of the path
 * @param nullOnly - the query only asks whether the attribute is null
 * @returns true when it can
 */
export function isComparablePath(schemas: any, path: string[], nullOnly: boolean = false): boolean {
  const { Output: output, Stored: stored, ServerOnly: serverOnly } = schemas ?? {};
  if (!output || output.$webda === "toDto$auto" || isServerOnlyPath(serverOnly, path)) {
    return false;
  }
  const typesAt = (schema: any) =>
    typesOf(
      path.reduce((places, segment) => attributeOf(places, segment, schema), [schema]),
      schema
    );
  const sent = typesAt(output);
  const comparable = (types: Set<string>) => types.size > 0 && !types.has("open") && (nullOnly || !types.has("object"));
  if (!comparable(sent)) {
    return false;
  }
  if (!stored) {
    return true;
  }
  const kept = typesAt(stored);
  return comparable(kept) && sameTypes(kept, sent);
}

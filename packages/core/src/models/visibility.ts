import { serverOnlyBelow, serverOnlyPlace, serverOnlySchemas, type ServerOnlyPlace } from "@webda/models";
import { useModelMetadata } from "../core/hooks.js";
import * as WebdaError from "../errors/errors.js";

export { serverOnlySchemas };

/**
 * Attributes the model schemas (Input, Output, Stored) mark `readOnly`: server-managed, never taken from client input
 * @param model - the model class
 * @returns the attribute names
 */
export function getReadOnlyAttributes(model: any): string[] {
  let schemas: Record<string, any> | undefined;
  try {
    schemas = useModelMetadata(model)?.Schemas;
  } catch {
    return [];
  }
  const names = new Set<string>();
  for (const schema of Object.values(schemas ?? {})) {
    for (const [name, property] of Object.entries<any>(schema.properties ?? {})) {
      if (property.readOnly === true || property.readonly === true) {
        names.add(name);
      }
    }
  }
  return [...names];
}

/**
 * The `ServerOnly` schema of a model: its `@serverOnly` attributes and the path to those of the behaviors and objects
 * it holds, as the compiler records them from the declared shape of the model
 * @param model - the model class
 * @returns the schema, undefined for a model without server-only attribute or without metadata
 */
export function getServerOnlySchema(model: any): any {
  try {
    return useModelMetadata(model)?.Schemas?.ServerOnly;
  } catch {
    return undefined;
  }
}

/**
 * Top-level attributes the model, or a parent class, marks `@serverOnly`: they are stored, and neither sent to clients nor taken from
 * their input
 * @param model - the model class
 * @returns the attribute names
 */
export function getServerOnlyAttributes(model: any): string[] {
  const names = [getServerOnlySchema(model), ...serverOnlySchemas(model)].flatMap(schema =>
    Object.entries<any>(schema?.properties ?? {})
      .filter(([, property]) => property.serverOnly === true)
      .map(([name]) => name)
  );
  return [...new Set(names)];
}

/**
 * Remove from client input what a parent class keeps for the server in an attribute the model declares again: the schemas
 * of the model itself, its input one included, may not say it
 *
 * What the `ServerOnly` schema of the model has is left as is: its input schema already decides of it.
 *
 * The schemas are followed along with the value, and a value is only read where a parent class marks something below it.
 * @param model - the model class
 * @param input - a copy of the input, modified in place
 */
export function removeRedeclaredServerOnly(model: any, input: any): void {
  const own = getServerOnlySchema(model);
  const inherited = serverOnlySchemas(model).filter(schema => schema !== own);
  // Not recursive: the depth of the input is not limited by the stack
  const pending: [value: any, inherited: ServerOnlyPlace[], own: ServerOnlyPlace | undefined][] = [];
  if (inherited.length) {
    pending.push([input, inherited.map(serverOnlyPlace), serverOnlyPlace(own)]);
  }
  while (pending.length) {
    const [value, places, ownPlace] = pending.pop()!;
    for (const key of Object.keys(value)) {
      const ownBelow = ownPlace ? serverOnlyBelow(ownPlace, key) : undefined;
      if (ownBelow === true) {
        continue;
      }
      const below = places.map(place => serverOnlyBelow(place, key));
      if (below.includes(true)) {
        delete value[key];
        continue;
      }
      const marked = below.filter((place): place is ServerOnlyPlace => place !== undefined);
      const child = value[key];
      // Not in binary data, a date...
      const isData = Array.isArray(child) || [Object.prototype, null].includes(Object.getPrototypeOf(child ?? 0));
      if (marked.length && isData) {
        pending.push([child, marked, ownBelow]);
      }
    }
  }
}

/** Longest chain of `$ref` followed, a guard against definitions that only reference each other */
const MAX_REFERENCES = 64;

/**
 * A schema with its `$ref` resolved, and the branches of its `anyOf`, `oneOf` and `allOf`
 * @param schema - the schema
 * @param root - the schema holding the definitions
 * @param seen - the schemas already listed
 * @returns the schemas that describe the value, without `$ref`
 */
function branchesOf(schema: any, root: any, seen: Set<any> = new Set()): any[] {
  let node = schema;
  for (let hops = 0; typeof node?.$ref === "string" && hops < MAX_REFERENCES; hops++) {
    node = root.definitions?.[decodeURIComponent(node.$ref.replace("#/definitions/", ""))];
  }
  if (!node || typeof node !== "object" || seen.has(node)) {
    return [];
  }
  seen.add(node);
  return [
    node,
    ...[node.anyOf, node.oneOf, node.allOf].flatMap(branches =>
      (branches ?? []).flatMap((b: any) => branchesOf(b, root, seen))
    )
  ];
}

/**
 * Whether a value holds attributes: an object that is not a list
 * @param value - the value
 * @returns true for an object
 */
function holdsAttributes(value: any): boolean {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * Read an attribute of the stored object: a computed attribute that cannot be read holds nothing to keep
 * @param stored - the stored object
 * @param name - the attribute
 * @returns its value, undefined when its getter throws
 */
function storedValue(stored: any, name: string): any {
  try {
    return stored[name];
  } catch {
    return undefined;
  }
}

/** Attributes that tell the items of a list apart, the first one their schema declares */
const ITEM_KEYS = ["uuid", "id"];

/**
 * Whether a schema marks a property as one a client cannot write
 * @param property - the schema of the property
 * @returns true for a `serverOnly` or `readOnly` one
 */
function isProtectedProperty(property: any): boolean {
  return [property?.serverOnly, property?.readOnly, property?.readonly].includes(true);
}

/**
 * Whether a stored value holds, at any depth, a value in a property a client cannot write
 * @param stored - the stored value
 * @param schema - its schema
 * @param root - the schema holding the definitions
 * @returns true when replacing the value would erase something a client cannot write
 */
function holdsProtectedValue(stored: any, schema: any, root: any): boolean {
  // Not recursive: the depth of the stored value is not limited by the stack
  const pending: [value: any, schema: any][] = [[stored, schema]];
  while (pending.length) {
    const [value, described] = pending.pop()!;
    for (const node of branchesOf(described, root)) {
      if (Array.isArray(value)) {
        if (holdsAttributes(node.items)) value.forEach(item => pending.push([item, node.items]));
        continue;
      }
      if (!holdsAttributes(value)) continue;
      const properties: Record<string, any> = node.properties ?? {};
      for (const [name, property] of Object.entries<any>(properties)) {
        const below = storedValue(value, name);
        if (below === undefined) continue;
        if (isProtectedProperty(property)) return true;
        pending.push([below, property]);
      }
      if (holdsAttributes(node.additionalProperties)) {
        Object.keys(value)
          .filter(key => !Object.hasOwn(properties, key))
          .forEach(key => pending.push([storedValue(value, key), node.additionalProperties]));
      }
    }
  }
  return false;
}

/**
 * Match the items of a list a client writes with the stored ones: an item is the stored one at the same place and,
 * when the items have a key ({@link ITEM_KEYS}), with the same key
 * @param name - the attribute holding the list, for the error
 * @param given - the list of the client
 * @param stored - the stored value
 * @param schema - the schema of the list
 * @param root - the schema holding the definitions
 * @returns the items to follow, each with its stored item and their schema
 * @throws BadRequest when a stored item that is not matched holds a value a client cannot write: it would be erased
 */
function matchItems(name: string, given: any[], stored: any, schema: any, root: any): [any, any, any][] {
  const matched: [any, any, any][] = [];
  const kept: any[] = Array.isArray(stored) ? stored : [];
  for (const node of branchesOf(schema, root).filter(branch => holdsAttributes(branch.items))) {
    const declared = branchesOf(node.items, root).flatMap(branch => Object.keys(branch.properties ?? {}));
    const key = ITEM_KEYS.find(candidate => declared.includes(candidate));
    kept.forEach((item, index) => {
      const written = given[index];
      const same =
        holdsAttributes(item) &&
        holdsAttributes(written) &&
        (key === undefined || storedValue(item, key) === written[key]);
      if (same) {
        matched.push([written, item, node.items]);
      } else if (holdsProtectedValue(item, node.items, root)) {
        throw new WebdaError.BadRequest(
          `'${name}': the item ${index} holds values only the server writes, ` +
            `it cannot be removed, moved or replaced by an update` +
            (key ? ` (write it at the same place with the same '${key}')` : "")
        );
      }
    });
  }
  return matched;
}

/**
 * Give back to the input of an update what the stored object holds, below its attributes, in the properties a client
 * cannot write: the ones a schema of the model marks `serverOnly` or `readOnly`, at any depth
 *
 * An update replaces an attribute by its value. These properties are not in the input schema, so the value of a client
 * never has them: written as is, it would erase them. They are copied from the stored object, and a value a client
 * still sent for one of them is replaced or removed. The attributes of the model itself are not concerned
 * ({@link getServerOnlyAttributes}, {@link getReadOnlyAttributes}): an update leaves out the ones it does not write.
 *
 * Objects are followed, and the values of a record by their key. An item of a list is the stored one at the same place,
 * with the same `uuid` or `id` when the items declare one: it keeps what the stored one holds. A new item has nothing
 * to keep, and a stored item that holds such a value has to be written again at its place: a list that removes, moves
 * or replaces it is refused, as the value would be erased. Code of the server that writes the model is not concerned.
 * @param model - the model class
 * @param input - the input, sanitized, modified in place
 * @param stored - the stored object
 * @returns the input
 * @throws BadRequest when the input erases a value a client cannot write, held by an item of a list
 */
export function keepNestedProtected<T = any>(model: any, input: T, stored: any): T {
  let schemas: Record<string, any> = {};
  try {
    schemas = useModelMetadata(model)?.Schemas ?? {};
  } catch {
    // No metadata: nothing is known to be protected
  }
  const roots = new Set<any>([...Object.values(schemas), ...serverOnlySchemas(model)]);
  // Not recursive: the depth of the input is not limited by the stack
  const pending: [input: any, stored: any, schema: any, root: any, top: boolean][] = [];
  if (holdsAttributes(input) && holdsAttributes(stored)) {
    roots.forEach(root => pending.push([input, stored, root, root, true]));
  }
  while (pending.length) {
    const [given, kept, schema, root, top] = pending.pop()!;
    // What a value of the input holds is followed with its stored value: an object as is, a list item by item
    const follow = (name: string, described: any) => {
      const value = given[name];
      if (holdsAttributes(value)) {
        const below = storedValue(kept, name);
        if (holdsAttributes(below)) pending.push([value, below, described, root, false]);
      } else if (Array.isArray(value)) {
        for (const [item, keptItem, items] of matchItems(name, value, storedValue(kept, name), described, root)) {
          pending.push([item, keptItem, items, root, false]);
        }
      }
    };
    for (const node of branchesOf(schema, root)) {
      const properties: Record<string, any> = node.properties ?? {};
      for (const [name, property] of Object.entries<any>(properties)) {
        const isProtected = isProtectedProperty(property);
        if (isProtected && !top) {
          const value = storedValue(kept, name);
          if (value !== undefined) {
            given[name] = value;
          } else {
            delete given[name];
          }
        } else if (!isProtected) {
          follow(name, property);
        }
      }
      if (node.additionalProperties && typeof node.additionalProperties === "object") {
        Object.keys(given)
          .filter(key => !Object.hasOwn(properties, key))
          .forEach(name => follow(name, node.additionalProperties));
      }
    }
  }
  return input;
}

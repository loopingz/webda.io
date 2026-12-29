/**
 * The `@serverOnly` attributes of a model, as a schema — the `ServerOnly`
 * entry of its `Schemas` in `webda.module.json`.
 *
 * A `@serverOnly` attribute is stored and never sent to a client. What is
 * stored is described by `Stored`, but that schema follows `toJSON()` when
 * the model declares one, and its return type says nothing of the
 * attributes of the class. The runtime needs them whatever the model
 * overrides, so they are recorded on their own: the declared shape of the
 * model, reduced to the properties that are `@serverOnly` and to the path
 * leading to one (a behavior, an object, the items of an array...).
 */
import type { JSONSchema7 } from "./types.ts";

/** A schema node, with the Webda annotations. */
type SchemaNode = Record<string, any>;

/** The keywords holding one sub-schema per alternative. */
const BRANCHES = ["anyOf", "oneOf", "allOf"] as const;

/**
 * The name of the definition a `$ref` points to.
 * @param ref - the reference
 * @param definitions - the definitions of the schema
 * @returns the key of the definition, undefined when it is not one of the schema
 */
function definitionName(ref: unknown, definitions: Record<string, SchemaNode>): string | undefined {
  if (typeof ref !== "string" || !ref.startsWith("#/definitions/")) return undefined;
  const raw = ref.slice("#/definitions/".length);
  const decoded = decodeURIComponent(raw);
  return Object.hasOwn(definitions, decoded) ? decoded : Object.hasOwn(definitions, raw) ? raw : undefined;
}

/**
 * The sub-schemas of a node, with the keyword and position holding each.
 * @param node - the schema node
 * @returns the sub-schemas
 */
function children(node: SchemaNode): { keyword: string; key?: string | number; schema: SchemaNode }[] {
  const found: { keyword: string; key?: string | number; schema: SchemaNode }[] = [];
  for (const [key, schema] of Object.entries<SchemaNode>(node.properties ?? {})) {
    found.push({ keyword: "properties", key, schema });
  }
  if (Array.isArray(node.items)) {
    node.items.forEach((schema: SchemaNode, key: number) => found.push({ keyword: "items", key, schema }));
  } else if (node.items && typeof node.items === "object") {
    found.push({ keyword: "items", schema: node.items });
  }
  if (node.additionalProperties && typeof node.additionalProperties === "object") {
    found.push({ keyword: "additionalProperties", schema: node.additionalProperties });
  }
  for (const keyword of BRANCHES) {
    (node[keyword] ?? []).forEach((schema: SchemaNode, key: number) => found.push({ keyword, key, schema }));
  }
  return found.filter(child => child.schema && typeof child.schema === "object");
}

/**
 * Reduce a schema to its `@serverOnly` properties and to the path leading to them.
 *
 * The result is a schema too: `properties`, `items`, `additionalProperties`, `anyOf`/`oneOf`/`allOf` and
 * `$ref` keep their meaning, so a value is walked along it like along the full schema. A `serverOnly` property
 * is reduced to its marker (with `critical` for a `@critical` one), and a definition is kept when it holds one, directly or through another definition:
 * a type referencing itself keeps its reference.
 * @param schema - the schema of the declared shape, converted with its `@serverOnly` properties
 * @returns the reduced schema, undefined when nothing is `@serverOnly`
 */
export function pruneServerOnly(schema: JSONSchema7): JSONSchema7 | undefined {
  const definitions: Record<string, SchemaNode> = (schema as SchemaNode).definitions ?? {};

  // The definitions holding a server-only property: grown until a pass adds none, so that the definitions
  // referencing each other settle whatever their order
  const holders = new Set<string>();
  /**
   * Whether a node holds a server-only property, given the definitions known to hold one.
   * @param node - the schema node
   * @returns true when it does
   */
  const holds = (node: SchemaNode): boolean => {
    if (node.serverOnly === true) return true;
    const name = definitionName(node.$ref, definitions);
    if (name !== undefined && holders.has(name)) return true;
    return children(node).some(child => holds(child.schema));
  };
  for (let grown = true; grown;) {
    grown = false;
    for (const [name, definition] of Object.entries(definitions)) {
      if (!holders.has(name) && holds(definition)) {
        holders.add(name);
        grown = true;
      }
    }
  }

  /**
   * Reduce a node.
   * @param node - the schema node
   * @returns the reduced node, undefined when it holds no server-only property
   */
  const prune = (node: SchemaNode): SchemaNode | undefined => {
    if (node.serverOnly === true)
      return node.critical === true ? { serverOnly: true, critical: true } : { serverOnly: true };
    if (!holds(node)) return undefined;
    const reduced: SchemaNode = {};
    if (definitionName(node.$ref, definitions) !== undefined) reduced.$ref = node.$ref;
    for (const child of children(node)) {
      const kept = prune(child.schema);
      if (child.keyword === "properties") {
        if (kept) (reduced.properties ??= {})[child.key as string] = kept;
      } else if (child.keyword === "items" && child.key !== undefined) {
        // A tuple keeps the position of its items
        if (kept) (reduced.items ??= (node.items as SchemaNode[]).map(() => ({})))[child.key as number] = kept;
      } else if (child.key !== undefined) {
        if (kept) (reduced[child.keyword] ??= []).push(kept);
      } else if (kept) {
        reduced[child.keyword] = kept;
      }
    }
    return reduced;
  };

  const { definitions: _definitions, ...root } = schema as SchemaNode;
  const reduced = prune(root);
  if (!reduced) return undefined;
  const kept = [...holders].sort().map(name => [name, prune(definitions[name])!] as const);
  return (kept.length ? { ...reduced, definitions: Object.fromEntries(kept) } : reduced) as JSONSchema7;
}

/**
 * Remove from a schema the attributes another one keeps for the server, at any depth: what the default `toDTO()` does
 * to the value the schema describes.
 *
 * A definition is described differently where something is removed from it: it is copied there, and kept as it is
 * elsewhere.
 * @param schema - the schema of the value
 * @param serverOnly - the `ServerOnly` schema of the model
 * @returns the schema without these attributes, the same one when it has none
 */
export function removeServerOnly(schema: JSONSchema7, serverOnly: JSONSchema7): JSONSchema7 {
  const definitions: Record<string, SchemaNode> = { ...((schema as SchemaNode).definitions ?? {}) };
  const keptDefinitions: Record<string, SchemaNode> = (serverOnly as SchemaNode).definitions ?? {};
  const ids = new Map<SchemaNode, number>();
  const copies = new Map<string, string>();
  let removed = false;

  /**
   * The nodes saying what is removed at one place, with the ones they refer to.
   * @param places - the nodes
   * @returns the nodes, without the ones only referring to another: the same place gives the same nodes
   */
  const resolve = (places: (SchemaNode | undefined)[]): SchemaNode[] => {
    const found = new Set(places.filter(place => place !== undefined));
    for (const place of found) {
      if (!ids.has(place)) ids.set(place, ids.size);
      const name = definitionName(place.$ref, keptDefinitions);
      if (name !== undefined) found.add(keptDefinitions[name]);
      BRANCHES.flatMap(keyword => place[keyword] ?? []).forEach(branch => found.add(branch));
    }
    return [...found].filter(place => Object.keys(place).some(keyword => keyword !== "$ref"));
  };

  /**
   * Remove the attributes from a node.
   * @param node - the node
   * @param places - what is removed at this place
   * @returns the node, a copy when something may be removed below it
   */
  const reduce = (node: SchemaNode, places: (SchemaNode | undefined)[]): SchemaNode => {
    const known = resolve(places);
    if (!known.length) return node;
    const reduced: SchemaNode = { ...node };
    const name = definitionName(node.$ref, definitions);
    if (name !== undefined) {
      const key = JSON.stringify([name, ...known.map(place => ids.get(place)!).sort()]);
      if (!copies.has(key)) {
        const copy = `${name}$public${copies.size || ""}`;
        // Known before it is filled: a definition can hold itself
        copies.set(key, copy);
        definitions[copy] = reduce(definitions[name], known);
      }
      reduced.$ref = `#/definitions/${encodeURIComponent(copies.get(key)!)}`;
    }
    if (node.properties) {
      reduced.properties = {};
      for (const [property, value] of Object.entries<SchemaNode>(node.properties)) {
        const held = known.map(place =>
          Object.hasOwn(place.properties ?? {}, property) ? place.properties[property] : place.additionalProperties
        );
        if (held.some(place => place?.serverOnly === true)) removed = true;
        else reduced.properties[property] = reduce(value, held);
      }
      reduced.required = node.required?.filter((property: string) => Object.hasOwn(reduced.properties, property));
    }
    if (node.items) {
      const items = (index?: number) =>
        known.flatMap(({ items: kept }) => (Array.isArray(kept) && index !== undefined ? kept[index] : kept));
      reduced.items = Array.isArray(node.items)
        ? node.items.map((item, index) => reduce(item, items(index)))
        : reduce(node.items, items());
    }
    if (node.additionalProperties && typeof node.additionalProperties === "object") {
      reduced.additionalProperties = reduce(
        node.additionalProperties,
        known.map(place => place.additionalProperties)
      );
    }
    for (const keyword of BRANCHES) {
      if (node[keyword]) reduced[keyword] = node[keyword].map((branch: SchemaNode) => reduce(branch, known));
    }
    return reduced;
  };

  const { definitions: _definitions, ...root } = schema as SchemaNode;
  const result = reduce(root, [serverOnly as SchemaNode]);
  if (!removed) return schema;
  // The definitions still in use, from the root
  const used = new Set<string>();
  /**
   * Keep the definitions a node refers to.
   * @param node - the node
   */
  const keep = (node: SchemaNode): void => {
    const name = definitionName(node.$ref, definitions);
    if (name !== undefined && !used.has(name)) {
      used.add(name);
      keep(definitions[name]);
    }
    children(node).forEach(child => keep(child.schema));
  };
  keep(result);
  if (used.size) result.definitions = Object.fromEntries([...used].sort().map(name => [name, definitions[name]]));
  return result as JSONSchema7;
}

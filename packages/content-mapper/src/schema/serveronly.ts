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
 * is reduced to its marker, and a definition is kept when it holds one, directly or through another definition:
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
    if (node.serverOnly === true) return { serverOnly: true };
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

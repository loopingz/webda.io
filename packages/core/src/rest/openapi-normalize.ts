import type { OpenAPIV3 } from "openapi-types";

const PREFIX = "#/components/schemas/";

/** The keywords of a Schema Object of OpenAPI 3.0 */
const KEYWORDS = new Set([
  "$ref",
  "title",
  "multipleOf",
  "maximum",
  "exclusiveMaximum",
  "minimum",
  "exclusiveMinimum",
  "maxLength",
  "minLength",
  "pattern",
  "maxItems",
  "minItems",
  "uniqueItems",
  "maxProperties",
  "minProperties",
  "required",
  "enum",
  "type",
  "allOf",
  "oneOf",
  "anyOf",
  "not",
  "items",
  "properties",
  "additionalProperties",
  "description",
  "format",
  "default",
  "nullable",
  "discriminator",
  "readOnly",
  "writeOnly",
  "xml",
  "externalDocs",
  "example",
  "deprecated"
]);

/** What the compiler writes in a schema that a template of a client generator can use, as vendor extensions */
const EXTENSIONS = { WebdaBehavior: "x-webda-behavior" };

/**
 * The name of a schema as a reference gives it
 * @param ref - a reference to a schema of the components
 * @returns the name, decoded
 */
function referenced(ref: string): string {
  let name = ref.substring(PREFIX.length);
  try {
    name = decodeURIComponent(name);
  } catch {
    // Not an encoded name
  }
  return name.replace(/~1/g, "/").replace(/~0/g, "~");
}

/**
 * Give every schema a name that OpenAPI accepts (`^[a-zA-Z0-9._-]+$`)
 * @param names - the names of the schemas
 * @returns the new name of each
 */
function validNames(names: string[]): Map<string, string> {
  const renamed = new Map<string, string>();
  const taken = new Set(names.filter(name => /^[a-zA-Z0-9._-]+$/.test(name)));
  for (const name of names) {
    if (taken.has(name) && !renamed.has(name)) {
      renamed.set(name, name);
      continue;
    }
    const base =
      name
        .replace(/\//g, ".")
        .replace(/[^a-zA-Z0-9._-]+/g, "_")
        .replace(/^_+|_+$/g, "") || "Schema";
    let valid = base;
    for (let i = 2; taken.has(valid); i++) valid = `${base}_${i}`;
    taken.add(valid);
    renamed.set(name, valid);
  }
  return renamed;
}

/**
 * Keep in a schema what OpenAPI 3.0 knows, and translate what JSON Schema says another way
 * @param node - a schema, changed in place
 */
function toSchemaObject(node: any): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    node.forEach(toSchemaObject);
    return;
  }
  if (node.const !== undefined) node.enum ??= [node.const];
  if (Array.isArray(node.examples) && node.examples.length) node.example ??= node.examples[0];
  for (const bound of ["Maximum", "Minimum"]) {
    const exclusive = node[`exclusive${bound}`];
    if (typeof exclusive === "number") {
      node[bound.toLowerCase()] = exclusive;
      node[`exclusive${bound}`] = true;
    }
  }
  if (Array.isArray(node.type) || node.type === "null") {
    const types = [node.type].flat().filter((type: string) => type !== "null");
    if (types.length !== node.type.length) node.nullable = true;
    if (types.length === 1) node.type = types[0];
    else delete node.type;
  }
  for (const [keyword, extension] of Object.entries(EXTENSIONS)) {
    if (node[keyword] !== undefined) node[extension] = node[keyword];
  }
  for (const key of Object.keys(node)) {
    if (!KEYWORDS.has(key) && !key.startsWith("x-")) delete node[key];
  }
  Object.values(node.properties ?? {}).forEach(toSchemaObject);
  for (const key of ["items", "additionalProperties", "not", "allOf", "anyOf", "oneOf"]) toSchemaObject(node[key]);
}

/**
 * Call back for every schema a part of the paths holds
 * @param node - a part of the paths
 * @param each - called with each schema
 */
function schemasOf(node: any, each: (schema: any) => void): void {
  if (!node || typeof node !== "object") return;
  for (const [key, value] of Object.entries(node)) {
    if (key === "schema") each(value);
    else schemasOf(value, each);
  }
}

/**
 * Make an exported document one that the tools of OpenAPI accept: schema names they can use as type names,
 * references that resolve, and only the keywords of OpenAPI 3.0 in the schemas
 *
 * A reference to a schema that is not in the document becomes a schema that accepts anything.
 * @param openapi - the document, changed in place except for its paths, which are replaced by a copy
 * @param aliases - other names the references use for a schema, as the identifier of a model for its short name
 * @returns the document
 */
export function normalizeOpenAPI(
  openapi: OpenAPIV3.Document,
  aliases: Record<string, string> = {}
): OpenAPIV3.Document {
  const schemas: Record<string, any> = openapi.components?.schemas ?? {};
  const names = validNames(Object.keys(schemas));
  const renamed: Record<string, any> = {};
  for (const [name, schema] of Object.entries(schemas)) renamed[names.get(name)!] = schema;
  const resolve = (node: any) => {
    if (!node || typeof node !== "object") return;
    if (typeof node.$ref === "string" && node.$ref.startsWith(PREFIX)) {
      const name = referenced(node.$ref);
      const target = names.get(name) ?? names.get(aliases[name]);
      if (target) {
        node.$ref = PREFIX + target;
      } else {
        delete node.$ref;
        node.description ??= name;
      }
    }
    Object.values(node).forEach(resolve);
  };
  // The paths are the ones the routes hold: the next export starts from them again
  openapi.paths = JSON.parse(JSON.stringify(openapi.paths));
  resolve(renamed);
  resolve(openapi.paths);
  Object.values(renamed).forEach(toSchemaObject);
  schemasOf(openapi.paths, toSchemaObject);
  openapi.components = { ...openapi.components, schemas: renamed };
  return openapi;
}

import { serverOnlyBelow, serverOnlyPlace, serverOnlySchemas, type ServerOnlyPlace } from "@webda/models";
import { useModelMetadata } from "../core/hooks.js";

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

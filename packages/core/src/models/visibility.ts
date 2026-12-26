import { serverOnlySchemas } from "@webda/models";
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

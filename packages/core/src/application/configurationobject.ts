/**
 * Check if a value is an object of a configuration: its children are parameters
 *
 * The maps of a YAML file are not plain objects, they keep a link to the document. The other class instances
 * (SecretString, Duration...) are values.
 *
 * @param value - the value to test
 * @returns true for a plain object, an object without prototype, or a map of a document
 */
export function isConfigurationObject(value: any): value is Record<string, any> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null || value["$$target"] !== undefined;
}

/**
 * Copy the objects and the lists of a configuration, without their link to the YAML document they come from
 *
 * Every other value is kept as it is.
 *
 * @param configuration - the configuration
 * @returns the copy
 */
export function copyConfiguration<T>(configuration: T): T {
  const copy = (value: any): any => {
    if (Array.isArray(value)) {
      return Array.from(value, copy);
    }
    return isConfigurationObject(value)
      ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copy(item)]))
      : value;
  };
  return copy(configuration);
}

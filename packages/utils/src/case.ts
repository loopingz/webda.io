/**
 * Transform the name of the model to be used in the URL
 *
 * @see https://blog.boot.dev/clean-code/casings-in-coding/#:~:text=%F0%9F%94%97%20Camel%20Case,Go
 */
export type TransformCaseType =
  "none" | "camelCase" | "ENV_VAR" | "snake_case" | "PascalCase" | "kebab-case" | "UPPERCASE" | "lowercase";

/**
 * Transform a string to a different case style.
 *
 * @param name - The input string to transform
 * @param newCase - The target case style to apply
 * @returns The transformed string, or the original string unchanged if `newCase` is `"none"` or `"UPPERCASE"`
 */
export function TransformCase(name: string, newCase: TransformCaseType) {
  if (newCase === "camelCase") {
    return name.substring(0, 1).toLowerCase() + name.substring(1).replace(/_(.)/g, (match, p1) => p1.toUpperCase());
  } else if (newCase === "lowercase") {
    return name.toLowerCase();
  } else if (newCase === "snake_case") {
    return (
      name[0].toLowerCase() +
      name
        .slice(1)
        .replace(/-/g, "_")
        .replace(/[^_]([A-Z])/g, l => {
          return `${l[0]}_${l[1].toLowerCase()}`;
        })
        .toLowerCase()
    );
  } else if (newCase === "ENV_VAR") {
    return (
      name[0].toUpperCase() +
      name
        .slice(1)
        .replace(/-/g, "_")
        .replace(/[^_]([A-Z])/g, l => {
          return `${l[0]}_${l[1].toUpperCase()}`;
        })
        .toUpperCase()
    );
  } else if (newCase === "PascalCase") {
    return name[0].toUpperCase() + name.slice(1).replace(/[-_][a-zA-Z0-9]/g, l => l[1].toUpperCase());
  } else if (newCase === "kebab-case") {
    return (
      name[0].toLowerCase() +
      name
        .slice(1)
        .replace(/_/g, "-")
        .replace(/[^-]([A-Z])/g, l => {
          return `${l[0]}-${l[1].toLowerCase()}`;
        })
        .toLowerCase()
    );
  }
  return name;
}

/**
 * Build the segment of an operation id from an attribute name
 *
 * An operation id only takes capitalised alphanumeric segments (`Job.Outputs.Attach`), while an attribute can be
 * any identifier: its leading characters that are not letters are dropped, the remaining separators are
 * camel-cased, and the result is capitalised (`_outputs` gives `Outputs`, `__my_files` gives `MyFiles`).
 *
 * The segment is only a name: it cannot be turned back into the attribute.
 *
 * @param name - The attribute name
 * @returns The operation id segment
 * @throws Error when the name contains no ASCII letter
 */
export function operationIdSegment(name: string): string {
  const segment = name
    .replace(/^[^A-Za-z]+/, "")
    .split(/[^A-Za-z0-9]+/)
    .map(part => part.substring(0, 1).toUpperCase() + part.substring(1))
    .join("");
  if (!segment) {
    throw new Error(`Cannot build an operation id from "${name}": "${name}" contains no ASCII letter`);
  }
  return segment;
}

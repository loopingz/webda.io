import { useParameters } from "../application/hooks.js";

/**
 * A limit on the client input, read from the parameters of the application
 * @param name - the parameter
 * @param defaultValue - the limit without application, or when the parameter is not a positive number
 * @returns the limit
 */
export function getInputLimit(
  name: "maxInputDepth" | "maxMarkdownLength" | "maxValidationTime",
  defaultValue: number
): number {
  let configured: unknown;
  try {
    configured = useParameters()?.[name];
  } catch {
    // Outside an application
  }
  return typeof configured === "number" && configured > 0 ? configured : defaultValue;
}

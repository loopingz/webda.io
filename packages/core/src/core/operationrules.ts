import { useLog } from "@webda/workout";
import type { AbstractService } from "./icore.js";
import { useInstanceStorage } from "./instancestorage.js";

/**
 * A rule of the configuration or of the code that names operations: a policy, a feature flag, an exposure list...
 */
export interface OperationRule {
  /** What to call the rule in the messages, e.g. `the scope of IAM` */
  name: string;
  /** The operations it names, in the syntax of `matches` */
  patterns: string[];
  /**
   * Whether an operation is named by a pattern, with the function that applies the rule
   */
  matches: (operationId: string, pattern: string) => boolean;
  /** The operations it does not name are open: it must still name an operation that changed id */
  restricts?: boolean;
  /** It can name the operations of another application, or it only opens what it names: warn instead of failing */
  optional?: boolean;
}

/**
 * An operation id a service submits to the feature flags, the scopes and the authorizers
 */
export interface CheckedOperation {
  /** The id, registered or not */
  id: string;
  /** The id the service submitted in a previous version */
  previousId?: string;
}

/**
 * What the rules name wrongly
 */
export interface OperationRulesReport {
  /** The rules that must be fixed */
  errors: string[];
  /** The rules that may be right in another application */
  warnings: string[];
}

/**
 * Return the ids that an operation does not have but could be given: the singular, plural or class name of its model
 * @param checked - the ids submitted by the services
 * @param known - the ids that exist
 * @returns the wrong ids, each with the right one
 */
function getMistakenIds(checked: CheckedOperation[], known: Set<string>): [mistaken: string, id: string][] {
  const mistaken: [string, string][] = [];
  for (const { id, previousId } of checked) {
    if (previousId) mistaken.push([previousId, id]);
  }
  for (const [id, { context }] of Object.entries(useInstanceStorage().operations)) {
    const metadata = context?.model?.Metadata;
    if (!metadata) continue;
    const action = id.substring(id.indexOf("."));
    for (const name of [metadata.Identifier.split("/").pop(), metadata.Plural]) {
      mistaken.push([`${name}${action}`, id]);
    }
  }
  return mistaken.filter(([id]) => !known.has(id));
}

/**
 * Find the rules that name an operation that does not exist, or that miss an operation because its id changed
 * @param rules - the rules
 * @param services - the services of the application, for the ids they submit
 * @returns the messages, with the id to use when it is known
 */
export function verifyOperationRules(
  rules: OperationRule[],
  services: { [name: string]: AbstractService }
): OperationRulesReport {
  const report: OperationRulesReport = { errors: [], warnings: [] };
  const checked = Object.values(services).flatMap(service => service?.getCheckedOperations() ?? []);
  const known = new Set([...Object.keys(useInstanceStorage().operations), ...checked.map(({ id }) => id)]);
  const mistaken = getMistakenIds(checked, known);
  const renamed = checked.filter(({ previousId }) => previousId && !known.has(previousId));
  for (const { name, patterns, matches, restricts, optional } of rules) {
    const messages = optional ? report.warnings : report.errors;
    const unknown = patterns.filter(
      // A pattern that matches an empty id is a catch-all, it names nothing
      pattern => !matches("", pattern) && ![...known].some(id => matches(id, pattern))
    );
    for (const pattern of unknown) {
      const ids = new Set(mistaken.filter(([id]) => matches(id, pattern)).map(([, id]) => id));
      messages.push(
        `${name} names ${pattern}, which is not a registered operation${ids.size ? `: use ${[...ids].join(", ")}` : ""}`
      );
    }
    if (!restricts) continue;
    const names = (id: string) => patterns.some(pattern => !unknown.includes(pattern) && matches(id, pattern));
    for (const { id, previousId } of renamed) {
      if (names(previousId!) && !names(id)) {
        messages.push(`${name} covers ${previousId}, which is now ${id}: add ${id}, or name each operation it covers`);
      }
    }
  }
  return report;
}

/**
 * Log the rules that {@link verifyOperationRules} finds, for the ones that change once the application is started
 * @param rules - the rules
 * @param services - the services of the application
 */
export function logOperationRules(rules: OperationRule[], services: { [name: string]: AbstractService }): void {
  const { errors, warnings } = verifyOperationRules(rules, services);
  errors.forEach(message => useLog("ERROR", message));
  warnings.forEach(message => useLog("WARN", message));
}

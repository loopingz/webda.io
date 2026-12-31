import { useLog } from "@webda/workout";
import type { AbstractService } from "./icore.js";
import { useParameters } from "../application/hooks.js";
import { operationPatternMatches } from "../services/featureflags.js";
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
  /**
   * The operations it does not name are open: it must still name an operation that changed id. The value names what the
   * rule belongs to, e.g. `the deny statements of IAM`: the rules with the same one are checked together
   */
  restricts?: string;
  /** It can name the operations of another application, or it only opens what it names: warn instead of failing */
  optional?: boolean;
  /** For an exclusion, the operations served without what it names: warn when it leaves some of a model it names */
  serves?: (operationId: string) => boolean;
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
 * What a rule names wrongly
 */
export interface OperationRuleFinding {
  /** The rule */
  rule: OperationRule;
  /** The patterns to correct */
  patterns: string[];
  /** The operations the rule should name, when they are known */
  operations: string[];
  /** The description of the finding */
  message: string;
}

/**
 * What the rules name wrongly
 */
export interface OperationRulesReport {
  /** What to correct in the rules, errors and warnings */
  findings: OperationRuleFinding[];
  /** The rules that must be fixed */
  errors: string[];
  /** The rules that may be right in another application */
  warnings: string[];
}

/**
 * Return the ids that a rule can name: the registered operations and the ids submitted by the services
 * @param services - the services of the application
 * @returns the ids
 */
export function getKnownOperations(services: { [name: string]: AbstractService }): Set<string> {
  const checked = Object.values(services).flatMap(service => service?.getCheckedOperations() ?? []);
  return new Set([...Object.keys(useInstanceStorage().operations!), ...checked.map(({ id }) => id)]);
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
  for (const [id, { context }] of Object.entries(useInstanceStorage().operations!)) {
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
 * Return the check of the ids that `parameters.optionalOperations` declares absent. An entry only applies while none of
 * its operations is registered: with its module, the rules are checked as the others
 * @param known - the ids that exist
 * @returns a function telling whether the pattern of a rule may name nothing
 */
function getAbsentFilter(known: Set<string>): (pattern: string) => boolean {
  const optional: string[] = useParameters()?.optionalOperations ?? [];
  const absent = optional.filter(entry => ![...known].some(id => operationPatternMatches(id, entry)));
  // Some rules are regular expressions
  return pattern => absent.some(entry => operationPatternMatches(pattern.replace(/^\^|\\|\$$/g, ""), entry));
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
  const report: OperationRulesReport = { findings: [], errors: [], warnings: [] };
  const checked = Object.values(services).flatMap(service => service?.getCheckedOperations() ?? []);
  const known = getKnownOperations(services);
  const mistaken = getMistakenIds(checked, known);
  const renamed = checked.filter(({ previousId }) => previousId && !known.has(previousId));
  const mayBeAbsent = getAbsentFilter(known);
  for (const rule of rules) {
    const { name, patterns, matches, restricts, optional, serves } = rule;
    const find = (warning: boolean, wrong: string[], operations: string[], message: string) => {
      report.findings.push({ rule, patterns: wrong, operations, message });
      (warning ? report.warnings : report.errors).push(message);
    };
    const unknown = patterns.filter(
      // A pattern that matches an empty id is a catch-all, it names nothing
      pattern => !matches("", pattern) && ![...known].some(id => matches(id, pattern))
    );
    for (const pattern of unknown) {
      const ids = [...new Set(mistaken.filter(([id]) => matches(id, pattern)).map(([, id]) => id))];
      const message = `${name} names ${pattern}, which is not a registered operation`;
      if (ids.length) {
        find(optional === true, [pattern], ids, `${message}: use ${ids.join(", ")}`);
      } else {
        find(optional === true || mayBeAbsent(pattern), [pattern], [], message);
      }
    }
    if (serves) {
      for (const pattern of patterns.filter(p => !unknown.includes(p))) {
        const left = new Set(
          mistaken.filter(([id, right]) => matches(id, pattern) && serves(right)).map(([, id]) => id)
        );
        if (left.size === 0) continue;
        const ids = [...left].join(", ");
        find(
          true,
          [pattern],
          [...left],
          `${name} names ${pattern}, which leaves ${ids} of the same model: name it too`
        );
      }
    }
    if (!restricts) continue;
    const group = rules.filter(rule => rule.restricts === restricts);
    for (const { id, previousId } of renamed) {
      const covering = patterns.filter(pattern => !unknown.includes(pattern) && matches(previousId!, pattern));
      if (covering.length === 0 || patterns.some(pattern => matches(id, pattern))) continue;
      const message = `${name} covers ${previousId}, which is now ${id}`;
      const other = group.find(candidate => candidate.patterns.some(pattern => candidate.matches(id, pattern)));
      if (other) {
        find(true, covering, [id], `${message} and only named by another rule: ${other.name}`);
      } else {
        find(false, covering, [id], `${message}: add ${id}, or name each operation it covers`);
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

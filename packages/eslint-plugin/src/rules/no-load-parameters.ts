import type { Rule } from "eslint";
import { findEnclosingClass, isServiceClass } from "../utils.js";

/**
 * Rule: no-load-parameters
 *
 * Reports a `loadParameters()` method on a Service: Webda never calls it. The parameters of a service are built from
 * its parameters class, with the literal `@default` values applied before the `load()` of that class.
 */
const rule: Rule.RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow loadParameters() in Services: it is never called; declare defaults with @default or in the load() of the parameters class",
      recommended: true
    },
    schema: [],
    messages: {
      noLoadParameters:
        "`loadParameters()` is never called. Declare literal defaults with `@default` on the parameters class and compute the others in its `load()`."
    }
  },
  /**
   * Create rule listeners
   * @param context - ESLint rule context
   * @returns Visitor listeners
   */
  create(context) {
    return {
      MethodDefinition: (node: any) => {
        if (node.static || node.key?.type !== "Identifier" || node.key.name !== "loadParameters") {
          return;
        }
        const enclosingClass = findEnclosingClass(node);
        if (enclosingClass && isServiceClass(enclosingClass)) {
          context.report({ node: node.key, messageId: "noLoadParameters" });
        }
      }
    };
  }
};

export default rule;

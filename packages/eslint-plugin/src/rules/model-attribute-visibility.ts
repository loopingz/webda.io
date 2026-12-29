import type { Rule } from "eslint";
import { findEnclosingClass, isModelClass } from "../utils.js";

/**
 * Rule: model-attribute-visibility
 *
 * Webda 3 read the visibility of a model attribute from its name: `_name` could not be set through the API and
 * `__name` never left the server. Webda 4 generates the schemas of a model from its declaration, where a name means
 * nothing. Reports a prefixed attribute that does not state its visibility: `@readOnly` (or the `readonly` modifier)
 * for `_name`, `@serverOnly` (or `@critical`, which implies it) for `__name`.
 *
 * In a behavior (a class tagged `@WebdaBehavior`) only `__name` is reported: a client never writes the state of a
 * behavior, and its `__name` attributes are stored with the model holding it.
 */
const rule: Rule.RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Require @readOnly on `_` attributes and @serverOnly on `__` attributes of a model or a behavior: the prefix alone does not keep them out of its schemas",
      recommended: true
    },
    schema: [],
    messages: {
      missingServerOnly:
        "`{{name}}` is sent to clients: the `__` prefix does not make it server-only. Add `@serverOnly` to its JSDoc (`webdac code` does it).",
      missingReadOnly:
        "`{{name}}` is accepted from clients: the `_` prefix does not make it read-only. Add `@readOnly` to its JSDoc or make it `readonly` (`webdac code` does it)."
    }
  },
  /**
   * Create rule listeners
   * @param context - ESLint rule context
   * @returns Visitor listeners
   */
  create(context) {
    const sourceCode = context.sourceCode;
    return {
      PropertyDefinition: (node: any) => {
        if (node.static || node.key?.type !== "Identifier" || !node.key.name.startsWith("_")) {
          return;
        }
        // Private and protected attributes are in no schema
        if (node.accessibility === "private" || node.accessibility === "protected") {
          return;
        }
        // A property definition is always in a class
        const enclosingClass = findEnclosingClass(node);
        const jsDoc = (target: any) =>
          sourceCode
            .getCommentsBefore(target)
            .filter(comment => comment.type === "Block" && comment.value.startsWith("*"))
            .map(comment => comment.value)
            .join("\n");
        const model = isModelClass(enclosingClass);
        if (!model) {
          // The JSDoc of an exported class, or of one with decorators, comes before the export or the decorators
          const exported = enclosingClass.parent.type.startsWith("Export") ? enclosingClass.parent : enclosingClass;
          const start = enclosingClass.decorators?.length ? enclosingClass.decorators[0] : exported;
          if (!/@WebdaBehavior\b/.test(jsDoc(start))) {
            return;
          }
        }
        // The JSDoc comes before the decorators of the attribute
        const doc = jsDoc(node.decorators?.length ? node.decorators[0] : node);
        const has = (tag: string) => new RegExp(`@${tag}\\b`).test(doc);
        if (has("serverOnly") || has("critical") || has("SchemaIgnore")) {
          return;
        }
        const name = node.key.name;
        if (name.startsWith("__")) {
          context.report({ node: node.key, messageId: "missingServerOnly", data: { name } });
        } else if (
          model &&
          !node.readonly &&
          !has("readOnly") &&
          !has("readonly") &&
          // Set by Webda, so not taken from a client
          !has("createdAt") &&
          !has("updatedAt")
        ) {
          context.report({ node: node.key, messageId: "missingReadOnly", data: { name } });
        }
      }
    };
  }
};

export default rule;

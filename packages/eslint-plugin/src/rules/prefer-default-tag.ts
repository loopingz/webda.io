import type { Rule } from "eslint";
import { findEnclosingClass, getClassExtendsName } from "../utils.js";

/**
 * Whether an expression is a constant that a `@default` tag can carry
 * @param node - the expression
 * @returns true for a string, number, boolean, null or an array of them
 */
function isLiteralDefault(node: any): boolean {
  if (node?.type === "Literal") {
    // A templated default (`${package.version}`) is resolved by the load() of the parameters
    return !node.regex && !(typeof node.value === "string" && node.value.includes("${"));
  }
  if (node?.type === "UnaryExpression" && node.operator === "-") {
    return node.argument.type === "Literal" && typeof node.argument.value === "number";
  }
  if (node?.type === "TemplateLiteral") {
    return node.expressions.length === 0 && !node.quasis[0].value.raw.includes("${");
  }
  if (node?.type === "ArrayExpression") {
    return node.elements.every((element: any) => element?.type === "Literal" && isLiteralDefault(element));
  }
  return false;
}

/**
 * Rule: prefer-default-tag
 *
 * Reports `this.x ??= <literal>` in the `load()` of a parameters class. A literal default belongs in a `@default` tag
 * on the parameter: the schema then documents it, editors show it, and Webda applies it before `load()` runs.
 */
const rule: Rule.RuleModule = {
  meta: {
    type: "suggestion",
    docs: {
      description: "Declare the literal default of a parameter with @default, not with ??= in load()",
      recommended: true
    },
    schema: [],
    messages: {
      preferDefaultTag:
        "Declare this default with `@default {{value}}` in the JSDoc of `{{name}}`: keep `load()` for values that are computed."
    }
  },
  /**
   * Create rule listeners
   * @param context - ESLint rule context
   * @returns Visitor listeners
   */
  create(context) {
    return {
      AssignmentExpression: (node: any) => {
        const target = node.left;
        if (
          node.operator !== "??=" ||
          target.type !== "MemberExpression" ||
          target.object.type !== "ThisExpression" ||
          target.computed ||
          target.property.type !== "Identifier" ||
          node.parent?.type !== "ExpressionStatement" ||
          !isLiteralDefault(node.right)
        ) {
          return;
        }
        const method = node.parent.parent?.parent?.parent;
        if (
          method?.type !== "MethodDefinition" ||
          method.static ||
          method.key?.type !== "Identifier" ||
          method.key.name !== "load"
        ) {
          return;
        }
        if (!getClassExtendsName(findEnclosingClass(method))?.endsWith("Parameters")) {
          return;
        }
        context.report({
          node,
          messageId: "preferDefaultTag",
          data: { name: target.property.name, value: context.sourceCode.getText(node.right) }
        });
      }
    };
  }
};

export default rule;

import type { Rule } from "eslint";
import { findDecorator, isServiceClass, isTestFile } from "../utils.js";

/**
 * Rule: service-bean-decorator
 *
 * Encourages decorating application Service classes with `@Bean` (or `@Modda` / `@WebdaModda` JSDoc)
 * so they are automatically registered in Webda's dependency injection container.
 */
const rule: Rule.RuleModule = {
  meta: {
    type: "suggestion",
    docs: {
      description: "Require @Bean, @Modda, or @WebdaModda on non-abstract Service classes",
      recommended: true
    },
    schema: [],
    messages: {
      missingBeanDecorator:
        "Service class '{{name}}' should be decorated with @Bean (or @Modda / @WebdaModda) for Webda DI registration."
    }
  },
  /**
   * Create rule listeners
   * @param context - ESLint rule context
   * @returns Visitor listeners
   */
  create(context) {
    if (isTestFile(context.filename)) {
      return {};
    }
    const sourceCode = context.sourceCode;
    return {
      ClassDeclaration: (node: any) => {
        if (node.abstract || !node.id?.name) {
          return;
        }
        const isExported =
          node.parent?.type === "ExportNamedDeclaration" || node.parent?.type === "ExportDefaultDeclaration";
        if (!isExported || !isServiceClass(node)) {
          return;
        }
        if (findDecorator(node, ["Bean", "Modda"])) {
          return;
        }
        const target = node.decorators?.length ? node.decorators[0] : node.parent;
        const jsDoc = sourceCode
          .getCommentsBefore(target)
          .filter(comment => comment.type === "Block" && comment.value.startsWith("*"))
          .map(comment => comment.value)
          .join("\n");
        if (/@WebdaModda\b/.test(jsDoc)) {
          return;
        }
        context.report({
          node: node.id,
          messageId: "missingBeanDecorator",
          data: { name: node.id.name }
        });
      }
    };
  }
};

export default rule;

import type { Rule } from "eslint";
import { getClassExtendsName, isTestFile, walk } from "../utils.js";

/**
 * Whether the class name looks like a Webda Service or Store
 * @param name - Class name
 * @returns True for `*Service` / `*Store` names that are not their parameters
 */
function hasServiceName(name: string): boolean {
  return (name.endsWith("Service") || name.endsWith("Store")) && !name.endsWith("Parameters");
}

/**
 * Whether a class extends Webda's `Service`, from the type checker: walks every base class
 * @param checker - TypeScript type checker
 * @param tsNode - TypeScript node of the instantiated expression (the `new` callee)
 * @returns True or false when the checker resolves the class, undefined when it cannot tell
 */
export function extendsServiceByType(checker: any, tsNode: any): boolean | undefined {
  const constructorType = checker.getTypeAtLocation(tsNode);
  const signatures = constructorType?.getConstructSignatures?.() ?? [];
  if (!signatures.length) {
    return undefined;
  }
  const seen = new Set<any>();
  const queue = [signatures[0].getReturnType()];
  while (queue.length) {
    const type = queue.shift();
    if (!type || seen.has(type)) {
      continue;
    }
    seen.add(type);
    if (type.getSymbol?.()?.getName?.() === "Service") {
      return true;
    }
    queue.push(...(checker.getBaseTypes(type) ?? []));
  }
  return false;
}

/**
 * Rule: no-manual-service-instantiation
 *
 * Prevents manually instantiating Webda Services or Stores with `new FooService(...)`
 * or `new FooStore(...)`. Services should be obtained via dependency injection
 * (`@Bean`, `@Inject`, or `this.getService(...)`).
 *
 * Whether a class is a Service is decided, in order, by:
 * 1. its declaration in the same file: it extends `Service`/`Store`/`*Service`/`*Store`;
 * 2. the type checker, when the file is linted with type information (`parserOptions.projectService`):
 *    a base class named `Service`;
 * 3. otherwise its name (`*Service` / `*Store`), which also flags plain helper classes named so:
 *    list those in `allowedClasses` or lint with type information.
 */
const rule: Rule.RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow manual instantiation of Webda Services/Stores; use Dependency Injection instead",
      recommended: true
    },
    schema: [
      {
        type: "object",
        properties: {
          allowedClasses: {
            type: "array",
            items: { type: "string" }
          }
        },
        additionalProperties: false
      }
    ],
    messages: {
      noManualNew:
        "Do not manually instantiate '{{name}}' with `new`. Use Dependency Injection (@Bean, @Inject, or this.getService()) instead."
    }
  },
  /**
   * Create rule listeners
   * @param context - ESLint rule context
   * @returns Visitor listeners
   */
  create(context) {
    const filename = context.filename;
    if (isTestFile(filename)) {
      return {};
    }
    const allowed = new Set<string>(context.options?.[0]?.allowedClasses || ["ServiceParameters"]);
    const parserServices: any = context.sourceCode.parserServices;
    const checker =
      parserServices?.program && parserServices.esTreeNodeToTSNodeMap
        ? parserServices.program.getTypeChecker()
        : undefined;
    /** Superclass name of each class declared in this file */
    const localClasses = new Map<string, string | undefined>();

    /**
     * Whether a class declared in this file is a Service, following its local superclasses
     * @param name - Class name
     * @returns True if it extends a Service or Store
     */
    const isLocalService = (name: string): boolean => {
      const seen = new Set<string>();
      let current: string | undefined = name;
      while (current && localClasses.has(current) && !seen.has(current)) {
        seen.add(current);
        current = localClasses.get(current);
      }
      // `current` is now the first superclass declared elsewhere (or none)
      return current !== undefined && current !== name && hasServiceName(current);
    };

    return {
      Program: (program: any) => {
        walk(program, (node: any) => {
          if ((node.type === "ClassDeclaration" || node.type === "ClassExpression") && node.id?.name) {
            localClasses.set(node.id.name, getClassExtendsName(node));
          }
        });
      },
      NewExpression: (node: any) => {
        const callee = node.callee;
        let className: string | undefined;
        if (callee?.type === "Identifier") {
          className = callee.name;
        } else if (callee?.type === "MemberExpression" && callee.property?.type === "Identifier") {
          className = callee.property.name;
        }
        if (!className || allowed.has(className)) {
          return;
        }
        let isService: boolean | undefined;
        if (callee.type === "Identifier" && localClasses.has(className)) {
          isService = isLocalService(className);
        } else if (checker) {
          isService = extendsServiceByType(checker, parserServices.esTreeNodeToTSNodeMap.get(callee));
        }
        if (isService ?? hasServiceName(className)) {
          context.report({
            node,
            messageId: "noManualNew",
            data: { name: className }
          });
        }
      }
    };
  }
};

export default rule;

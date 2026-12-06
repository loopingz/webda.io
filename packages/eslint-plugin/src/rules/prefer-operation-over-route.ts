import type { Rule } from "eslint";
import { findDecorator, findEnclosingClass, getCalleeName, isModelClass, walk } from "../utils.js";

/**
 * WebContext calls that only a route can make: the raw body, response headers and status, redirects and streams
 */
const RAW_HTTP_CALLS = [
  "getRawBody",
  "getRawBodyAsString",
  "getRawInput",
  "getRawInputAsString",
  "getRawStream",
  "getOutputStream",
  "writeHead",
  "setHeader",
  "redirect",
  "pipe"
];

/**
 * HTTP methods of a `@Route(path, methods)` decorator, upper-cased
 * @param decorator - The @Route decorator node
 * @returns The literal methods, empty when absent or not literal
 */
function getRouteMethods(decorator: any): string[] {
  const arg = decorator.expression?.type === "CallExpression" ? decorator.expression.arguments?.[1] : undefined;
  const elements = arg?.type === "ArrayExpression" ? arg.elements : [arg];
  return elements
    .filter((element: any) => element?.type === "Literal" && typeof element.value === "string")
    .map((element: any) => element.value.toUpperCase());
}

/**
 * Rule: prefer-operation-over-route
 *
 * Encourages using `@Operation()` (or `@Action()` on models) instead of low-level `@Route()`,
 * so Webda can generate typed OpenAPI schemas, operations metadata, and sealed clients.
 *
 * A route that needs what an operation cannot give is left alone: one that reads the raw body,
 * sets the status or headers, redirects or streams (see `RAW_HTTP_CALLS`, extended with the
 * `rawHttpCalls` option), and a `HEAD` route.
 */
const rule: Rule.RuleModule = {
  meta: {
    type: "suggestion",
    docs: {
      description: "Prefer @Operation() or @Action() over raw @Route() for typed operations and OpenAPI generation",
      recommended: true
    },
    schema: [
      {
        type: "object",
        properties: {
          rawHttpCalls: {
            type: "array",
            items: { type: "string" }
          }
        },
        additionalProperties: false
      }
    ],
    messages: {
      preferOperation: "Prefer @Operation() over @Route() on services for typed OpenAPI/operations support.",
      preferAction: "Prefer @Action() or @Operation() over @Route() on model methods."
    }
  },
  /**
   * Create rule listeners
   * @param context - ESLint rule context
   * @returns Visitor listeners
   */
  create(context) {
    const rawCalls = new Set([...RAW_HTTP_CALLS, ...(context.options?.[0]?.rawHttpCalls ?? [])]);
    return {
      MethodDefinition: (node: any) => {
        const routeDec = findDecorator(node, "Route");
        if (!routeDec) {
          return;
        }
        if (getRouteMethods(routeDec).includes("HEAD")) {
          return;
        }
        let needsRoute = false;
        walk(node.value?.body, (child: any) => {
          if (child.type === "CallExpression" && rawCalls.has(getCalleeName(child) ?? "")) {
            needsRoute = true;
          }
        });
        if (needsRoute) {
          return;
        }
        const enclosingClass = findEnclosingClass(node);
        const onModel = isModelClass(enclosingClass);
        context.report({
          node: routeDec,
          messageId: onModel ? "preferAction" : "preferOperation"
        });
      }
    };
  }
};

export default rule;

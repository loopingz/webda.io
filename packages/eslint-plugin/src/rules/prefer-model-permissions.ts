import type { Rule } from "eslint";
import { findDecorator, findEnclosingClass, getCalleeName, hasJsDocTag, isServiceClass, walk } from "../utils.js";

/**
 * Calls that check the caller by hand: `this.caller()`, `this.owned(...)`, `assertOwner(...)`...
 */
const DEFAULT_GUARDS = [
  "caller",
  "owned",
  "assertAllowed",
  "assertOwner",
  "assertOwned",
  "checkOwner",
  "ensureOwner",
  "requireOwner"
];

/**
 * Fields compared with the caller in a hand-written ownership check: `object.owner !== userId`
 */
const DEFAULT_OWNER_FIELDS = ["owner", "ownerId", "userId", "createdBy"];

/**
 * Calls that delegate the decision to the model's own `canAct` / `getPermissionQuery`: the right way
 */
const MODEL_PERMISSION_CALLS = [
  "checkModelPermission",
  "checkModelActionPermission",
  "queryModelWithPermissions",
  "canAct",
  "checkAct"
];

/**
 * Static model API whose receiver is a model class: `Task.create`, `Task.ref(uuid)`, `Task.query(...)`
 */
const MODEL_STATIC_CALLS = new Set(["create", "ref", "query", "iterate", "getRepository"]);

/**
 * Global classes with a `create`/`ref`/`query`-like static that are not models
 */
const NOT_MODELS = new Set([
  "Array",
  "Buffer",
  "Date",
  "Intl",
  "JSON",
  "Map",
  "Math",
  "Number",
  "Object",
  "Promise",
  "Reflect",
  "Set",
  "String",
  "Symbol",
  "URL"
]);

/**
 * Collect the body of a method and of the same-class methods it calls through `this.x()`, transitively
 * @param classNode - The enclosing class
 * @param method - The operation's MethodDefinition
 * @returns The function bodies that run for the operation
 */
function reachableBodies(classNode: any, method: any): any[] {
  const methods = new Map<string, any>();
  for (const member of classNode.body.body) {
    if (member.type === "MethodDefinition" && member.key?.type === "Identifier" && !member.static) {
      methods.set(member.key.name, member);
    }
  }
  const bodies: any[] = [];
  const seen = new Set<any>();
  const queue = [method];
  while (queue.length) {
    const current = queue.shift();
    if (seen.has(current)) {
      continue;
    }
    seen.add(current);
    bodies.push(current.value?.body);
    walk(current.value?.body, (node: any) => {
      if (
        node.type === "CallExpression" &&
        node.callee?.type === "MemberExpression" &&
        node.callee.object?.type === "ThisExpression" &&
        node.callee.property?.type === "Identifier" &&
        methods.has(node.callee.property.name)
      ) {
        queue.push(methods.get(node.callee.property.name));
      }
    });
  }
  return bodies;
}

/**
 * Rule: prefer-model-permissions
 *
 * Flags a service `@Operation` that checks the caller by hand (`this.caller()`, `owned()`,
 * `object.owner !== user`) and persists through one model only. That is one entity's verb with
 * its authorization outside the model: the REST route is guarded, while GraphQL, gRPC, MCP and the
 * generic model routes, which call the model's `canAct`, are not. Move the rule into the model's
 * `canAct` / `getPermissionQuery` and the verb into an `@Action`, then drop the operation.
 *
 * Not flagged: an operation that touches several models (a cross-model workflow belongs in a
 * service) or that already asks the model (`checkModelPermission`, `queryModelWithPermissions`,
 * `canAct`). The same-class methods an operation calls are followed, so a guard in a helper counts.
 * `allowedModels` (default `["User"]`: the caller's own record) lists models whose lookups are not counted
 * as the entity, such as a secret-bearing model deliberately kept without `canAct`.
 */
const rule: Rule.RuleModule = {
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Move a service operation that guards one model by hand into the model's canAct/getPermissionQuery and an @Action",
      recommended: true
    },
    schema: [
      {
        type: "object",
        properties: {
          guards: { type: "array", items: { type: "string" } },
          ownerFields: { type: "array", items: { type: "string" } },
          allowedModels: { type: "array", items: { type: "string" } }
        },
        additionalProperties: false
      }
    ],
    messages: {
      preferModelPermissions:
        "Operation '{{name}}' checks the caller by hand ({{guard}}) and only touches model '{{model}}': put the rule in {{model}}.canAct/getPermissionQuery and the verb in an @Action, so every transport enforces it."
    }
  },
  /**
   * Create rule listeners
   * @param context - ESLint rule context
   * @returns Visitor listeners
   */
  create(context) {
    const options = context.options?.[0] ?? {};
    const guards = new Set<string>(options.guards ?? DEFAULT_GUARDS);
    const ownerFields = new Set<string>(options.ownerFields ?? DEFAULT_OWNER_FIELDS);
    // The caller's own User record is read for identity and roles, it is not the entity being guarded
    const allowedModels = new Set<string>(options.allowedModels ?? ["User"]);
    const permissionCalls = new Set(MODEL_PERMISSION_CALLS);

    /**
     * Whether a node is `x.<owner field>`
     * @param node - Expression node
     * @returns True for a member access to an owner field
     */
    const isOwnerField = (node: any): boolean =>
      node?.type === "MemberExpression" && !node.computed && ownerFields.has(node.property?.name);

    return {
      MethodDefinition: (node: any) => {
        if (!findDecorator(node, "Operation")) {
          return;
        }
        const classNode = findEnclosingClass(node);
        if (
          !classNode ||
          !(
            isServiceClass(classNode) ||
            findDecorator(classNode, ["Bean", "Modda"]) ||
            hasJsDocTag(context.sourceCode, classNode, ["WebdaModda", "WebdaBean", "Bean", "Modda"])
          )
        ) {
          return;
        }
        let guard: string | undefined;
        let asksModel = false;
        const models = new Set<string>();
        for (const body of reachableBodies(classNode, node)) {
          walk(body, (child: any) => {
            if (child.type === "CallExpression") {
              const name = getCalleeName(child);
              const callee = child.callee;
              if (name && permissionCalls.has(name)) {
                asksModel = true;
              } else if (
                name &&
                guards.has(name) &&
                (callee.type === "Identifier" || callee.object?.type === "ThisExpression")
              ) {
                guard ??= `${name}()`;
              } else if (
                callee?.type === "MemberExpression" &&
                callee.object?.type === "Identifier" &&
                /^[A-Z]/.test(callee.object.name) &&
                !NOT_MODELS.has(callee.object.name) &&
                MODEL_STATIC_CALLS.has(name ?? "")
              ) {
                models.add(callee.object.name);
              } else if (name === "useRepository" && child.arguments?.[0]?.type === "Identifier") {
                models.add(child.arguments[0].name);
              }
            } else if (
              child.type === "BinaryExpression" &&
              ["===", "!==", "==", "!="].includes(child.operator) &&
              (isOwnerField(child.left) || isOwnerField(child.right))
            ) {
              const field = isOwnerField(child.left) ? child.left : child.right;
              guard ??= `.${field.property.name} ${child.operator}`;
            }
          });
        }
        const entities = [...models].filter(model => !allowedModels.has(model));
        if (!guard || asksModel || entities.length !== 1) {
          return;
        }
        const [model] = entities;
        context.report({
          node: node.key,
          messageId: "preferModelPermissions",
          data: {
            name: node.key?.type === "Identifier" ? node.key.name : "<computed>",
            guard,
            model
          }
        });
      }
    };
  }
};

export default rule;

import type { Rule } from "eslint";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { findEnclosingClass, getClassExtendsName, isTestFile } from "../utils.js";

/** The critical attributes, with the classes declaring each */
type CriticalAttributes = Record<string, string[]>;

/** The critical attributes known from a package, with what tells that its module changed */
const cache = new Map<string, { stamp: number; attributes: CriticalAttributes }>();

/**
 * Read a JSON file
 * @param file - its path
 * @returns its content, undefined when it is missing or not JSON
 */
function readJson(file: string): any {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * Find the folder of the package a path belongs to
 * @param from - a folder
 * @returns the nearest folder with a `package.json`, undefined without one
 */
function packageFolder(from: string): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    if (existsSync(join(dir, "package.json"))) return dir;
    if (dir === dirname(dir)) return undefined;
  }
}

/**
 * Find an installed dependency, as Node.js does
 * @param from - the folder of the package depending on it
 * @param name - the name of the dependency
 * @returns its folder, undefined when it is not installed
 */
function dependencyFolder(from: string, name: string): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
    if (dir === dirname(dir)) return undefined;
  }
}

/**
 * Add the critical attributes of a package and of the Webda modules it depends on, at any depth
 *
 * The compiler records them in the `critical` entry of `webda.module.json`. A dependency without this file is not a
 * Webda module: what it depends on is not read.
 * @param folder - the folder of the package
 * @param attributes - where to add them
 * @param seen - the folders already read
 */
function collect(folder: string, attributes: CriticalAttributes, seen: Set<string>): void {
  seen.add(folder);
  const critical: unknown = readJson(join(folder, "webda.module.json"))?.critical;
  for (const [name, classes] of Object.entries(critical && typeof critical === "object" ? critical : {})) {
    // An attribute without a class declaring it is not one
    for (const className of Array.isArray(classes) ? classes : []) {
      if (typeof className === "string" && !attributes[name]?.includes(className)) {
        (attributes[name] ??= []).push(className);
      }
    }
  }
  const manifest = readJson(join(folder, "package.json")) ?? {};
  // The development dependencies of a dependency are not installed
  const sections = seen.size === 1 ? ["dependencies", "peerDependencies", "devDependencies"] : ["dependencies"];
  for (const name of sections.flatMap(section => Object.keys(manifest[section] ?? {}))) {
    const dependency = dependencyFolder(folder, name);
    if (dependency && !seen.has(dependency) && existsSync(join(dependency, "webda.module.json"))) {
      collect(dependency, attributes, seen);
    }
  }
}

/**
 * The critical attributes a file can meet: the ones of its package and of the Webda modules it depends on
 * @param filename - the file
 * @returns the attributes, read once per package until its `webda.module.json` changes
 */
function criticalAttributesOf(filename: string): CriticalAttributes {
  const folder = packageFolder(dirname(filename));
  if (!folder) return {};
  const stamp = statSync(join(folder, "webda.module.json"), { throwIfNoEntry: false })?.mtimeMs ?? 0;
  const known = cache.get(folder);
  if (known?.stamp === stamp) return known.attributes;
  const attributes: CriticalAttributes = {};
  collect(folder, attributes, new Set());
  cache.set(folder, { stamp, attributes });
  return attributes;
}

/**
 * Whether an expression is `this`, whatever TypeScript wraps it with (`this as any`, `this!`)
 * @param node - the expression
 * @returns true for `this` and `super`
 */
function isThis(node: any): boolean {
  let expression = node;
  while (
    ["TSAsExpression", "TSNonNullExpression", "TSTypeAssertion", "TSSatisfiesExpression"].includes(expression?.type)
  ) {
    expression = expression.expression;
  }
  return expression?.type === "ThisExpression" || expression?.type === "Super";
}

/**
 * Rule: no-critical-read
 *
 * Reports a direct read of a critical attribute (`@critical`: a credential or key material) outside the class
 * declaring it. A critical attribute never travels with its object; reading it by name is the one way to take it out,
 * so it is done by a method of its class, or with this rule disabled and a reason.
 *
 * The rule knows the attributes by name, from the `critical` entry the Webda compiler writes in the `webda.module.json`
 * of the project and of the Webda modules it depends on: an unrelated class with an attribute of the same name is
 * reported too.
 */
const rule: Rule.RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow reading a critical attribute outside the class that declares it",
      recommended: true
    },
    schema: [
      {
        type: "object",
        properties: {
          attributes: {
            type: "object",
            description: "Critical attributes to add to the ones of the project, with the classes declaring each",
            additionalProperties: { type: "array", items: { type: "string" } }
          }
        },
        additionalProperties: false
      }
    ],
    messages: {
      criticalRead:
        "{{name}} is a critical attribute of {{classes}}: use a method of {{owners}}, or disable this rule with a reason"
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
    const attributes: CriticalAttributes = {
      ...criticalAttributesOf(context.filename),
      ...(context.options[0]?.attributes ?? {})
    };
    if (!Object.keys(attributes).length) {
      return {};
    }
    /**
     * Report the read of an attribute, unless a class declaring it, or one that extends such a class, reads it
     * @param node - the node of the read
     * @param name - the attribute
     */
    const check = (node: any, name: unknown) => {
      if (typeof name !== "string" || !Object.hasOwn(attributes, name)) return;
      const classes = attributes[name];
      for (let owner = findEnclosingClass(node); owner; owner = findEnclosingClass(owner)) {
        if (classes.includes(owner.id?.name) || classes.includes(getClassExtendsName(owner)!)) return;
      }
      context.report({
        node,
        messageId: "criticalRead",
        data: { name, classes: classes.join(" and "), owners: classes.join(" or ") }
      });
    };
    /**
     * Get the name a key reads
     * @param key - the key of a member or of a property
     * @param computed - whether it is between brackets
     * @returns the name, undefined when it is not known before the code runs
     */
    const nameOf = (key: any, computed: boolean): unknown =>
      key?.type === "Literal" ? key.value : !computed && key?.type === "Identifier" ? key.name : undefined;

    return {
      MemberExpression: (node: any) => {
        if (isThis(node.object)) return;
        const parent = node.parent;
        const written = parent?.type === "AssignmentExpression" && parent.left === node && parent.operator === "=";
        const deleted = parent?.type === "UnaryExpression" && parent.operator === "delete";
        if (!written && !deleted) check(node.property, nameOf(node.property, node.computed));
      },
      "ObjectPattern > Property": (node: any) => {
        const declarator = node.parent.parent;
        if (declarator?.type === "VariableDeclarator" && isThis(declarator.init)) return;
        check(node.key, nameOf(node.key, node.computed));
      }
    };
  }
};

export default rule;

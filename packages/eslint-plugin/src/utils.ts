/**
 * Extract the name of a decorator node (supports `@Foo` and `@Foo(...)` and `@ns.Foo(...)`)
 * @param decorator - ESTree/TSESTree Decorator node
 * @returns The decorator identifier name, or undefined
 */
export function getDecoratorName(decorator: any): string | undefined {
  if (!decorator || !decorator.expression) {
    return undefined;
  }
  const expr = decorator.expression.type === "CallExpression" ? decorator.expression.callee : decorator.expression;
  if (expr.type === "Identifier") {
    return expr.name;
  }
  if (expr.type === "MemberExpression" && expr.property?.type === "Identifier") {
    return expr.property.name;
  }
  return undefined;
}

/**
 * Find a matching decorator on a class, method, or property node
 * @param node - AST node that may have a `decorators` array
 * @param names - Decorator name or list of names to match
 * @returns The matching Decorator node, or undefined
 */
export function findDecorator(node: any, names: string | string[]): any | undefined {
  const target = Array.isArray(names) ? names : [names];
  if (!Array.isArray(node?.decorators)) {
    return undefined;
  }
  return node.decorators.find((dec: any) => {
    const name = getDecoratorName(dec);
    return name !== undefined && target.includes(name);
  });
}

/**
 * Get the superclass identifier name for a ClassDeclaration or ClassExpression
 * @param classNode - Class AST node
 * @returns Superclass name, or undefined if none or non-simple expression
 */
export function getClassExtendsName(classNode: any): string | undefined {
  const sc = classNode?.superClass;
  if (!sc) {
    return undefined;
  }
  if (sc.type === "Identifier") {
    return sc.name;
  }
  if (sc.type === "MemberExpression" && sc.property?.type === "Identifier") {
    return sc.property.name;
  }
  return undefined;
}

/**
 * Check if a class node is a Webda Model (extends CoreModel, OwnerModel, or *Model)
 * @param classNode - Class AST node
 * @returns True if the class extends a known Webda Model base class
 */
export function isModelClass(classNode: any): boolean {
  const superName = getClassExtendsName(classNode);
  if (!superName) {
    return false;
  }
  return superName === "CoreModel" || superName === "OwnerModel" || superName.endsWith("Model");
}

/**
 * Check if a class node is a Webda Service (extends Service, Store, or *Service / *Store)
 * @param classNode - Class AST node
 * @returns True if the class extends a Webda Service or Store base class
 */
export function isServiceClass(classNode: any): boolean {
  const superName = getClassExtendsName(classNode);
  if (!superName) {
    return false;
  }
  return (
    superName === "Service" || superName === "Store" || superName.endsWith("Service") || superName.endsWith("Store")
  );
}

/**
 * Check if a filename corresponds to a test file
 * @param filename - File path from ESLint context
 * @returns True if the file is a test or spec file
 */
export function isTestFile(filename: string): boolean {
  return /\.(spec|test|bench)\.[jt]sx?$/.test(filename) || /[/\\](test|bench)[/\\]/.test(filename);
}

/**
 * Extract the type annotation name of a parameter node (handles TSParameterProperty too)
 * @param param - Function parameter AST node
 * @returns Type name string if it is a TSTypeReference with an Identifier, otherwise undefined
 */
export function getParameterTypeAnnotation(param: any): any | undefined {
  const target = param?.type === "TSParameterProperty" ? param.parameter : param;
  return target?.typeAnnotation?.typeAnnotation;
}

/**
 * Check whether the JSDoc block before a node carries one of the given tags (`@WebdaModda`, `@Bean`...)
 *
 * The comment of an exported class sits before its `export` statement, so that node is checked too.
 * @param sourceCode - ESLint SourceCode of the file
 * @param node - Class (or other declaration) node
 * @param tags - Tag names without the `@`
 * @returns True if a block comment before the node holds one of the tags
 */
export function hasJsDocTag(sourceCode: any, node: any, tags: string[]): boolean {
  const targets = [node];
  if (node?.parent?.type === "ExportNamedDeclaration" || node?.parent?.type === "ExportDefaultDeclaration") {
    targets.push(node.parent);
  }
  const pattern = new RegExp(`@(${tags.join("|")})\\b`);
  return targets.some(target =>
    (sourceCode?.getCommentsBefore?.(target) ?? []).some(
      (comment: any) => comment.type === "Block" && pattern.test(comment.value)
    )
  );
}

/**
 * Walk every descendant node of a subtree (function bodies included)
 * @param node - Root of the subtree
 * @param visit - Called on each node, the root included
 */
export function walk(node: any, visit: (node: any) => void): void {
  if (!node || typeof node.type !== "string") {
    return;
  }
  visit(node);
  for (const key of Object.keys(node)) {
    if (key === "parent") {
      continue;
    }
    const value = node[key];
    if (Array.isArray(value)) {
      value.forEach(child => walk(child, visit));
    } else if (value && typeof value === "object") {
      walk(value, visit);
    }
  }
}

/**
 * Name of the member a call expression calls: `foo()` → foo, `this.foo()` → foo, `a.b.foo()` → foo
 * @param call - CallExpression node
 * @returns The called name, or undefined for a computed or dynamic callee
 */
export function getCalleeName(call: any): string | undefined {
  const callee = call?.callee;
  if (callee?.type === "Identifier") {
    return callee.name;
  }
  if (callee?.type === "MemberExpression" && !callee.computed && callee.property?.type === "Identifier") {
    return callee.property.name;
  }
  return undefined;
}

/**
 * Find the enclosing ClassDeclaration or ClassExpression for a node
 * @param node - Starting AST node
 * @returns The nearest ancestor class node, or undefined
 */
export function findEnclosingClass(node: any): any | undefined {
  let current = node?.parent;
  while (current) {
    if (current.type === "ClassDeclaration" || current.type === "ClassExpression") {
      return current;
    }
    current = current.parent;
  }
  return undefined;
}

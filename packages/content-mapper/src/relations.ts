/**
 * Relation kinds and delete policies, shared by `buildRelations` (discovery) and `processModels` (module generation).
 *
 * A relation is recognised by the declaration its type name refers to: a relation type of `@webda/models`, whatever
 * the name it was imported under (`import { ModelLink as Link }`), or the one an alias chain leads to
 * (`type OwnedBy<T> = BelongTo<T>` → `BelongTo` → `ModelParent`). Another type that has the name of a relation type
 * is not one.
 */
import { getJSDocTags, getTextOfJSDocComment, SyntaxKind } from "typescript/ast";
import type { Node } from "typescript/ast";
import * as is from "typescript/ast/is";
import { SymbolFlags } from "typescript/sync";
import type { AnalysisContext } from "./plan.ts";
import { packageOf } from "./module-discovery.ts";

/**
 * Delete policies a relation can declare with `@OnDelete <POLICY>`
 *
 * The runtime type is `DeletePolicy` from `@webda/models`: this list validates the tag at build time (the compiler
 * cannot depend on `@webda/models`, which depends on it for its own build).
 */
export const DELETE_POLICIES = ["CASCADE", "RESTRICT", "SET_NULL", "NONE"] as const;

/**
 * What happens to the dependents of a model when it is deleted
 */
export type DeletePolicy = (typeof DELETE_POLICIES)[number];

/**
 * Relation type aliases of `@webda/models` and the relation type each one is.
 *
 * `ManyToMany<T, K = object>` always resolves to `ModelLinksArray` (`object extends object`), and `Contains<T>` is
 * `ManyToMany<T>`.
 */
export const RELATION_TYPE_ALIASES: Record<string, string> = {
  BelongTo: "ModelParent",
  RelateTo: "ModelLink",
  ManyToOne: "ModelLink",
  OneToOne: "ModelLink",
  OneToMany: "ModelRelated",
  ManyToMany: "ModelLinksArray",
  Contains: "ModelLinksArray"
};

/** `ModelLink*` type names and the link kind each records. */
export const LINK_KINDS: Record<string, string> = {
  ModelLink: "LINK",
  ModelLinksMap: "LINKS_MAP",
  ModelLinksArray: "LINKS_ARRAY",
  ModelLinksSimpleArray: "LINKS_SIMPLE_ARRAY"
};

/** Relation types, the end of an alias chain. */
const RELATION_TYPES = new Set([
  "ModelParent",
  "ModelRelated",
  "ModelsMapped",
  "ModelLinksAny",
  ...Object.keys(LINK_KINDS)
]);

/**
 * Return the relation type it is: the alias target, or the name itself
 * @param typeName - a written type name
 * @returns the relation type it is: the alias target, or the name itself
 */
export function relationTypeOf(typeName: string): string {
  return RELATION_TYPE_ALIASES[typeName] ?? typeName;
}

/**
 * A relation type, once its aliases are resolved
 */
export interface RelationType {
  /**
   * `ModelParent`, `ModelRelated`, `ModelsMapped`, a `ModelLink*` type, or the written name when it is none of them
   */
  type: string;
  /**
   * The chain went through `Contains`: the owner owns the listed models
   */
  contains: boolean;
}

/**
 * Return its last identifier: `ModelLink` for `models.ModelLink`
 * @param node - a type name
 * @returns its last identifier: `ModelLink` for `models.ModelLink`
 */
function nameOf(node: any): string {
  return is.isQualifiedName(node) ? node.right.text : node.text;
}

/**
 * Whether a member of a union is `null` or `undefined`
 * @param node - a type node
 * @returns true when it is
 */
function isEmptyTypeNode(node: any): boolean {
  return (
    node.kind === SyntaxKind.UndefinedKeyword ||
    node.kind === SyntaxKind.NullKeyword ||
    (is.isLiteralTypeNode(node) && (node as any).literal.kind === SyntaxKind.NullKeyword)
  );
}

/**
 * The type a nullable or optional declaration is about: `ModelLink<User>` for `ModelLink<User> | null`,
 * `(ModelLink<User>) | undefined`, ...
 * @param node - a type node
 * @returns the only member that is neither `null` nor `undefined`, the node itself when there are several
 */
export function unwrapOptionalTypeNode(node: any): any {
  for (;;) {
    if (is.isParenthesizedTypeNode(node)) {
      node = (node as any).type;
    } else if (is.isUnionTypeNode(node)) {
      const members = [...(node as any).types].filter(member => !isEmptyTypeNode(member));
      if (members.length !== 1) return node;
      node = members[0];
    } else {
      return node;
    }
  }
}

/** The package that declares the relation types */
const RELATION_PACKAGE = "@webda/models";

/**
 * The declarations a type name refers to, through the name it was imported under
 * @param ctx - analysis context
 * @param typeName - a type name
 * @returns its declarations, none when the name cannot be resolved
 */
function declarationsOf(ctx: AnalysisContext, typeName: Node): any[] {
  try {
    let symbol: any = ctx.checker.getSymbolAtLocation(typeName);
    if (symbol && symbol.flags & SymbolFlags.Alias) symbol = ctx.checker.getAliasedSymbol(symbol);
    return [...(symbol?.declarations ?? [])]
      .map((handle: any) => handle.resolve(ctx.project))
      .filter((node: any) => node !== undefined);
  } catch {
    // Unresolvable: the written name is all there is
    return [];
  }
}

/**
 * Return the alias declaration of the name, undefined when it is not a type alias
 * @param ctx - analysis context
 * @param typeName - a type name
 * @returns the alias declaration of the name, undefined when it is not a type alias
 */
function aliasDeclarationOf(ctx: AnalysisContext, typeName: Node): any {
  return declarationsOf(ctx, typeName).find((node: any) => is.isTypeAliasDeclaration(node) && node.type);
}

/**
 * The relation type, or relation alias, a type name refers to
 *
 * The name is the one of the declaration in `@webda/models`: `ModelLink` for `Link` after
 * `import { ModelLink as Link } from "@webda/models"`. A type of another package that has the name of a relation type
 * is not one. A name the program cannot resolve is read as it is written.
 * @param ctx - analysis context
 * @param typeName - a type name
 * @returns `ModelLink`, `BelongTo`, ...; undefined when the name refers to another type
 */
function relationNameOf(ctx: AnalysisContext, typeName: Node): string | undefined {
  const isRelationName = (name: unknown): name is string =>
    typeof name === "string" && (RELATION_TYPE_ALIASES[name] !== undefined || RELATION_TYPES.has(name));
  const declarations = declarationsOf(ctx, typeName);
  if (!declarations.length) {
    const written = nameOf(typeName);
    return isRelationName(written) ? written : undefined;
  }
  for (const declaration of declarations) {
    const declared = declaration.name?.text;
    const fileName = declaration.getSourceFile?.()?.fileName;
    if (isRelationName(declared) && fileName && packageOf(fileName) === RELATION_PACKAGE) return declared;
  }
  return undefined;
}

/**
 * The type arguments of the body of an alias, once its parameters are replaced by what the alias was given:
 * `[Author]` for `type Owner = BelongTo<Author>`, `[B, A]` for `Swap<A, B>` with `type Swap<X, Y> = Pair<Y, X>`.
 * @param alias - the alias declaration
 * @param body - the type reference it stands for
 * @param given - the type arguments the alias was written with
 * @returns the type arguments of the body
 */
function substitutedArguments(alias: any, body: any, given: any[]): any[] {
  const bound = new Map<string, any>();
  [...(alias.typeParameters ?? [])].forEach((parameter: any, index: number) => {
    bound.set(parameter.name.text, given[index] ?? parameter.defaultType);
  });
  return [...(body.typeArguments ?? [])].map((argument: any) => {
    const isParameter =
      is.isTypeReferenceNode(argument) && is.isIdentifier(argument.typeName) && !(argument as any).typeArguments;
    return (isParameter && bound.get((argument.typeName as any).text)) || argument;
  });
}

/**
 * A relation type, with the arguments it was given
 */
export interface RelationReference extends RelationType {
  /**
   * Whether `type` is a relation type
   */
  relation: boolean;
  /**
   * The type reference, without `null` and `undefined`; undefined when the type is not a single type reference
   */
  node?: any;
  /**
   * Type arguments of the relation type, read through the aliases: the model first
   */
  typeArguments: any[];
}

/**
 * Resolve the relation a property type declares, through `| null`, `| undefined`, parentheses and the alias chain
 * @param ctx - analysis context
 * @param typeNode - the property type
 * @returns the relation type and its arguments; `relation` is false when the type is not a relation
 */
export function resolveRelation(ctx: AnalysisContext, typeNode: any): RelationReference {
  const reference = unwrapOptionalTypeNode(typeNode);
  if (!is.isTypeReferenceNode(reference)) return { type: "", contains: false, relation: false, typeArguments: [] };
  const written = nameOf(reference.typeName);
  const writtenArguments = [...((reference as any).typeArguments ?? [])];
  let node: any = reference;
  let typeArguments = writtenArguments;
  let contains = false;
  // Bounded: an alias cycle is a compile error anyway
  for (let i = 0; i < 16; i++) {
    const name = relationNameOf(ctx, node.typeName);
    if (name === "Contains") contains = true;
    if (name) {
      return { type: relationTypeOf(name), contains, relation: true, node: reference, typeArguments };
    }
    const alias = aliasDeclarationOf(ctx, node.typeName);
    const body = alias && unwrapOptionalTypeNode(alias.type);
    if (!body || !is.isTypeReferenceNode(body)) break;
    typeArguments = substitutedArguments(alias, body, typeArguments);
    node = body;
  }
  return { type: written, contains, relation: false, node: reference, typeArguments: writtenArguments };
}

/**
 * The relation type a type is made of without being one: `ModelLink` for `ModelLink<A> | ModelLink<B>`,
 * `ModelLink<A>[]`, `Promise<ModelLink<A>>` or an alias of one of them. Such an attribute is stored as it is given:
 * it gets no link, no delete policy and no accessor.
 * @param ctx - analysis context
 * @param typeNode - a type that {@link resolveRelation} does not read as a relation
 * @param depth - how many aliases and type arguments were crossed
 * @returns the name of the relation type, as written; undefined when the type holds none
 */
export function nestedRelationOf(ctx: AnalysisContext, typeNode: any, depth: number = 0): string | undefined {
  if (!typeNode || depth > 8) return undefined;
  const find = (nodes: Iterable<any>) => {
    for (const node of nodes) {
      const found = nestedRelationOf(ctx, node, depth + 1);
      if (found) return found;
    }
    return undefined;
  };
  if (is.isUnionTypeNode(typeNode) || is.isIntersectionTypeNode(typeNode)) return find((typeNode as any).types);
  if (is.isTupleTypeNode(typeNode)) return find((typeNode as any).elements);
  if (is.isArrayTypeNode(typeNode)) return nestedRelationOf(ctx, (typeNode as any).elementType, depth + 1);
  if (
    is.isParenthesizedTypeNode(typeNode) ||
    is.isTypeOperatorNode(typeNode) ||
    is.isNamedTupleMember(typeNode) ||
    is.isOptionalTypeNode(typeNode) ||
    is.isRestTypeNode(typeNode)
  ) {
    return nestedRelationOf(ctx, (typeNode as any).type, depth + 1);
  }
  if (!is.isTypeReferenceNode(typeNode)) return undefined;
  if (relationNameOf(ctx, typeNode.typeName)) return nameOf(typeNode.typeName);
  return (
    find((typeNode as any).typeArguments ?? []) ??
    nestedRelationOf(ctx, aliasDeclarationOf(ctx, typeNode.typeName)?.type, depth + 1)
  );
}

/**
 * The names a type of string literals lists: `["a", "b"]` for `"a" | 'b'`
 * @param node - a type node
 * @param textOf - the text of a node, for what is not a string literal
 * @returns the names, in the order they are written
 */
export function literalNamesOf(node: any, textOf: (node: any) => string): string[] {
  if (is.isParenthesizedTypeNode(node)) return literalNamesOf((node as any).type, textOf);
  if (is.isUnionTypeNode(node)) return [...(node as any).types].flatMap(member => literalNamesOf(member, textOf));
  const literal = is.isLiteralTypeNode(node) ? (node as any).literal : undefined;
  if (literal && (is.isStringLiteral(literal) || is.isNoSubstitutionTemplateLiteral(literal))) return [literal.text];
  return [textOf(node).trim()];
}

/**
 * Find tag
 * @param member - a property declaration
 * @param tagName - a JSDoc tag name
 * @returns the tag, undefined when the property does not have it
 */
function findTag(member: Node, tagName: string): any {
  return getJSDocTags(member).find((tag: any) => tag.tagName.text === tagName);
}

/**
 * Delete policy of a relation and the error of an invalid one
 */
export interface RelationPolicy {
  /**
   * Undefined when it is the default NONE of a link
   */
  onDelete?: DeletePolicy;
  /**
   * Message of an invalid `@OnDelete`
   */
  error?: string;
}

/**
 * Delete policy of a relation property, from its kind and its `@OnDelete <POLICY>` / `@CascadeDelete` tag
 *
 * - `ModelParent` / `BelongTo`: `CASCADE` by default, `SET_NULL` refused (a parent is mandatory)
 * - `Contains`: `CASCADE` by default (the owner deletes the listed models), `SET_NULL` refused
 * - other links: `NONE` by default, returned as undefined
 * @param member - the property declaration
 * @param kind - `PARENT`, `CONTAINS` or `LINK`
 * @param where - `Model.attribute`, for the error messages
 * @returns the policy, and the error when the tag is invalid
 */
export function relationPolicyOf(member: Node, kind: "PARENT" | "CONTAINS" | "LINK", where: string): RelationPolicy {
  const fallback: DeletePolicy | undefined = kind === "LINK" ? undefined : "CASCADE";
  const tag = findTag(member, "OnDelete");
  let policy: string | undefined;
  if (tag) {
    policy = (getTextOfJSDocComment(tag.comment) ?? "").trim().split(/\s+/).shift() || undefined;
  } else if (findTag(member, "CascadeDelete")) {
    policy = "CASCADE";
  }
  if (policy === undefined) return { onDelete: fallback };
  if (!(DELETE_POLICIES as readonly string[]).includes(policy)) {
    return {
      onDelete: fallback,
      error: `${where}: unknown @OnDelete ${policy}, expected one of ${DELETE_POLICIES.join(", ")}`
    };
  }
  if (policy === "SET_NULL" && kind === "PARENT") {
    return {
      onDelete: fallback,
      error:
        `${where}: @OnDelete SET_NULL is not allowed on a ModelParent (BelongTo): a parent is mandatory, ` +
        `use CASCADE, RESTRICT or NONE`
    };
  }
  if (policy === "SET_NULL" && kind === "CONTAINS") {
    return {
      onDelete: fallback,
      error: `${where}: @OnDelete SET_NULL is not allowed on a Contains: the owner holds the keys, use CASCADE, RESTRICT or NONE`
    };
  }
  // NONE is the default of a link: omitted
  return { onDelete: policy === "NONE" && kind === "LINK" ? undefined : (policy as DeletePolicy) };
}

/**
 * A relation of another model whose target is this model, and the policy applied to it when this model is deleted
 */
export interface RelationDependent {
  /**
   * Model declaring the relation
   */
  model: string;
  /**
   * Attribute
   */
  attribute: string;
  /**
   * Type
   */
  type: string;
  /**
   * On delete
   */
  onDelete: DeletePolicy;
}

/**
 * The relations of a model, as read by {@link backfillRelations}
 */
export interface PolicyRelations {
  /**
   * Parent
   */
  parent?: { attribute: string; model?: string; onDelete?: DeletePolicy };
  /**
   * Links
   */
  links?: { attribute: string; model?: string; type: string; onDelete?: DeletePolicy; ownership?: "CONTAINS" }[];
  /**
   * Maps
   */
  maps?: { attribute: string; model?: string; targetLink: string; cascadeDelete: boolean }[];
  /**
   * Children
   */
  children?: string[];
  /**
   * Dependents
   */
  dependents?: RelationDependent[];
}

/**
 * Second pass, once every model is known: fill the reverse index on the targets
 *
 * - `children`: the models declaring the target as their parent
 * - `dependents`: every relation targeting the model with a policy other than `NONE`, a parent included. A
 *   `Contains` is not a dependent of its target: the owner applies it to the models it lists. A `ModelsMapped`
 *   tagged `@CascadeDelete` makes its link (`targetLink` of the mapped model) a `CASCADE` dependent of the owner.
 *
 * Only the local models are filled: a target from a dependency keeps its own module.
 * @param models - the relations of each model, by identifier; updated in place
 */
export function backfillRelations(models: Record<string, PolicyRelations>): void {
  const children = new Map<string, Set<string>>();
  const dependents = new Map<string, Map<string, RelationDependent>>();
  const addDependent = (target: string | undefined, dependent: RelationDependent) => {
    if (!target || !models[target]) return;
    if (!dependents.has(target)) dependents.set(target, new Map());
    // A link both tagged and mapped is recorded once
    dependents.get(target)!.set(`${dependent.model}\0${dependent.attribute}`, dependent);
  };
  for (const [name, relations] of Object.entries(models)) {
    const parent = relations.parent;
    if (parent?.model && models[parent.model]) {
      if (!children.has(parent.model)) children.set(parent.model, new Set());
      children.get(parent.model)!.add(name);
    }
    if (parent?.model && (parent.onDelete ?? "CASCADE") !== "NONE") {
      addDependent(parent.model, {
        model: name,
        attribute: parent.attribute,
        type: "PARENT",
        onDelete: parent.onDelete ?? "CASCADE"
      });
    }
    for (const link of relations.links ?? []) {
      if (link.ownership === "CONTAINS" || !link.onDelete || link.onDelete === "NONE") continue;
      addDependent(link.model, { model: name, attribute: link.attribute, type: link.type, onDelete: link.onDelete });
    }
  }
  for (const [name, relations] of Object.entries(models)) {
    for (const map of relations.maps ?? []) {
      if (!map.cascadeDelete || !map.model) continue;
      const link = models[map.model]?.links?.find(l => l.attribute === map.targetLink);
      const type = models[map.model]?.parent?.attribute === map.targetLink ? "PARENT" : (link?.type ?? "LINK");
      addDependent(name, { model: map.model, attribute: map.targetLink, type, onDelete: "CASCADE" });
    }
  }
  for (const [name, relations] of Object.entries(models)) {
    const names = children.get(name);
    if (names?.size) relations.children = [...names].sort();
    const list = dependents.get(name);
    if (list?.size) {
      relations.dependents = [...list.values()].sort(
        (a, b) => a.model.localeCompare(b.model) || a.attribute.localeCompare(b.attribute)
      );
    }
  }
}

import { relative } from "node:path";
import type { ClassDeclaration, Node } from "typescript/ast";
import { getTextOfJSDocComment } from "typescript/ast";
import * as is from "typescript/ast/is";
import type { Symbol as TsSymbol, Type } from "typescript/sync";
import {
  classTree,
  dependencyModel,
  type DependencyModel,
  instantiatedLinkTarget,
  polymorphicTargetTypes,
  reflectAttributes
} from "../module-discovery.ts";
import type { AnalysisContext } from "../plan.ts";
import {
  backfillRelations,
  literalNamesOf,
  nestedRelationOf,
  relationPolicyOf,
  resolveRelation,
  type DeletePolicy
} from "../relations.ts";
import {
  declarationsOf,
  decoratorsOf,
  findTag,
  manifestOf,
  propertiesOf,
  resolveAlias,
  sourceFileOf,
  text,
  valueDeclarationOf
} from "./ast.ts";
import { behaviorIdentifier } from "./actions.ts";
import type { ModelEntry, ModelTarget, ModuleRelations } from "./types.ts";

/**
 * The Behavior identifier of an attribute's written type, when that type is a
 * `@WebdaBehavior` class — `resolveBehaviorIdentifierFromType`.
 * @param ctx - analysis context
 * @param typeRef - the attribute's type reference
 * @param namespace - project namespace
 * @returns the identifier
 */
export function behaviorOfTypeReference(
  ctx: AnalysisContext,
  typeRef: any,
  namespace: string | undefined
): string | undefined {
  if (!typeRef?.typeName) return undefined;
  // `getTypeAtLocation(typeName)` answers with a symbol-less type on 7.1; the
  // type of the reference itself carries the class symbol.
  let symbol: TsSymbol | undefined;
  /* v8 ignore start */
  try {
    symbol = ctx.checker.getTypeFromTypeNode(typeRef).getSymbol();
  } catch {
    symbol = undefined;
  }
  /* v8 ignore stop */
  symbol ??= resolveAlias(ctx, ctx.checker.getSymbolAtLocation(typeRef.typeName));
  const declaration = declarationsOf(ctx, symbol).find(d => is.isClassDeclaration(d) || is.isClassExpression(d));
  if (!declaration) return undefined;
  return behaviorIdentifier(declaration, namespace);
}

/**
 * The `@Index` / `@Unique` JSDoc tag of a property: the relational stores index the attribute, uniquely with
 * `@Unique`; a payload names the composite index the attribute belongs to (`@Index byAuthorDate`).
 * @param member - the property declaration
 * @returns the index, undefined without a tag
 */
export function indexTagOf(member: Node): { unique?: boolean; name?: string } | undefined {
  const unique = findTag(member, "Unique");
  const tag = unique ?? findTag(member, "Index");
  if (!tag) return undefined;
  const name = (getTextOfJSDocComment(tag.comment) ?? "").trim().split(/\s+/)[0];
  return { ...(unique ? { unique: true } : {}), ...(name ? { name } : {}) };
}

/**
 * Whether a property should be skipped entirely: `@NotEnumerable` (the bare
 * decorator only) or an `@ignore` JSDoc tag.
 * @param ctx - analysis context
 * @param member - the property declaration
 * @returns true to skip
 */
export function isSkippedProperty(ctx: AnalysisContext, member: Node): boolean {
  for (const decorator of decoratorsOf(member)) {
    if (is.isIdentifier(decorator.expression) && decorator.expression.text === "NotEnumerable") return true;
  }
  return findTag(member, "ignore") !== undefined;
}

/** How many type arguments each relation type needs to be read. */
export const RELATION_ARGUMENTS: Record<string, number> = {
  ModelParent: 1,
  ModelRelated: 1,
  ModelsMapped: 3,
  ModelLinksAny: 0,
  ModelLink: 0,
  ModelLinksMap: 0,
  ModelLinksArray: 0,
  ModelLinksSimpleArray: 0
};

/**
 * The relation class an attribute without a declared type is initialised with: `ModelLink` for
 * `author = new ModelLink(Author)`.
 * @param ctx - analysis context
 * @param property - the property symbol
 * @returns the name of the relation class, undefined for any other value
 */
export function inferredRelationOf(ctx: AnalysisContext, property: TsSymbol): string | undefined {
  const name = ctx.checker.getTypeOfSymbol(property)?.getSymbol()?.name;
  return name !== undefined && Object.hasOwn(RELATION_ARGUMENTS, name) ? name : undefined;
}

/**
 * `processModels`: Relations, Ancestors and Subclasses for every local model,
 * plus the fields the plugins fill in later.
 * @param ctx - analysis context
 * @param models - local models, in program-walk order
 * @param namespace - project namespace
 * @param errors - accumulator for conditions TypeScript 6 throws on
 * @param appPath - project directory, to tell dependency models from local ones
 * @returns model entries, in walk order (sorted by the caller)
 */
export function processModels(
  ctx: AnalysisContext,
  models: ModelTarget[],
  namespace: string | undefined,
  errors: string[],
  appPath: string
): Record<string, ModelEntry> {
  const byTypeId = new Map<number, string>();
  for (const model of models) byTypeId.set(model.type.id, model.object.name);
  const modelOf = (typeNode: any): string | undefined => {
    if (!typeNode) return undefined;
    /* v8 ignore start */
    try {
      return byTypeId.get(ctx.checker.getTypeFromTypeNode(typeNode).id);
    } catch {
      return undefined;
    }
    /* v8 ignore stop */
  };
  // `_user: ModelLink<T>` declared on a generic base: the model's own view of the
  // property carries the type argument its class tree bound to `T`
  const instantiatedModelOf = (property: TsSymbol, declaration: ClassDeclaration): string | undefined => {
    const target = instantiatedLinkTarget(ctx, property, declaration);
    return target && (byTypeId.get(declaredId(ctx, target)) ?? dependencyModelOf(ctx, target, appPath)?.name);
  };

  const textOf = (node: any) => text(ctx, node);

  const entries: Record<string, ModelEntry> = {};
  for (const { object, declaration } of models) {
    const name = object.name;
    const sf = sourceFileOf(declaration);
    const relations: ModuleRelations = {};
    let hasProperty = false;

    for (const property of propertiesOf(ctx, declaration)) {
      let member: any = valueDeclarationOf(ctx, property);
      if (!member) continue;
      if (is.isPropertyDeclaration(member)) {
        hasProperty = true;
      } else {
        // A property inherited from a dependency's model is read from its
        // declaration file, where relation properties are emitted as accessors.
        member = declarationFileGetter(ctx, property, member);
        if (!member) continue;
      }
      if (isSkippedProperty(ctx, member)) continue;
      const index = indexTagOf(member);
      if (index) {
        relations.indexes ??= [];
        relations.indexes.push({ attribute: property.name, ...index });
      }
      const attribute = property.name;
      const where = `${name}.${attribute}`;
      const file = relative(appPath, sourceFileOf(member).fileName).replace(/\\/g, "/");
      if (!member.type) {
        const inferred = inferredRelationOf(ctx, property);
        if (inferred) {
          errors.push(
            `${where} (${file}): its ${inferred} is not read as a relation without a type, declare it ` +
              `'${attribute}: ${inferred}<...>'`
          );
        }
        continue;
      }
      const { type: typeName, contains, relation, node: typeNode, typeArguments } = resolveRelation(ctx, member.type);
      const missing = (relation ? RELATION_ARGUMENTS[typeName] : 0) - typeArguments.length;
      if (missing > 0) {
        errors.push(
          `${where} (${file}): '${text(ctx, member.type)}' misses ${missing} type argument(s) of ${typeName}: ` +
            `the relation cannot be read`
        );
        continue;
      }
      const policyOf = (kind: "PARENT" | "CONTAINS" | "LINK"): DeletePolicy | undefined => {
        const { onDelete, error } = relationPolicyOf(member, kind, where);
        if (error) errors.push(error);
        return onDelete;
      };
      const addLink = (type: string) => {
        relations.links ??= [];
        const onDelete = policyOf(contains ? "CONTAINS" : "LINK");
        relations.links.push({
          attribute,
          model: modelOf(typeArguments[0]) ?? instantiatedModelOf(property, declaration),
          type,
          ...(onDelete ? { onDelete } : {}),
          ...(contains ? { ownership: "CONTAINS" as const } : {})
        });
      };
      switch (typeName) {
        case "ModelParent": {
          const model = modelOf(typeArguments[0]);
          if (!model) errors.push(`Cannot find parent model ${text(ctx, typeArguments[0])} for ${name}.${attribute}`);
          if (relations.parent) {
            errors.push(
              `${name} has two parents, ${relations.parent.attribute} and ${attribute}: a model has one ModelParent ` +
                `(BelongTo) at most, use ModelLink (ManyToOne) for the other`
            );
          }
          relations.parent = { attribute, model, onDelete: policyOf("PARENT") };
          break;
        }
        case "ModelRelated": {
          relations.queries ??= [];
          const model = modelOf(typeArguments[0]);
          if (!model) errors.push(`Cannot find query model ${text(ctx, typeArguments[0])} for ${name}.${attribute}`);
          const targetAttribute = typeArguments[2] ? literalNamesOf(typeArguments[2], textOf)[0] : undefined;
          relations.queries.push({
            attribute,
            model,
            ...(targetAttribute !== undefined ? { targetAttribute } : {})
          });
          break;
        }
        case "ModelsMapped": {
          relations.maps ??= [];
          const model = modelOf(typeArguments[0]);
          if (!model) errors.push(`Cannot find map model ${text(ctx, typeArguments[0])} for ${name}.${attribute}`);
          // @CascadeDelete, or its synonym @OnDelete CASCADE: deleting this model deletes the mapped models
          const mapPolicy = policyOf("LINK");
          if (mapPolicy && mapPolicy !== "CASCADE") {
            errors.push(
              `${name}.${attribute}: @OnDelete ${mapPolicy} is not allowed on a ModelsMapped, use CASCADE or NONE`
            );
          }
          const map = {
            attribute,
            cascadeDelete: mapPolicy === "CASCADE",
            model,
            targetLink: literalNamesOf(typeArguments[1], textOf)[0],
            targetAttributes: literalNamesOf(typeArguments[2], textOf)
          };
          if (!map.targetAttributes.includes("uuid")) map.targetAttributes.push("uuid");
          relations.maps.push(map);
          break;
        }
        case "ModelLinksAny": {
          const targets = polymorphicTargetTypes(ctx, property, declaration);
          const resolved = targets?.map(
            target => byTypeId.get(declaredId(ctx, target)) ?? dependencyModelOf(ctx, target, appPath)?.name
          );
          if (resolved?.some(model => !model))
            errors.push(`Cannot resolve polymorphic targets for ${name}.${attribute}`);
          relations.polymorphicLinks ??= [];
          relations.polymorphicLinks.push({
            attribute,
            ...(resolved?.length ? { models: [...new Set(resolved.filter(Boolean) as string[])].sort() } : {})
          });
          break;
        }
        case "ModelLink":
          addLink("LINK");
          break;
        case "ModelLinksMap":
          addLink("LINKS_MAP");
          break;
        case "ModelLinksArray":
          addLink("LINKS_ARRAY");
          break;
        case "ModelLinksSimpleArray":
          addLink("LINKS_SIMPLE_ARRAY");
          break;
        default: {
          const behavior = behaviorOfTypeReference(ctx, typeNode, namespace);
          const nested = behavior ? undefined : nestedRelationOf(ctx, member.type);
          if (behavior && typeNode !== member.type) {
            errors.push(
              `${where} (${file}): '${text(ctx, member.type)}' is not read as a Behavior, declare it ` +
                `'${text(ctx, typeNode)}': a Behavior is always there`
            );
          } else if (behavior) {
            relations.behaviors ??= [];
            relations.behaviors.push({ attribute, behavior });
          } else if (nested) {
            errors.push(
              `${where} (${file}): '${text(ctx, member.type)}' is not read as a relation, its values would be ` +
                `stored without link, delete policy or conversion. Declare the attribute with ${nested} alone, ` +
                `'| null' and '| undefined' apart, or tag it @ignore when it is not a relation of the model`
            );
          }
        }
      }
    }
    // TypeScript 6 records the entry from inside the property loop, so a model
    // with no property declarations at all has no entry.
    if (!hasProperty) continue;

    entries[name] = {
      Plural: "",
      Import: object.importTarget,
      Relations: relations,
      Ancestors: [],
      Subclasses: [],
      Reflection: reflectAttributes(ctx, sf, declaration),
      Schemas: {},
      Actions: {},
      Events: [],
      PrimaryKey: [],
      Identifier: name
    };
  }

  // Ancestors: the class tree mapped to local models, nearest first, without
  // the model itself and — as in TypeScript 6 — without `Webda/CoreModel`.
  for (const { object, declaration } of models) {
    const entry = entries[object.name];
    if (!entry) continue;
    entry.Ancestors = classTree(ctx, declaration)
      .map((type: Type) => {
        const local = byTypeId.get(declaredId(ctx, type));
        const inherited = local ? undefined : dependencyModelOf(ctx, type, appPath);
        if (inherited?.former) errors.push(formerModelError(object.name, inherited));
        return local ?? inherited?.name;
      })
      .filter(
        (ancestor): ancestor is string =>
          ancestor !== undefined && ancestor !== "Webda/CoreModel" && ancestor !== object.name
      );
  }
  for (const name of Object.keys(entries)) {
    const ancestors = entries[name].Ancestors;
    if (ancestors.length) entries[ancestors[0]]?.Subclasses.push(name);
  }
  // Reverse index on the targets: children and dependents
  backfillRelations(Object.fromEntries(Object.entries(entries).map(([name, entry]) => [name, entry.Relations])));
  return entries;
}

/**
 * Getter declaring a property in a declaration file.
 *
 * Declaration emit turns a relation property (`_user: ModelLink<T>`) into a
 * `get`/`set` pair; the getter's return type is the property's type.
 * @param ctx - analysis context
 * @param property - the property symbol
 * @param member - its value declaration
 * @returns the getter, or undefined outside a declaration file
 */
export function declarationFileGetter(ctx: AnalysisContext, property: TsSymbol, member: Node): Node | undefined {
  if (!sourceFileOf(member)?.isDeclarationFile) return undefined;
  if (is.isGetAccessorDeclaration(member)) return member;
  for (const declaration of property.declarations ?? []) {
    const node = declaration?.resolve(ctx.project);
    if (node && is.isGetAccessorDeclaration(node)) return node;
  }
  return undefined;
}

/**
 * Framework base classes from `@webda/models`. Like `Webda/CoreModel`, they are
 * the root every model derives from, not a domain ancestor, and are not
 * recorded.
 */
export const FRAMEWORK_BASE_MODELS = new Set(["Webda/Model", "Webda/UuidModel"]);

/**
 * The model a class is declared as by a dependency package.
 * @param ctx - analysis context
 * @param type - a class in a model's class tree
 * @param appPath - project directory
 * @returns the model, when the class is a dependency's domain model
 */
export function dependencyModelOf(ctx: AnalysisContext, type: Type, appPath: string): DependencyModel | undefined {
  const symbol: any = (type as any).getSymbol?.() ?? (type as any).symbol;
  const declaration = valueDeclarationOf(ctx, symbol);
  const fileName = declaration ? sourceFileOf(declaration)?.fileName : undefined;
  if (!fileName || !symbol?.name) return undefined;
  const model = dependencyModel(fileName, symbol.name, appPath);
  return model && !FRAMEWORK_BASE_MODELS.has(model.name) ? model : undefined;
}

/**
 * The error of a model extending one whose package has to be built again
 * @param name - the model
 * @param inherited - the model it extends
 * @returns the message
 */
export function formerModelError(name: string, inherited: DependencyModel): string {
  const { name: packageName } = manifestOf(inherited.root);
  return (
    `${name} extends ${inherited.name} of the package "${packageName}", built by a former version of the Webda ` +
    "compiler: which of its attributes are only for the server is not known. Rebuild or upgrade this package first"
  );
}

/**
 * Id of the declared type behind a (possibly instantiated) type — what
 * TypeScript 6's `getClassTree` records, as it re-reads each base through
 * `getTypeAtLocation(valueDeclaration)`.
 * @param ctx - analysis context
 * @param type - the type
 * @returns the declared type's id
 */
export function declaredId(ctx: AnalysisContext, type: Type): number {
  const symbol = type.getSymbol?.();
  if (!symbol) return type.id;
  /* v8 ignore start */
  try {
    return ctx.checker.getDeclaredTypeOfSymbol(symbol).id;
  } catch {
    return type.id;
  }
  /* v8 ignore stop */
}

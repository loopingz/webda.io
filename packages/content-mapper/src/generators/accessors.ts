/**
 * Accessor generator — the typed replacement for `createAccessorTransformer`
 * and `createDeclarationAccessorTransformer`.
 *
 * Handles all three coercion kinds from
 * `packages/ts-plugin/src/transforms/accessors.ts`:
 *
 * | kind                   | trigger                                   | generated |
 * |------------------------|-------------------------------------------|-----------|
 * | `builtin`              | type name in the coercion registry (Date) | asymmetric accessor pair |
 * | `set-method`           | type has a `@WebdaAutoSetter` `set(...)`  | asymmetric accessor pair |
 * | `relation-initializer` | type resolves to `ModelRelated`           | readonly initializer |
 *
 * The first two emit *asymmetric accessors*, which are ordinary TypeScript, so
 * any compiler produces the right `.js` and `.d.ts` with no plugin.
 */
import { SymbolFlags, TypeFlags } from "typescript/sync";
import { SyntaxKind, type SourceFile } from "typescript/ast";
import * as is from "typescript/ast/is";
import { createScanner } from "typescript/ast/scanner";
import { DEFAULT_COERCIONS } from "../coercions.ts";
import { GENERATED_BY } from "../schema/publicform.ts";
import { classesOf, isStatic, memberName } from "../context.ts";
import type { AnalysisContext, Edit, EditOrigin, FileEdits, GeneratedDiagnostic, Generator } from "../plan.ts";
import { unwrapOptionalTypeNode } from "../relations.ts";
import { ValueImports } from "./imports.ts";

/** Widened setter type + coercion expression for registry types. */
interface BuiltinRule {
  /**
   * Setter type
   */
  setterType: string;
  /**
   * Coerce
   */
  coerce: (v: string) => string;
}

/**
 * How to coerce each registry type at runtime.
 *
 * Which types coerce, and the widened setter type they accept, comes from
 * {@link DEFAULT_COERCIONS} so that this generator, `@webda/compiler` and the
 * language service cannot drift apart. Only the runtime coercion expression —
 * which is meaningless outside code generation — lives here.
 */
const COERCE_EXPRESSIONS: Record<string, (v: string) => string> = {
  Date: v => `new Date(${v} as string | number | Date)`
};

const BUILTINS: Record<string, BuiltinRule> = Object.fromEntries(
  Object.entries(DEFAULT_COERCIONS)
    .filter(([name]) => COERCE_EXPRESSIONS[name])
    .map(([name, rule]) => [name, { setterType: rule.setterType, coerce: COERCE_EXPRESSIONS[name] }])
);

/** An attribute whose type is coerced, that cannot get its accessor. */
const WQL_NO_ACCESSOR = 9007;

/** A `#private` member of a model: only the object itself has it, not the editable form its actions run on. */
const WQL_PRIVATE_MEMBER = 9008;

/** Set on the generated `toJSON`, so that it is not taken for a stored form the model wrote for itself. */
const GENERATED_MARK = `Symbol.for("webda.generated")`;

/** Class names treated as model bases. */
const MODEL_BASES = new Set(["Model", "UuidModel", "CoreModel"]);

/** Class names treated as parameter bases. */
const PARAMETERS_BASES = new Set(["Parameters", "ServiceParameters"]);

/**
 * Whether a class derives from any of `bases`, following the base chain through the checker.
 *
 * The direct `extends` clause is not enough. In `@webda/core`, `Ident extends
 * OwnerModel` and `SimpleUser extends User` are both models, several links away
 * from `UuidModel`; matching only the written base name silently skips them and
 * their fields are never coerced. The chain is walked with the checker so it also
 * crosses package boundaries into `@webda/models`.
 * @param ctx - analysis context
 * @param sf - file declaring the class
 * @param cls - the class declaration
 * @param bases - target base class names
 * @returns true when the class derives from one of `bases`
 */
function derivesFromBase(ctx: AnalysisContext, sf: any, cls: any, bases: Set<string>): boolean {
  // Cheap syntactic hit first: most classes name a known base directly.
  if (ctx.baseNames(sf, cls).some(b => bases.has(b))) return true;

  // `getTypeAtLocation` on a class declaration yields the static side, whose
  // base types are constructor types — the instance chain is what we need.
  const symbol = cls.name ? ctx.checker.getSymbolAtLocation(cls.name) : undefined;
  const declared = symbol ? ctx.checker.getDeclaredTypeOfSymbol(symbol) : undefined;
  if (!declared) return false;

  const seen = new Set<unknown>();
  const queue: any[] = [declared];
  while (queue.length) {
    const type = queue.shift();
    if (!type) continue;

    const symbol = type.getSymbol?.() ?? type.symbol;
    const name = symbol?.name;
    if (name && bases.has(name)) return true;
    // Keyed by declaration: a model may legitimately share its base's name,
    // e.g. sample-app's `User extends User` from `@webda/core`. Guarding on the
    // name alone stops the walk one link short and the class is never detected.
    const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
    const owner = declaration?.resolve(ctx.project);
    const file = (owner as any)?.getSourceFile?.()?.fileName ?? (owner as any)?._sourceFile?.fileName ?? "";
    const key = name ? `${name}@${file}` : type;
    if (seen.has(key)) continue;
    seen.add(key);

    // Guard against pathological hierarchies rather than trusting the graph.
    if (seen.size > 64) return false;

    // `getBaseTypes()` hands back instantiated references whose own bases are
    // empty, so a generic link such as `AbstractOwnerModel<T> extends UuidModel`
    // terminates the walk. Re-resolving each base through its symbol gets the
    // declared type, which does carry the next link.
    const resolved = symbol ? (ctx.checker.getDeclaredTypeOfSymbol(symbol) ?? type) : type;
    for (const base of resolved.getBaseTypes?.() ?? type.getBaseTypes?.() ?? []) queue.push(base);
  }
  return false;
}

/** Runtime class name that needs an initializer rather than an accessor. */
const RELATION_CONTAINER = "ModelRelated";

/** Options for the accessor generator. */
export interface AccessorOptions {
  /** Treat every class as eligible, not just models. */
  accessorsForAll?: boolean;
  /** Module specifier providing `WEBDA_STORAGE`. */
  storageModule?: string;
}

/** A part of the authored text. */
interface Authored {
  /** The text. */
  text: string;
  /** Its offset in the file. */
  start: number;
}

/** The declaration of a property, apart from its type and its initialiser. */
interface Declared {
  /** Its name, as written. */
  name: Authored;
  /** Its decorators, without the `@`. */
  decorators: Authored[];
  /** `private`, `protected`, `public` and `override`, each followed by a space. */
  modifiers: string;
  /** What a base class has under its name. */
  inherited?: "abstract" | "accessor" | "readonly";
  /** Whether it is `readonly`. */
  isReadonly: boolean;
  /** Whether it has a `?`. */
  isOptional: boolean;
  /** Name of its class. */
  className: string;
  /** How many type parameters its class has. */
  typeParameters: number;
}

/** A property resolved to a coercion. */
interface Resolved {
  /**
   * Name
   */
  name: string;
  /** Declared (read) type, as written. */
  typeText: string;
  /**
   * Kind
   */
  kind: "builtin" | "set-method" | "ctor-value" | "relation-initializer";
  /** Backing storage expression (`this[WEBDA_STORAGE]` for models, `this.__storage` for parameters). */
  storageExpr: string;
  /** Widened setter type, for accessor kinds. */
  setterType?: string;
  /** Coercion body for `builtin`. */
  coerce?: (v: string) => string;
  /** Runtime constructor name, for `set-method` / `relation-initializer`. */
  runtimeClass?: string;
  /** Argument list for that constructor, as source text. */
  ctorArg?: string;
  /** Identifiers `ctorArg` uses as runtime values. */
  ctorValues?: string[];
  /** Author's initialiser, see {@link renderInitializer}. */
  defaultExpr?: string;
  /** Offset of the initialiser in the file. */
  defaultStart?: number;
  /** Offset of the declared type in the file. */
  typeStart: number;
  /** Length of the declared type, as `typeText` can end with an added `| undefined`. */
  typeLength: number;
  /** What else the author declared. */
  declared: Declared;
  /**
   * Start
   */
  start: number;
  /**
   * End
   */
  end: number;
  /**
   * Indent
   */
  indent: string;
}

/**
 * Follow a type to the class that actually implements it, so aliases like
 * `ManyToOne<T>` resolve to `ModelLink` and `OneToMany<T>` to `ModelRelated`.
 * @param ctx - analysis context
 * @param typeNode - the property's type node
 * @returns the resolved class name, if any
 */
function resolveRuntimeClass(ctx: AnalysisContext, typeNode: any): string | undefined {
  const type = coreTypeOf(ctx, typeNode);
  if (!type) return undefined;
  const symbol = (type as any).getSymbol?.() ?? (type as any).symbol;
  const name = symbol?.name;
  if (name && name !== "__type") return name;
  // Fall back to the printed type, taking the head of `Foo<Bar>`.
  const printed = ctx.checker.typeToString(type);
  const head = /^([A-Za-z_$][\w$]*)/.exec(printed)?.[1];
  return head;
}

/**
 * Unwrap `undefined` / `null` from a union type to find a single non-nullable class type.
 * @param type - the resolved property type
 * @returns the unwrapped type, or undefined when multiple non-null members exist
 */
function unwrapNullableType(type: any): any {
  if (type.isUnionType?.()) {
    const nonNull = type.getTypes().filter((t: any) => !(t.flags & (TypeFlags.Undefined | TypeFlags.Null)));
    return nonNull.length === 1 ? nonNull[0] : undefined;
  }
  return type;
}

/**
 * The type of a property without `null` and `undefined`: a nullable relation is the relation.
 * @param ctx - analysis context
 * @param typeNode - the property's type node
 * @returns the type, as it is when several members are left
 */
function coreTypeOf(ctx: AnalysisContext, typeNode: any): any {
  const type = ctx.checker.getTypeFromTypeNode(typeNode);
  return (type && unwrapNullableType(type)) ?? type;
}

/**
 * Whether a type includes `null` or `undefined`, as written or through an alias.
 * @param ctx - analysis context
 * @param typeNode - the property's type node
 * @param typeText - the type, as written
 * @param empty - which one
 * @returns true when it does
 */
function accepts(ctx: AnalysisContext, typeNode: any, typeText: string, empty: "null" | "undefined"): boolean {
  if (new RegExp(`\\b${empty}\\b`).test(typeText)) return true;
  const type: any = ctx.checker.getTypeFromTypeNode(typeNode);
  const flag = empty === "null" ? TypeFlags.Null : TypeFlags.Undefined;
  return !!type?.isUnionType?.() && type.getTypes().some((member: any) => member.flags & flag);
}

/**
 * The registry rule of a type: the one of the class it is, through any alias and without `null` and `undefined`. A
 * union of a registry type with others has the rule of the type it starts with.
 * @param ctx - analysis context
 * @param typeNode - the property's type node
 * @param head - first name of the type, as written
 * @returns the rule, if any
 */
function builtinOf(ctx: AnalysisContext, typeNode: any, head: string): BuiltinRule | undefined {
  const name = unwrapNullableType(ctx.checker.getTypeFromTypeNode(typeNode))?.getSymbol?.()?.name ?? head;
  return Object.hasOwn(BUILTINS, name) ? BUILTINS[name] : undefined;
}

/**
 * What a class inherits under a name: TypeScript refuses an accessor that overrides a property (TS2611) and the reverse
 * (TS2610), and does not mind for what is abstract. A `readonly` attribute stays a property, unless it overrides an
 * accessor, and the others get an accessor.
 * @param ctx - analysis context
 * @param cls - the class declaration
 * @param name - the name of the member
 * @returns its kind, undefined when no base class has it
 */
function inheritedKind(ctx: AnalysisContext, cls: any, name: string): Declared["inherited"] {
  const heritage = cls.heritageClauses?.find((clause: any) => clause.token === SyntaxKind.ExtendsKeyword)?.types[0];
  const base = heritage && ctx.checker.getTypeAtLocation(heritage);
  const symbol = base && ctx.checker.getPropertyOfType(base, name);
  if (!symbol) return undefined;
  const member: any = symbol.valueDeclaration?.resolve(ctx.project);
  const kinds = new Set([...(member?.modifiers ?? [])].map(modifier => modifier.kind));
  if (kinds.has(SyntaxKind.AbstractKeyword)) return "abstract";
  if (!is.isPropertyDeclaration(member) || !kinds.has(SyntaxKind.ReadonlyKeyword)) return "accessor";
  return inheritedKind(ctx, member.parent, name) === "accessor" ? "accessor" : "readonly";
}

/**
 * Read what is declared with a property.
 * @param ctx - analysis context
 * @param sf - file declaring the class
 * @param cls - the class declaration
 * @param member - the property
 * @param modifiers - its modifiers and decorators
 * @param isOptional - whether it has a `?`
 * @returns the declaration
 */
function declaredOf(
  ctx: AnalysisContext,
  sf: SourceFile,
  cls: any,
  member: any,
  modifiers: any[],
  isOptional: boolean
): Declared {
  const kinds = new Set(modifiers.map(modifier => modifier.kind));
  const kept: [SyntaxKind, string][] = [
    [SyntaxKind.PublicKeyword, "public "],
    [SyntaxKind.ProtectedKeyword, "protected "],
    [SyntaxKind.PrivateKeyword, "private "],
    [SyntaxKind.OverrideKeyword, "override "]
  ];
  return {
    name: { text: ctx.textOf(sf, member.name), start: member.name.getStart() },
    decorators: modifiers
      .filter(modifier => is.isDecorator(modifier))
      .map(({ expression }) => ({ text: ctx.textOf(sf, expression), start: expression.getStart() })),
    modifiers: kept.flatMap(([kind, text]) => (kinds.has(kind) ? [text] : [])).join(""),
    inherited: inheritedKind(ctx, cls, member.name.text),
    isReadonly: kinds.has(SyntaxKind.ReadonlyKeyword),
    isOptional,
    className: cls.name.text,
    typeParameters: cls.typeParameters?.length ?? 0
  };
}

/**
 * Find a constructor tagged `@WebdaAutoSetter` on a value-object class (such as `FileSize` or `Duration`)
 * and return its first parameter type and class name.
 * @param ctx - analysis context
 * @param typeNode - the property's type node
 * @param type - the type that has the constructor, the one of the property by default
 * @returns `{ runtimeClass, paramType }` when the constructor carries `@WebdaAutoSetter`
 */
function autoSetterConstructor(
  ctx: AnalysisContext,
  typeNode: any,
  type: any = unwrapNullableType(ctx.checker.getTypeFromTypeNode(typeNode))
): { runtimeClass: string; paramType: string } | undefined {
  const symbol = type?.getSymbol?.();
  if (!symbol || !(symbol.flags & SymbolFlags.Class)) return undefined;

  const ctorType = ctx.checker.getTypeOfSymbol(symbol);
  // 1 === SignatureKind.Construct
  const sigs = ctx.checker.getSignaturesOfType(ctorType, 1 as any);
  for (const sig of sigs) {
    const declNode = (sig as any).declaration?.resolve?.(ctx.project);
    const owner = (declNode as any)?._sourceFile;
    if (!owner || !/@WebdaAutoSetter\b/.test(ctx.triviaOf(owner, declNode))) continue;
    if (!(declNode as any).parameters?.length) continue;
    const param = ctx.checker.getParameterType(sig, 0);
    return { runtimeClass: symbol.name, paramType: ctx.checker.typeToString(param, typeNode) };
  }
  return undefined;
}

/**
 * Find a `set` method tagged `@WebdaAutoSetter` on the property's type and
 * return its parameter type as a string.
 * @param ctx - analysis context
 * @param typeNode - the property's type node
 * @param type - the type that has the method, the one of the property by default
 * @returns the widened parameter type, if the tag is present
 */
function autoSetterParamType(
  ctx: AnalysisContext,
  typeNode: any,
  type: any = coreTypeOf(ctx, typeNode)
): string | undefined {
  if (!type) return undefined;

  const setSymbol = ctx.checker.getPropertyOfType(type, "set");
  if (!setSymbol) return undefined;

  const decl = setSymbol.valueDeclaration ?? setSymbol.declarations?.[0];
  const node = decl?.resolve(ctx.project);
  if (!node) return undefined;
  const owner = (node as any).getSourceFile?.() ?? (node as any)._sourceFile;
  if (!owner || !/@WebdaAutoSetter\b/.test(ctx.triviaOf(owner, node))) return undefined;

  const setType = ctx.checker.getTypeOfSymbol(setSymbol);
  if (!setType) return undefined;
  // 0 === SignatureKind.Call
  const sigs = ctx.checker.getSignaturesOfType(setType, 0 as any);
  if (!sigs.length) return undefined;
  return ctx.checker.typeToString(ctx.checker.getParameterType(sigs[0], 0), typeNode);
}

/**
 * The type an attribute without a declared type takes from its initial value, when it is one that is converted:
 * `Date` for `at = new Date()`. Such an attribute gets no accessor, as nothing says what it accepts.
 * @param ctx - analysis context
 * @param member - the property declaration
 * @returns the type, undefined when its values are stored as they are
 */
function inferredCoercionOf(ctx: AnalysisContext, member: any): string | undefined {
  const type = unwrapNullableType(ctx.checker.getTypeAtLocation(member));
  const name = type?.getSymbol?.()?.name;
  if (!name) return undefined;
  const converted =
    Object.hasOwn(BUILTINS, name) ||
    autoSetterConstructor(ctx, member, type) !== undefined ||
    autoSetterParamType(ctx, member, type) !== undefined;
  return converted ? ctx.checker.typeToString(type, member) : undefined;
}

/**
 * Whether a union holds a relation among other types: `ModelLink<A> | ModelLink<B>` or `ModelLink<A> | string`. Which
 * one a value is for cannot be told, so nothing converts it.
 * @param ctx - analysis context
 * @param typeNode - the property's type node
 * @returns true when it does
 */
function isMixedRelation(ctx: AnalysisContext, typeNode: any): boolean {
  const type: any = ctx.checker.getTypeFromTypeNode(typeNode);
  if (!type?.isUnionType?.() || unwrapNullableType(type)) return false;
  return type.getTypes().some((member: any) => autoSetterParamType(ctx, typeNode, member) !== undefined);
}

/**
 * The types a printed type names.
 *
 * Read from its tokens: the text also holds string literals (`"Small" | "Large"`), names of properties
 * (`{ Unit: string }`) and members of a namespace, which are not to be imported.
 * @param text - the type
 * @returns the capitalised names, with whether each is a namespace
 */
function typeNamesOf(text: string): [name: string, isNamespace: boolean][] {
  const names = new Map<string, boolean>();
  const scanner = createScanner(true, undefined, text);
  let previous = SyntaxKind.Unknown;
  let candidate: string | undefined;
  for (let token = scanner.scan(); ; token = scanner.scan()) {
    if (candidate && token !== SyntaxKind.ColonToken && token !== SyntaxKind.QuestionToken) {
      names.set(candidate, token === SyntaxKind.DotToken);
    }
    if (token === SyntaxKind.EndOfFile) return [...names];
    const isName = token === SyntaxKind.Identifier && previous !== SyntaxKind.DotToken;
    candidate = isName && /^[A-Z]/.test(scanner.getTokenValue()) ? scanner.getTokenValue() : undefined;
    previous = token;
  }
}

/**
 * How many parameters the runtime class's constructor declares.
 *
 * Read from the property's *type*, not by looking the class name up in the
 * file: `BelongTo<User>` resolves to `ModelLink`, which the file usually does
 * not import at all.
 * @param ctx - analysis context
 * @param typeNode - the property's type node
 * @returns the largest declared parameter count, or undefined
 */
function constructorParameterCount(ctx: AnalysisContext, typeNode: any): number | undefined {
  const symbol = coreTypeOf(ctx, typeNode)?.getSymbol?.();
  if (!symbol || !(symbol.flags & SymbolFlags.Class)) return undefined;
  const ctorType = ctx.checker.getTypeOfSymbol(symbol);
  // 1 === SignatureKind.Construct
  const counts = ctx.checker.getSignaturesOfType(ctorType, 1 as any).map(sig => sig.parameters.length);
  return counts.length ? Math.max(...counts) : undefined;
}

/** Constructor arguments for a relation, and the names they need at runtime. */
interface ConstructorArguments {
  /** The argument list, as source text. */
  text: string;
  /** Identifiers the arguments use as values. */
  values: string[];
}

/**
 * The runtime class a type argument names, falling back from a type parameter.
 *
 * On a generic class the written argument can be a type parameter, which does
 * not exist at runtime — `new ModelLink(T)` is a ReferenceError on first use,
 * and it is exactly what the TypeScript 6 transformer emits for
 * `AbstractOwnerModel<T extends User>`. The parameter's default, then its
 * constraint, is the most specific class that does exist.
 * @param ctx - analysis context
 * @param arg - the type argument
 * @returns a class name, or undefined
 */
function runtimeClassOf(ctx: AnalysisContext, arg: any): string | undefined {
  if (arg?.isTypeParameter?.()) {
    arg =
      (ctx.checker as any).getDefaultFromTypeParameter?.(arg) ??
      (ctx.checker as any).getConstraintOfTypeParameter?.(arg) ??
      undefined;
  }
  const name = arg?.getSymbol?.()?.name;
  // `__type` is a type literal
  return name && name !== "__type" && /^[A-Za-z_$][\w$]*$/.test(name) ? name : undefined;
}

/**
 * Constructor arguments for a relation class, derived from its type arguments.
 *
 * Decided by the kind of coercion, as the TypeScript 6 transformer decides it
 * — not by constructor arity, which the 7.1 API does not report reliably
 * (`minArgumentCount` is absent, so defaulted parameters count as required):
 *
 * - set-method (`ModelLink<T>`, `ModelLinksSimpleArray<T>`, ...): `(Target)`
 * - relation container (`ModelRelated<Target, Owner, "attribute">`):
 *   `(Target, this)`, plus the attribute when the author wrote one — a
 *   defaulted third parameter resolves to `""`, which is not what was written
 * @param ctx - analysis context
 * @param typeNode - the property's type node
 * @param kind - which coercion is being generated
 * @returns the arguments, or undefined when the target cannot be named
 */
function constructorArguments(
  ctx: AnalysisContext,
  typeNode: any,
  kind: "set-method" | "relation-initializer"
): ConstructorArguments | undefined {
  // A class whose constructor declares no parameters takes no arguments.
  // Parameter *count* is reliable in 7.1 where the minimum arity is not.
  if (constructorParameterCount(ctx, typeNode) === 0) return { text: "", values: [] };
  const type = coreTypeOf(ctx, typeNode);
  const args = type?.isTypeReference?.() ? ctx.checker.getTypeArguments(type as any) : [];
  if (resolveRuntimeClass(ctx, typeNode) === "ModelLinksAny") {
    const target = args[1];
    if (!target || target.getSymbol?.()?.name === "Storable") return { text: "", values: [] };
    const types = target.isUnionType() ? target.getTypes() : [target];
    const written = unwrapOptionalTypeNode(typeNode).typeArguments?.[1];
    const nodes = written && is.isUnionTypeNode(written) ? written.types : [written];
    const values = types.map((type: any) => {
      const node = nodes.find(
        (node: any) => node && ctx.checker.getTypeFromTypeNode(node).getSymbol?.() === type.getSymbol?.()
      );
      const name = node && is.isTypeReferenceNode(node) ? (node.typeName as any)?.text : undefined;
      return name ?? runtimeClassOf(ctx, type);
    });
    if (values.some((name: string) => !name || name === "default")) return undefined;
    return { text: `[${values.join(", ")}]`, values };
  }
  // The name as written, when it is a plain identifier naming a class: a
  // default export's symbol is called `default`, which is not what the file
  // binds it to. The symbol is only consulted for a type parameter, whose
  // written name does not exist at runtime — and only when it provably names
  // the same class as the resolved argument, since an alias may reorder its
  // parameters.
  const written = unwrapOptionalTypeNode(typeNode).typeArguments?.[0];
  const writtenName = written && is.isTypeReferenceNode(written) ? (written.typeName as any)?.text : undefined;
  const resolvedSymbol = args[0]?.isTypeParameter?.() ? undefined : args[0]?.getSymbol?.();
  const sameClass =
    !!resolvedSymbol &&
    (resolvedSymbol.flags & SymbolFlags.Class) !== 0 &&
    (resolvedSymbol.name === writtenName || resolvedSymbol.name === "default");
  const target = writtenName && sameClass ? writtenName : runtimeClassOf(ctx, args[0]);
  if (!target || target === "default") return undefined;

  if (kind === "set-method") return { text: target, values: [target] };

  const writtenCount = unwrapOptionalTypeNode(typeNode).typeArguments?.length ?? 0;
  if (writtenCount <= 2) return { text: `${target}, this`, values: [target] };
  if (!args[2]?.isStringLiteralType?.()) return undefined;
  return { text: `${target}, this, ${JSON.stringify(args[2].value)}`, values: [target] };
}

/**
 * Indentation of the line containing an offset.
 * @param text - file text
 * @param offset - offset within the line
 * @returns leading whitespace
 */
function indentAt(text: string, offset: number): string {
  const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
  const prefix = text.slice(lineStart, offset);
  return /^[ \t]*$/.test(prefix) ? prefix : "  ";
}

/** A generated text, with the origin of the parts copied from the authored one. */
class Rendered {
  /** The text so far. */
  text = "";
  /** Where its copied parts come from. */
  readonly origins: EditOrigin[] = [];

  /**
   * Add generated text
   * @param text - the text
   * @returns this
   */
  add(text: string): this {
    this.text += text;
    return this;
  }

  /**
   * Add a copy of the authored text
   * @param text - the text
   * @param start - its offset in the file
   * @returns this
   */
  copy(text: string, start: number): this {
    this.origins.push({ at: this.text.length, length: text.length, start, copied: true });
    return this.add(text);
  }

  /**
   * Add the declared type
   * @param r - the resolved coercion
   * @returns this
   */
  type(r: Resolved): this {
    return this.copy(r.typeText.slice(0, r.typeLength), r.typeStart).add(r.typeText.slice(r.typeLength));
  }
}

/**
 * Render the body of a getter, from the brace that opens it to the one that closes it.
 * @param r - the resolved coercion
 * @param out - where to add it
 * @param i - indentation of the getter
 */
function renderGetterBody(r: Resolved, out: Rendered, i: string): void {
  const slot = `${r.storageExpr}[${JSON.stringify(r.name)}]`;
  out.add(" {\n");
  if (r.runtimeClass === "ModelLinksAny") {
    out.add(`${i}  return ${slot} ??= new ${r.runtimeClass}(${r.ctorArg}) as ${r.typeText};\n${i}}`);
    return;
  }
  out.add(`${i}  return ${slot};\n${i}}`);
}

/**
 * Render what gives an attribute its initial value.
 *
 * An accessor has no initialiser, and a field of the same name would hide it. The value is assigned by the initialiser
 * of a `#private` field: it runs once per instance, where the attribute is declared, and goes through the setter, so
 * the value is stored as any other. A `#private` field is the only one that adds no property to the instance. It is
 * never read, which `noUnusedLocals` reports on the line of its name: that line has nothing of the author.
 *
 * The initialiser is what a function of the declared type returns: it is checked against it, as the initialiser of the
 * field was, although the setter accepts more.
 * @param r - the resolved coercion
 * @param out - where to add it
 */
function renderInitializer(r: Resolved, out: Rendered): void {
  if (r.defaultExpr === undefined) return;
  const i = r.indent;
  // `with-dash` and `with_dash` are two attributes
  const name = r.name.replace(/\W/g, character => `$${character.charCodeAt(0)}$`);
  out.add(`\n${i}// @ts-ignore\n${i}#__webda_${name}_initial:\n${i}  undefined = void (`);
  // On `return`, an initialiser that is not of the declared type is reported where the attribute is
  out.add(`(this as any)[${JSON.stringify(r.name)}] = ((): ${r.typeText} => {\n${i}    return `);
  out.copy(r.defaultExpr, r.defaultStart!).add(`;\n${i}  })());`);
}

/**
 * Render the body of a setter.
 * @param r - the resolved coercion
 * @param i - indentation of the setter
 * @returns the body, with its braces
 */
function renderSetterBody(r: Resolved, i: string): string {
  const slot = `${r.storageExpr}[${JSON.stringify(r.name)}]`;
  const lines: string[] = [" {"];
  if (r.kind === "builtin") {
    lines.push(`${i}  ${slot} = value !== undefined && value !== null ? ${r.coerce!("value")} : value;`);
  } else if (r.kind === "ctor-value") {
    lines.push(
      `${i}  ${slot} = value !== undefined && value !== null ? (value instanceof ${r.runtimeClass} ? value : new ${r.runtimeClass}(value as any)) : value;`
    );
  } else {
    // The TypeScript 6 transformer's exact structure, so the emit-parity
    // oracle proves equivalence instead of it being argued. `null` /
    // `undefined` clear the relation rather than being wrapped in a new one.
    if (r.runtimeClass === "ModelLinksAny") {
      lines.push(`${i}  const inst: ${r.typeText} = new ${r.runtimeClass}(${r.ctorArg});`);
      lines.push(`${i}  inst.set(value instanceof ${r.runtimeClass} ? value.toJSON() : value as any);`);
      lines.push(`${i}  ${slot} = inst;`);
    } else {
      lines.push(`${i}  if (value instanceof ${r.runtimeClass}) {`);
      lines.push(`${i}    ${slot} = value;`);
      lines.push(`${i}  } else if (value != null) {`);
      // `typeText` is the getter's type, with `| undefined` for an optional relation; the slot is `any`, so the
      // declared type is not narrowed by the `|| new ...` and `inst.set()` would fail a strict build (TS18048).
      lines.push(`${i}    const inst: NonNullable<${r.typeText}> = ${slot} || new ${r.runtimeClass}(${r.ctorArg});`);
      lines.push(`${i}    inst.set(value as any);`);
      lines.push(`${i}    ${slot} = inst;`);
      lines.push(`${i}  } else {`);
      lines.push(`${i}    ${slot} = value;`);
      lines.push(`${i}  }`);
    }
  }
  lines.push(`${i}}`);
  return lines.join("\n");
}

/** Name of the function {@link renderFieldDecorator} generates. */
const FIELD_DECORATOR = "__webdaField";

/** The options of the project the generated code depends on. */
interface Mode {
  /** `experimentalDecorators` */
  legacy: boolean;
  /** `emitDecoratorMetadata`, which only applies to the previous one. */
  metadata: boolean;
  /** `isolatedDeclarations`, which refuses a member with a computed name. */
  isolated: boolean;
}

/**
 * Name of a generated member the types should not have, where `isolatedDeclarations` refuses to hide it.
 * @param r - the resolved coercion
 * @param role - what the member is for
 * @returns the name
 */
function isolatedName(r: Resolved, role: "accessor" | "initializer"): string {
  return `__webda_${r.declared.className}_${r.name.replace(/\W/g, "_")}_${role}`;
}

/**
 * Render the arguments a decorator of a property starts with.
 * @param r - the resolved coercion
 * @param types - its type arguments after the class
 * @returns the text, up to the parenthesis
 */
function fieldDecoratorOf(r: Resolved, types: string[]): string {
  const { className, typeParameters } = r.declared;
  // The type parameters of the class do not exist where a decorator is evaluated
  const self = className + (typeParameters ? `<${Array(typeParameters).fill("any").join(", ")}>` : "");
  return `@${FIELD_DECORATOR}<${[self, ...types, JSON.stringify(r.name)].join(", ")}>(`;
}

/**
 * Render the legacy decorators of a property for its getter, see {@link renderFieldDecorator}.
 * @param r - the resolved coercion
 * @param out - where to add them
 * @param mode - how they are compiled
 */
function renderLegacyDecorators(r: Resolved, out: Rendered, mode: Mode): void {
  if (!mode.legacy || !r.declared.decorators.length) return;
  out.add(fieldDecoratorOf(r, []));
  let separator = "";
  if (mode.metadata) {
    out.add(r.runtimeClass ?? "Date");
    separator = ", ";
  }
  for (const { text, start } of r.declared.decorators) {
    out.add(separator).copy(text, start);
    separator = ", ";
  }
  out.add(`)\n${r.indent}`);
}

/**
 * Render the standard decorators of a property, see {@link renderFieldDecorator}.
 *
 * What they do to an instance happens where the attribute is declared: after the attributes above it, before the ones
 * below. Only a field runs there, so they decorate one, and remove it from the instance as soon as it is defined. Neither
 * the types nor the `.d.ts` see it, as its name has the type `never`: TypeScript refuses such a name for a field (TS1166),
 * but not what it means. The error is ignored on a line that has nothing of the author.
 * @param r - the resolved coercion
 * @param out - where to add them
 * @param mode - the options of the project
 */
function renderStandardDecorators(r: Resolved, out: Rendered, mode: Mode): void {
  const { decorators, className, typeParameters } = r.declared;
  if (mode.legacy || !decorators.length) return;
  const key = r.storageExpr === "this.__storage" ? `"__storage"` : "WEBDA_STORAGE";
  const i = r.indent;
  out.add(`\n${i}${fieldDecoratorOf(r, [typeParameters ? "any" : r.typeText])}() => ${className}, ${key}`);
  out.add(`, ${JSON.stringify(r.name)}`);
  for (const { text, start } of decorators) out.add(", ").copy(text, start);
  out.add(`)\n${i}`);
  out.add(
    mode.isolated
      ? `protected ${isolatedName(r, "initializer")}: any;`
      : `// @ts-ignore\n${i}["${FIELD_DECORATOR}" as never]: any;\n`
  );
}

/**
 * The function that applies the decorators of a property that has an accessor.
 *
 * A decorator written for a field must still be told it decorates one: most of them test `context.kind`, and the ones
 * of `@webda/decorators` take anything else for a call with arguments. It is generated in the file, and not imported,
 * so that a file with a decorated attribute needs no more dependency than any other.
 *
 * With the standard decorators, what a decorator does to the value goes through the accessor: the initialiser it returns
 * is given what the getter reads. A decorator that redefines the property of the instance, as `@NotEnumerable` does,
 * would hide the accessor: its flags are moved to the slot, that `toJSON` reads. A subclass that declares the attribute
 * again replaces its value and its flags, as it does for a field.
 *
 * With the legacy ones, a decorator receives the prototype, the name and no descriptor, and `design:type` is the declared
 * type and not the one of the setter.
 * @param mode - how the decorators are compiled
 * @returns the function
 */
function renderFieldDecorator(mode: Mode): string {
  const doc =
    "\n/** Generated by @webda/content-mapper: decorate an attribute that has an accessor, as the field it was. */\n";
  if (mode.legacy) {
    return `${doc}function ${FIELD_DECORATOR}<This, Name>(${mode.metadata ? "type: unknown, " : ""}...decorators: ((target: This, name: Name) => unknown)[]) {
  return (target: This, name: string): any => {${mode.metadata ? '\n    (Reflect as any).metadata?.("design:type", type)(target, name);' : ""}
    let descriptor: any;
    for (const decorator of decorators.reverse() as any[]) {
      descriptor = decorator(target, name, descriptor) || descriptor;
    }
    return descriptor ?? Object.getOwnPropertyDescriptor(target, name);
  };
}
`;
  }
  return `${doc}function ${FIELD_DECORATOR}<This, Value, Name>(
  classOf: () => { prototype: any },
  key: PropertyKey,
  name: string,
  ...decorators: ((
    value: undefined,
    context: ClassFieldDecoratorContext<This, Value> & { name: Name; private: false; static: false }
  ) => ((this: This, value: Value) => Value) | void)[]
) {
  const isRedeclared = (self: any) => {
    const { prototype } = classOf();
    for (let p = Object.getPrototypeOf(self); p && p !== prototype; p = Object.getPrototypeOf(p)) {
      if (Object.getOwnPropertyDescriptor(p, name)) return true;
    }
    return false;
  };
  return (_: undefined, context: ClassFieldDecoratorContext<any, any>): any => {
    const initializers: any[] = [];
    context.addInitializer(function (this: any) {
      delete this[context.name];
    });
    for (const decorator of decorators.reverse() as any[]) {
      const initializer = decorator(undefined, {
        kind: "field",
        name,
        static: false,
        private: false,
        metadata: context.metadata,
        access: {
          has: (self: any) => name in self,
          get: (self: any) => self[name],
          set: (self: any, value: any) => void (self[name] = value)
        },
        addInitializer: (added: any) => context.addInitializer(added)
      });
      if (initializer) initializers.unshift(initializer);
    }
    context.addInitializer(function (this: any) {
      const own = Object.getOwnPropertyDescriptor(this, name);
      if (!own?.configurable || !("value" in own)) return;
      delete this[name];
      if (isRedeclared(this)) return;
      if (own.value !== undefined) this[name] = own.value;
      Object.defineProperty(this[key], name, { ...own, value: this[key][name] });
    });
    if (!initializers.length) return;
    return function (this: any) {
      let value = Reflect.get(classOf().prototype, name, this);
      for (const initializer of initializers) value = initializer.call(this, value);
      if (value !== undefined && !isRedeclared(this)) this[name] = value;
    };
  };
}
`;
}

/**
 * Render the generated members for one resolved property.
 * @param r - the resolved coercion
 * @param mode - the options of the project
 * @returns generated TypeScript source, and what it copies from the authored one
 */
function render(r: Resolved, mode: Mode): Rendered {
  const out = new Rendered();
  const { name, decorators, modifiers, inherited, isReadonly, isOptional } = r.declared;
  const i = r.indent;

  if (r.kind === "relation-initializer") {
    // Not assignable, so no accessor pair — just a readonly initialised field.
    for (const { text, start } of decorators) out.add("@").copy(text, start).add(" ");
    out
      .add(`${modifiers}readonly `)
      .copy(name.text, name.start)
      .add(isOptional ? "?: " : ": ")
      .type(r);
    return out.add(` = new ${r.runtimeClass}(${r.ctorArg}) as ${r.typeText};`);
  }

  // The authored declaration is kept: the constructor can assign the attribute, and nothing else. It is not possible over
  // the accessor of a base class, and an `override` of nothing is left for TypeScript to report.
  const isDeclared = isReadonly
    ? inherited !== "accessor" &&
      (!!inherited || !modifiers.includes("override")) &&
      !(mode.isolated && mode.legacy && decorators.length > 0)
    : inherited === "readonly";
  if (isDeclared) {
    // A `declare` never has an `override`, even with `noImplicitOverride`
    out
      .add(`${modifiers.replace("override ", "")}declare ${isReadonly ? "readonly " : ""}`)
      .copy(name.text, name.start)
      .add(isOptional ? "?: " : ": ");
    out.copy(r.typeText.slice(0, r.typeLength), r.typeStart).add(`;\n${i}`);
  }
  // What restores a stored value needs the setter of a `readonly` attribute, but the types must not have it: a member
  // whose name has the type `never` is a member of the class at run time only.
  const isolated = isolatedName(r, "accessor");
  // TypeScript loses the name of a member with legacy decorators when it is a literal between brackets.
  const key = JSON.stringify(r.name) + (mode.legacy && decorators.length ? ".toString()" : "");
  const hidden = mode.isolated ? isolated : `[${key} as never]`;
  const hiddenModifiers = mode.isolated ? "protected " : "";

  renderLegacyDecorators(r, out, mode);
  if (isDeclared) out.add(`${hiddenModifiers}get ${hidden}`);
  else out.add(`${modifiers}get `).copy(name.text, name.start);
  out.add("(): ").type(r);
  renderGetterBody(r, out, i);

  // An `override` of nothing is an error, reported once
  const setterModifiers = inherited ? modifiers : modifiers.replace("override ", "");
  out.add(
    `\n${i}${isReadonly || isDeclared ? `${hiddenModifiers}set ${hidden}` : `${setterModifiers}set ${name.text}`}`
  );
  out.add(`(value: ${r.setterType})${renderSetterBody(r, i)}`);
  if ((isReadonly || isDeclared) && mode.isolated) {
    const descriptorOf = (member: string) => `Object.getOwnPropertyDescriptor(prototype, ${JSON.stringify(member)})!`;
    out.add(`\n${i}static {\n${i}  const prototype: any = this.prototype;\n`);
    out.add(
      `${i}  Object.defineProperty(prototype, ${JSON.stringify(r.name)}, {\n${i}    ...${descriptorOf(isolated)}`
    );
    if (!isDeclared) out.add(`,\n${i}    get: ${descriptorOf(r.name)}.get!`);
    out.add(`\n${i}  });\n${i}  delete prototype.${isolated};\n${i}}`);
  }
  renderInitializer(r, out);
  renderStandardDecorators(r, out, mode);
  return out;
}

/**
 * The `toJSON` the TypeScript 6 transformer injected, as source.
 *
 * Own properties first, then the storage slot, over whatever the parent
 * produced — so a subclass of a class that already merges storage is
 * unaffected, and the order matches what ships today. One deliberate
 * departure: when the parent hands back the instance itself, as
 * `Model.toJSON()` does, a fresh object is used instead.
 * @param i - indentation of the class members
 * @param overrides - whether it needs `override`: `noImplicitOverride` is set and a base class has a `toJSON`
 * @returns the method source, framed by newlines
 */
function renderToJson(i: string, overrides: boolean): string {
  return [
    "",
    `${i}/** ${GENERATED_BY}: include values held in WEBDA_STORAGE. */`,
    `${i}${overrides ? "override " : ""}toJSON(): any {`,
    // `as unknown` keeps the runtime check — a base may not define toJSON —
    // without TS2774 under `strict`.
    `${i}  const parent: any = (super.toJSON as unknown) ? super.toJSON() : {};`,
    // `Model.toJSON()` returns `this`: merging into it would only re-run the
    // setters, and the accessors would still be invisible to JSON.stringify.
    `${i}  const result: any = parent === this ? {} : parent;`,
    `${i}  for (const key of Object.keys(this)) {`,
    `${i}    result[key] = (this as any)[key];`,
    `${i}  }`,
    `${i}  Object.assign(result, (this as any)[WEBDA_STORAGE]);`,
    `${i}  return result;`,
    `${i}}`,
    `${i}static { Object.defineProperty(this.prototype.toJSON, ${GENERATED_MARK}, { value: true }); }`,
    ""
  ].join("\n");
}

/**
 * Create the accessor generator.
 * @param options - generator options
 * @returns a generator
 */
export function accessorsGenerator(options: AccessorOptions = {}): Generator {
  const storageModule = options.storageModule ?? "@webda/models";

  return {
    name: "accessors",
    /**
     * Perform analyze
     * @param ctx - the ctx
     * @returns the result
     */
    analyze(ctx: AnalysisContext): FileEdits[] {
      const out: FileEdits[] = [];
      const { experimentalDecorators, emitDecoratorMetadata, isolatedDeclarations, noImplicitOverride } =
        ctx.program.getCompilerOptions();
      const mode: Mode = {
        legacy: !!experimentalDecorators,
        metadata: !!emitDecoratorMetadata,
        isolated: !!isolatedDeclarations
      };

      for (const sf of ctx.sourceFiles) {
        const edits: Edit[] = [];
        const diagnostics: GeneratedDiagnostic[] = [];
        const imports = new ValueImports(ctx, sf, "accessors");
        let needsFieldDecorator: number | undefined;
        // The first property that needs it
        let storageAnchor: number | undefined;

        for (const cls of classesOf(sf)) {
          const isModel = derivesFromBase(ctx, sf, cls, MODEL_BASES);
          const isParameters = !isModel && derivesFromBase(ctx, sf, cls, PARAMETERS_BASES);
          const eligible = options.accessorsForAll || isModel || isParameters;
          if (!eligible) continue;
          const storageExpr = isParameters ? "this.__storage" : "this[WEBDA_STORAGE]";
          let transformed = false;

          for (const m of isModel ? cls.members : []) {
            const name = (m as any).name;
            if (name?.kind !== SyntaxKind.PrivateIdentifier) continue;
            const start = name.getStart();
            diagnostics.push({
              start,
              length: name.end - start,
              code: WQL_PRIVATE_MEMBER,
              severity: "warning",
              messageText: `'${ctx.textOf(sf, name)}' is a #private member: the methods that use it cannot run on the editable form of the model (getForUpdate(), forUpdate(), an action). Declare it with the 'private' keyword instead`
            });
          }

          // Never clobber an explicitly written accessor.
          const existing = new Set<string>();
          for (const m of cls.members) {
            if (is.isGetAccessorDeclaration(m) || is.isSetAccessorDeclaration(m)) {
              const n = memberName(m);
              if (n) existing.add(n);
            }
          }

          for (const m of cls.members) {
            if (!is.isPropertyDeclaration(m) || isStatic(m)) continue;
            const name = memberName(m);
            if (!name || existing.has(name)) continue;
            const modifiers: any[] = [...((m as any).modifiers ?? [])];
            const has = (kind: SyntaxKind) => modifiers.some(modifier => modifier.kind === kind);
            // It has no value: the class that implements it has the accessor
            if (has(SyntaxKind.AbstractKeyword)) continue;
            const anchor = (m.name as any).getStart();
            /**
             * Report that the attribute has no accessor: its values would be stored as they are given
             * @param reason - why
             */
            const refuse = (reason: string) => {
              diagnostics.push({
                start: anchor,
                length: m.name.end - anchor,
                code: WQL_NO_ACCESSOR,
                messageText: `The values assigned to '${name}' cannot be converted to its type: ${reason}`
              });
            };
            if (!m.type) {
              // `at = new Date()` is a Date for TypeScript, and a stored value would be restored as the text it is
              const inferred = inferredCoercionOf(ctx, m);
              if (inferred) refuse(`declare it, '${name}: ${inferred}'`);
              continue;
            }
            const initializer = (m as any).initializer;
            const defaultExpr = initializer ? ctx.textOf(sf, initializer) : undefined;

            const typeStart = (m.type as any).getStart?.() ?? (m.type as any).pos;
            const isOptional =
              Boolean((m as any).questionToken) ||
              (typeof typeStart === "number" && sf.text.slice(m.name.end, typeStart).includes("?"));
            const typeText = ctx.textOf(sf, m.type);
            const authored = {
              defaultExpr,
              defaultStart: initializer?.getStart(),
              typeStart: (m.type as any).getStart(),
              typeLength: typeText.length,
              declared: declaredOf(ctx, sf, cls, m, modifiers, isOptional)
            };
            const getterType = isOptional && !/\bundefined\b/.test(typeText) ? `${typeText} | undefined` : typeText;
            const start = (m as any).getStart();
            const indent = indentAt(sf.text, start);
            const head = /^([A-Za-z_$][\w$]*)/.exec(typeText)?.[1] ?? typeText;

            let resolved: Resolved | undefined;

            const builtin = builtinOf(ctx, m.type, head);
            if (builtin) {
              const hasUndefined = isOptional || accepts(ctx, m.type, typeText, "undefined");
              const hasNull = accepts(ctx, m.type, typeText, "null");
              let setterType = builtin.setterType;
              if (hasNull && !/\bnull\b/.test(setterType)) {
                setterType = `${setterType} | null`;
              }
              if (hasUndefined && !/\bundefined\b/.test(setterType)) {
                setterType = `${setterType} | undefined`;
              }
              resolved = {
                name,
                typeText: getterType,
                kind: "builtin",
                storageExpr,
                setterType,
                coerce: builtin.coerce,
                ...authored,
                start,
                end: m.end,
                indent
              };
            } else {
              const ctorValue = autoSetterConstructor(ctx, m.type);
              if (ctorValue) {
                const hasUndefined = isOptional || accepts(ctx, m.type, typeText, "undefined");
                const hasNull = accepts(ctx, m.type, typeText, "null");
                let setterType = ctorValue.paramType;
                if (!new RegExp(`\\b${ctorValue.runtimeClass}\\b`).test(setterType)) {
                  setterType = `${setterType} | ${ctorValue.runtimeClass}`;
                }
                if (hasNull && !/\bnull\b/.test(setterType)) {
                  setterType = `${setterType} | null`;
                }
                if (hasUndefined && !/\bundefined\b/.test(setterType)) {
                  setterType = `${setterType} | undefined`;
                }
                resolved = {
                  name,
                  typeText: getterType,
                  kind: "ctor-value",
                  storageExpr,
                  setterType,
                  runtimeClass: ctorValue.runtimeClass,
                  ...authored,
                  start,
                  end: m.end,
                  indent
                };
              } else {
                const runtimeClass = resolveRuntimeClass(ctx, m.type);
                if (runtimeClass === RELATION_CONTAINER) {
                  const ctor = constructorArguments(ctx, m.type, "relation-initializer");
                  // An author-written initialiser wins for a readonly field.
                  if (defaultExpr !== undefined) continue;
                  if (!ctor) {
                    refuse(`the class '${typeText}' links to is not known`);
                    continue;
                  }
                  resolved = {
                    name,
                    typeText,
                    kind: "relation-initializer",
                    storageExpr,
                    runtimeClass,
                    ctorArg: ctor.text,
                    ctorValues: ctor.values,
                    ...authored,
                    start,
                    end: m.end,
                    indent
                  };
                } else {
                  const param = autoSetterParamType(ctx, m.type);
                  const ctor = param && runtimeClass ? constructorArguments(ctx, m.type, "set-method") : undefined;
                  if (param && runtimeClass && ctor) {
                    const setterType =
                      isOptional && !/\bundefined\b/.test(typeText)
                        ? `${param} | ${typeText} | undefined`
                        : `${param} | ${typeText}`;
                    resolved = {
                      name,
                      typeText: getterType,
                      kind: "set-method",
                      storageExpr,
                      setterType,
                      runtimeClass,
                      ctorArg: ctor.text,
                      ctorValues: ctor.values,
                      ...authored,
                      start,
                      end: m.end,
                      indent
                    };
                  } else {
                    if (isMixedRelation(ctx, m.type)) {
                      refuse(
                        `'${typeText}' has a relation among other types, declare the attribute with the relation ` +
                          `alone, '| null' and '| undefined' apart`
                      );
                    } else if (param) {
                      refuse(`the class '${typeText}' links to is not known`);
                    }
                  }
                }
              }
            }

            if (!resolved) continue;
            const decorated = resolved.declared.decorators.length > 0 && resolved.kind !== "relation-initializer";
            if (decorated && has(SyntaxKind.AccessorKeyword)) {
              refuse("remove 'accessor', which its decorators depend on");
              continue;
            }
            // Whatever the generated members construct or test with
            // `instanceof` must survive emit as a value, and the types the
            // printed setter signature names but the file lacks
            // (`PrimaryKeyType<User>`) get an erased `import type`. The type
            // and the initialiser are the author's: if a name in them means
            // nothing, TypeScript says so. Promoted or added imports are
            // rolled back if any name cannot be made available, so a refused
            // property leaves nothing behind.
            const rollback = imports.checkpoint();
            const runtimeNames = [resolved.runtimeClass, ...(resolved.ctorValues ?? [])].filter(Boolean) as string[];
            // `BelongTo<User>` names the alias; the module that exports it is
            // where `ModelLink` is looked for.
            const via = [head, ...new Set(typeText.match(/[A-Za-z_$][\w$]*/g) ?? [])];
            const typeNames = typeNamesOf(resolved.setterType ?? "").filter(
              ([typeName]) => !runtimeNames.includes(typeName)
            );
            const missing =
              runtimeNames.find(runtime => !imports.ensure(runtime, m, via)) ??
              typeNames.find(([typeName, isNamespace]) => !imports.ensureType(typeName, m, via, isNamespace))?.[0];
            if (missing !== undefined) {
              rollback();
              refuse(`'${missing}' cannot be imported in this file`);
              continue;
            }
            const { text: rendered, origins } = render(resolved, mode);
            if (decorated) needsFieldDecorator ??= anchor;
            if (resolved.kind !== "relation-initializer" && !isParameters) storageAnchor ??= anchor;
            transformed = true;
            edits.push({ start, end: m.end, text: rendered, source: "accessors", anchor, origins });
          }

          // Any model class this generator touched gets the TypeScript 6
          // transformer's `toJSON`, unless it declares one. It is not
          // optional: `Model.toJSON()` returns `this`, `JSON.stringify` skips
          // the symbol-keyed storage, and without this every generated
          // accessor's value would be silently dropped from serialisation.
          // Parameters already define `toJSON()` merging `this.__storage`.
          if (transformed && !isParameters && !cls.members.some((member: any) => memberName(member) === "toJSON")) {
            const anchor = cls.name.getStart();
            storageAnchor ??= anchor;
            const close = cls.end - 1;
            const indent = indentAt(sf.text, (cls.members[0] as any)?.getStart?.() ?? close);
            const overrides = !!noImplicitOverride && inheritedKind(ctx, cls, "toJSON") !== undefined;
            const text = renderToJson(indent, overrides);
            edits.push({ start: close, end: close, text, source: "accessors", anchor });
          }
        }

        if (needsFieldDecorator !== undefined) {
          const end = sf.text.length;
          const text = renderFieldDecorator(mode);
          edits.push({ start: end, end, text, source: "accessors", anchor: needsFieldDecorator });
        }
        if (edits.length || diagnostics.length) {
          const needsStorage = storageAnchor !== undefined && !imports.binds("WEBDA_STORAGE");
          edits.push(...imports.collect());
          if (needsStorage) {
            edits.push({
              start: 0,
              end: 0,
              text: `import { WEBDA_STORAGE } from ${JSON.stringify(storageModule)};\n`,
              source: "accessors",
              anchor: storageAnchor
            });
          }
          out.push({ fileName: sf.fileName, edits, diagnostics });
        }
      }

      return out;
    }
  };
}

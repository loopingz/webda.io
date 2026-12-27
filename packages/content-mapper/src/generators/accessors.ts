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
import type { SourceFile } from "typescript/ast";
import * as is from "typescript/ast/is";
import { DEFAULT_COERCIONS } from "../coercions.ts";
import { GENERATED_BY } from "../schema/publicform.ts";
import { classesOf, isStatic, memberName } from "../context.ts";
import type { AnalysisContext, Edit, EditOrigin, FileEdits, Generator } from "../plan.ts";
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
  /** Author's initialiser, relocated into the getter as a fallback. */
  defaultExpr?: string;
  /** Offset of the initialiser in the file. */
  defaultStart?: number;
  /** Offset of the declared type in the file. */
  typeStart: number;
  /** Length of the declared type, as `typeText` can end with an added `| undefined`. */
  typeLength: number;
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
  const type = ctx.checker.getTypeFromTypeNode(typeNode);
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
 * Find a constructor tagged `@WebdaAutoSetter` on a value-object class (such as `FileSize` or `Duration`)
 * and return its first parameter type and class name.
 * @param ctx - analysis context
 * @param typeNode - the property's type node
 * @returns `{ runtimeClass, paramType }` when the constructor carries `@WebdaAutoSetter`
 */
function autoSetterConstructor(
  ctx: AnalysisContext,
  typeNode: any
): { runtimeClass: string; paramType: string } | undefined {
  const type = unwrapNullableType(ctx.checker.getTypeFromTypeNode(typeNode));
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
    return { runtimeClass: symbol.name, paramType: ctx.checker.typeToString(param) };
  }
  return undefined;
}

/**
 * Find a `set` method tagged `@WebdaAutoSetter` on the property's type and
 * return its parameter type as a string.
 * @param ctx - analysis context
 * @param typeNode - the property's type node
 * @returns the widened parameter type, if the tag is present
 */
function autoSetterParamType(ctx: AnalysisContext, typeNode: any): string | undefined {
  const type = ctx.checker.getTypeFromTypeNode(typeNode);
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
  const param = ctx.checker.getParameterType(sigs[0], 0);
  return param ? ctx.checker.typeToString(param) : undefined;
}

/**
 * Whether every identifier a generated snippet references is usable here.
 *
 * The emit-time transformer erased types, so a printed type could name classes
 * the file never imported and nothing noticed. Generated *source* is checked,
 * so `set x(value: string | Classroom | ...)` is TS2304 when `Classroom` is not
 * in scope, and `new BinariesImpl()` is TS2304 when the file imports the public
 * alias instead of the implementation.
 *
 * Conservative on purpose: anything not clearly resolvable means the property
 * is skipped and keeps today's behaviour.
 * @param ctx - analysis context
 * @param sf - file the snippet will live in
 * @param snippet - generated text to check
 * @param location - node used for scope resolution
 * @param provided - names the caller has just made available through imports
 * @returns true when every referenced name resolves
 */
function referencesResolve(
  ctx: AnalysisContext,
  sf: SourceFile,
  snippet: string,
  location: any,
  provided: Set<string> = new Set()
): boolean {
  const skip = new Set([
    "string",
    "number",
    "boolean",
    "any",
    "unknown",
    "never",
    "void",
    "null",
    "undefined",
    "object",
    "symbol",
    "bigint",
    "this",
    "value",
    "readonly",
    "get",
    "set",
    "new",
    "return",
    "if",
    "else",
    "const",
    "instanceof",
    "true",
    "false",
    "Date",
    "Record",
    "Array",
    "Promise",
    // Injected by this generator, so not yet resolvable in the authored text.
    "WEBDA_STORAGE"
  ]);
  for (const match of snippet.matchAll(/\b[A-Z][\w$]*\b/g)) {
    const name = match[0];
    if (skip.has(name) || provided.has(name)) continue;
    // A type-only import is legitimate inside a type annotation, so the test is
    // simply whether the name means anything here at all. Value positions are
    // checked separately by the caller, where the distinction matters.
    const asValue = ctx.checker.resolveName(name, SymbolFlags.Value, location);
    const asType = ctx.checker.resolveName(name, SymbolFlags.Type, location);
    if (!asValue && !asType) return false;
  }
  return true;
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
  const symbol = (ctx.checker.getTypeFromTypeNode(typeNode) as any)?.getSymbol?.();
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
  return name && /^[A-Za-z_$][\w$]*$/.test(name) ? name : undefined;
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
  const type = ctx.checker.getTypeFromTypeNode(typeNode);
  const args = type?.isTypeReference?.() ? ctx.checker.getTypeArguments(type as any) : [];
  if (resolveRuntimeClass(ctx, typeNode) === "ModelLinksAny") {
    const target = args[1];
    if (!target || target.getSymbol?.()?.name === "Storable") return { text: "", values: [] };
    const types = target.isUnionType() ? target.getTypes() : [target];
    const written = typeNode?.typeArguments?.[1];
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
  const written = typeNode?.typeArguments?.[0];
  const writtenName = written && is.isTypeReferenceNode(written) ? (written.typeName as any)?.text : undefined;
  const resolvedSymbol = args[0]?.isTypeParameter?.() ? undefined : args[0]?.getSymbol?.();
  const sameClass =
    !!resolvedSymbol &&
    (resolvedSymbol.flags & SymbolFlags.Class) !== 0 &&
    (resolvedSymbol.name === writtenName || resolvedSymbol.name === "default");
  const target = writtenName && sameClass ? writtenName : runtimeClassOf(ctx, args[0]);
  if (!target || target === "default") return undefined;

  if (kind === "set-method") return { text: target, values: [target] };

  const writtenCount = typeNode?.typeArguments?.length ?? 0;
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

/**
 * Render the generated members for one resolved property.
 * @param r - the resolved coercion
 * @returns generated TypeScript source, and what it copies from the authored one
 */
function render(r: Resolved): { text: string; origins: EditOrigin[] } {
  const slot = `${r.storageExpr}[${JSON.stringify(r.name)}]`;
  const i = r.indent;

  if (r.kind === "relation-initializer") {
    // Not assignable, so no accessor pair — just a readonly initialised field.
    const field = `readonly ${r.name}: `;
    return {
      text: `${field}${r.typeText} = new ${r.runtimeClass}(${r.ctorArg}) as ${r.typeText};`,
      origins: [{ at: field.length, length: r.typeLength, start: r.typeStart, copied: true }]
    };
  }

  const lines: string[] = [];
  const getter = `get ${r.name}(): `;
  const origins: EditOrigin[] = [{ at: getter.length, length: r.typeLength, start: r.typeStart, copied: true }];
  /**
   * Add a line that ends with the initialiser
   * @param before - what precedes it
   */
  const pushDefault = (before: string) => {
    const at = lines.join("\n").length + 1 + before.length;
    origins.push({ at, length: r.defaultExpr!.length, start: r.defaultStart!, copied: true });
    lines.push(`${before}${r.defaultExpr};`);
  };
  lines.push(`${getter}${r.typeText} {`);
  if (r.runtimeClass === "ModelLinksAny") {
    if (r.defaultExpr === undefined) {
      lines.push(`${i}  return ${slot} ??= new ${r.runtimeClass}(${r.ctorArg ?? ""}) as ${r.typeText};`);
    } else {
      lines.push(`${i}  if (${slot} === undefined) {`);
      // The setter accepts more than the declared type
      pushDefault(`${i}    const initial: ${r.typeText} = `);
      lines.push(`${i}    this.${r.name} = initial;`);
      lines.push(`${i}  }`);
      lines.push(`${i}  return ${slot};`);
    }
  } else {
    // Returned alone, the initialiser is checked against the declared type: the slot is `any`, and so is
    // `slot ?? initialiser`, which also splits an initialiser made of `||` or `? :`.
    if (r.defaultExpr !== undefined) pushDefault(`${i}  if (${slot} == null) return `);
    lines.push(`${i}  return ${slot};`);
  }
  lines.push(`${i}}`);
  lines.push(`${i}set ${r.name}(value: ${r.setterType}) {`);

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
      lines.push(`${i}  const inst: ${r.typeText} = new ${r.runtimeClass}(${r.ctorArg ?? ""});`);
      lines.push(`${i}  inst.set(value instanceof ${r.runtimeClass} ? value.toJSON() : value as any);`);
      lines.push(`${i}  ${slot} = inst;`);
    } else {
      lines.push(`${i}  if (value instanceof ${r.runtimeClass}) {`);
      lines.push(`${i}    ${slot} = value;`);
      lines.push(`${i}  } else if (value != null) {`);
      // `typeText` is the getter's type, with `| undefined` for an optional relation; the slot is `any`, so the
      // declared type is not narrowed by the `|| new ...` and `inst.set()` would fail a strict build (TS18048).
      lines.push(
        `${i}    const inst: NonNullable<${r.typeText}> = ${slot} || new ${r.runtimeClass}(${r.ctorArg ?? ""});`
      );
      lines.push(`${i}    inst.set(value as any);`);
      lines.push(`${i}    ${slot} = inst;`);
      lines.push(`${i}  } else {`);
      lines.push(`${i}    ${slot} = value;`);
      lines.push(`${i}  }`);
    }
  }

  lines.push(`${i}}`);
  return { text: lines.join("\n"), origins };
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
 * @returns the method source, framed by newlines
 */
function renderToJson(i: string): string {
  return [
    "",
    `${i}/** ${GENERATED_BY}: include values held in WEBDA_STORAGE. */`,
    `${i}toJSON(): any {`,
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

      for (const sf of ctx.sourceFiles) {
        const edits: Edit[] = [];
        const imports = new ValueImports(ctx, sf, "accessors");
        // The first property that needs it
        let storageAnchor: number | undefined;

        for (const cls of classesOf(sf)) {
          const isModel = derivesFromBase(ctx, sf, cls, MODEL_BASES);
          const isParameters = !isModel && derivesFromBase(ctx, sf, cls, PARAMETERS_BASES);
          const eligible = options.accessorsForAll || isModel || isParameters;
          if (!eligible) continue;
          const storageExpr = isParameters ? "this.__storage" : "this[WEBDA_STORAGE]";
          let transformed = false;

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
            if (!m.type) continue;
            // An initialiser is preserved by moving it into the getter as a
            // fallback. The observable trade-off is that an explicit
            // `undefined` now reads back as the default.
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
              typeLength: typeText.length
            };
            const getterType = isOptional && !/\bundefined\b/.test(typeText) ? `${typeText} | undefined` : typeText;
            const start = (m as any).getStart();
            const indent = indentAt(sf.text, start);
            const head = /^([A-Za-z_$][\w$]*)/.exec(typeText)?.[1] ?? typeText;

            let resolved: Resolved | undefined;

            const builtin = BUILTINS[head];
            if (builtin) {
              const hasUndefined = isOptional || /\bundefined\b/.test(typeText);
              const hasNull = /\bnull\b/.test(typeText);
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
                const hasUndefined = isOptional || /\bundefined\b/.test(typeText);
                const hasNull = /\bnull\b/.test(typeText);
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
                  if (defaultExpr !== undefined || !ctor) continue;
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
                  }
                }
              }
            }

            if (!resolved) continue;
            const { text: rendered, origins } = render(resolved);
            const anchor = (m.name as any).getStart();
            // Whatever the generated members construct or test with
            // `instanceof` must survive emit as a value. Promoted or added
            // imports are rolled back if any name cannot be made available, so
            // a skipped property leaves nothing behind.
            const rollback = imports.checkpoint();
            const runtimeNames = [resolved.runtimeClass, ...(resolved.ctorValues ?? [])].filter(Boolean) as string[];
            // `BelongTo<User>` names the alias; the module that exports it is
            // where `ModelLink` is looked for.
            const via = [head, ...new Set(typeText.match(/[A-Za-z_$][\w$]*/g) ?? [])];
            // Then everything else they mention must already exist here. The
            // runtime names were just made available, so they count.
            // Types the printed setter signature names but the file lacks
            // (`PrimaryKeyType<User>`) get an erased `import type`.
            const typeNames = [...new Set(resolved.setterType?.match(/\b[A-Z][\w$]*\b/g) ?? [])];
            if (
              !runtimeNames.every(runtime => imports.ensure(runtime, m, via)) ||
              !typeNames.every(typeName => runtimeNames.includes(typeName) || imports.ensureType(typeName, m, via)) ||
              !referencesResolve(ctx, sf, rendered, m, new Set([...runtimeNames, ...typeNames]))
            ) {
              rollback();
              continue;
            }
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
            edits.push({ start: close, end: close, text: renderToJson(indent), source: "accessors", anchor });
          }
        }

        if (edits.length) {
          edits.push(...imports.collect());
          if (storageAnchor !== undefined && !new RegExp(`\\bWEBDA_STORAGE\\b`).test(sf.text)) {
            edits.push({
              start: 0,
              end: 0,
              text: `import { WEBDA_STORAGE } from ${JSON.stringify(storageModule)};\n`,
              source: "accessors",
              anchor: storageAnchor
            });
          }
          out.push({ fileName: sf.fileName, edits });
        }
      }

      return out;
    }
  };
}

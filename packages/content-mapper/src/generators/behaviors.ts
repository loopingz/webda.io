/**
 * Behaviour generator — the typed replacement for
 * `@webda/ts-plugin/transforms/behaviors.ts`.
 *
 * The original builds its output with `ts.factory`, which TypeScript 7 removed.
 * The generated members are ordinary TypeScript, so they are emitted as text
 * through the shared plan model instead.
 *
 * Two independent augmentations:
 *
 * | target | generated |
 * |---|---|
 * | class tagged `@WebdaBehavior` | `[WEBDA_STORAGE]` slot, `parent` getter, `toJSON()` |
 * | class holding Behaviour-typed properties | `__hydrateBehaviors(rawData?)` |
 *
 * A class can be both. Author-written `toJSON` or `__hydrateBehaviors` is never
 * replaced.
 */
import { SyntaxKind } from "typescript/ast";
import type { SourceFile } from "typescript/ast";
import * as is from "typescript/ast/is";
import { classesOf, isStatic, memberName } from "../context.ts";
import { GENERATED_BY } from "../schema/publicform.ts";
import { ValueImports } from "./imports.ts";
import type { AnalysisContext, Edit, EditOrigin, FileEdits, GeneratedDiagnostic, Generator } from "../plan.ts";

/**
 * Storage slot backing a Behaviour's `parent` reference.
 *
 * Must match `BEHAVIOR_PARENT_KEY` in `@webda/ts-plugin`: the per-Behaviour
 * `parent` getter reads it and `toJSON` filters it out, so a mismatch silently
 * serialises the parent back into stored data.
 */
export const BEHAVIOR_PARENT_KEY = "__parent__";

/** An attribute typed by a Behavior, that cannot be attached to it. */
const WQL_NO_BEHAVIOR = 9009;

/** Options for the behaviour generator. */
export interface BehaviorOptions {
  /** Module specifier providing `WEBDA_STORAGE`. */
  storageModule?: string;
}

/**
 * Whether a class carries the `@WebdaBehavior` JSDoc tag.
 *
 * Discovery is by tag rather than decorator, matching the compiler, so the
 * marker leaves no runtime trace.
 * @param ctx - analysis context
 * @param sf - file declaring the class
 * @param cls - the class declaration
 * @returns true when the class is a Behaviour
 */
function hasBehaviorTag(ctx: AnalysisContext, sf: SourceFile, cls: any): boolean {
  return /@WebdaBehavior\b/.test(ctx.triviaOf(sf, cls));
}

/**
 * Resolve a property's type to a Behaviour class name.
 *
 * Returns undefined for primitives and for classes without the tag.
 * @param ctx - analysis context
 * @param sf - file holding the property
 * @param typeNode - the property's type node
 * @returns the Behaviour class name, when usable at runtime
 */
function resolveBehaviorClass(ctx: AnalysisContext, sf: SourceFile, typeNode: any): string | undefined {
  const type = ctx.checker.getTypeFromTypeNode(typeNode);
  if (!type) return undefined;

  const symbol = (type as any).getSymbol?.() ?? (type as any).symbol;
  const name = symbol?.name;
  if (!name || !/^[A-Za-z_$][\w$]*$/.test(name)) return undefined;

  const declaration = symbol.valueDeclaration ?? symbol.declarations?.[0];
  const node = declaration?.resolve(ctx.project);
  if (!node || !is.isClassDeclaration(node)) return undefined;

  const owner = (node as any).getSourceFile?.() ?? (node as any)._sourceFile;
  if (!owner || !/@WebdaBehavior\b/.test(ctx.triviaOf(owner, node))) return undefined;

  // The symbol name can differ from what the file imports — `@webda/core`
  // exposes the alias `Binaries` while the class is `BinariesImpl`. Whether it
  // can be made a runtime value here is the caller's decision, through
  // `ValueImports`, which promotes or adds the import or refuses.
  void sf;
  return name;
}

/**
 * Whether the class already declares the `[WEBDA_STORAGE]` slot.
 *
 * The name is computed, so `memberName` returns undefined for it and a
 * name-based lookup silently misses it — injecting a second declaration then
 * produces TS2300/TS2687/TS2416 against the inherited one.
 * @param ctx - analysis context
 * @param sf - file declaring the class
 * @param cls - the class declaration
 * @returns true when a storage slot is already declared
 */
function hasStorageSlot(ctx: AnalysisContext, sf: SourceFile, cls: any): boolean {
  for (const member of cls.members ?? []) {
    const name = (member as any).name;
    if (name && /\bWEBDA_STORAGE\b/.test(ctx.textOf(sf, name))) return true;
  }

  // The slot may be inherited with a narrower shape — `@webda/core`'s binary
  // service declares `protected [WEBDA_STORAGE]: { service: ... }`. Redeclaring
  // it as a loose record is TS2416, and skipping the redeclaration keeps the
  // base type intact. Unique-symbol keys surface as `__@WEBDA_STORAGE@<id>`.
  const symbol = cls.name ? ctx.checker.getSymbolAtLocation(cls.name) : undefined;
  const declared = symbol ? ctx.checker.getDeclaredTypeOfSymbol(symbol) : undefined;
  for (const property of (declared as any)?.getProperties?.() ?? []) {
    if (/WEBDA_STORAGE/.test(property.name ?? "")) return true;
  }
  return false;
}

/**
 * Names of members the class already declares.
 * @param cls - the class declaration
 * @returns declared member names
 */
function declaredMembers(cls: any): Set<string> {
  const names = new Set<string>();
  for (const member of cls.members ?? []) {
    const name = memberName(member);
    if (name) names.add(name);
  }
  return names;
}

/**
 * Whether a base class of the class has a `__hydrateBehaviors`: one that is written, as `Model` does, or one that is
 * generated for a class of the project, which the checker does not see yet.
 * @param ctx - analysis context
 * @param sf - file declaring the class
 * @param cls - the class declaration
 * @returns true when the generated method overrides another one
 */
function inheritsHydration(ctx: AnalysisContext, sf: SourceFile, cls: any): boolean {
  const heritage = cls.heritageClauses?.find((clause: any) => clause.token === SyntaxKind.ExtendsKeyword)?.types[0];
  const type = heritage && ctx.checker.getTypeAtLocation(heritage);
  if (!type) return false;
  if (ctx.checker.getPropertyOfType(type, "__hydrateBehaviors")) return true;
  const base = (type as any).getSymbol()?.valueDeclaration?.resolve(ctx.project);
  if (!base || !is.isClassDeclaration(base)) return false;
  const holds = (base as any).members.some(
    (member: any) =>
      is.isPropertyDeclaration(member) &&
      !isStatic(member) &&
      (member as any).type &&
      resolveBehaviorClass(ctx, sf, (member as any).type)
  );
  return holds || inheritsHydration(ctx, sf, base);
}

/**
 * The `toJSON` injected into Behaviour classes.
 *
 * Copies own properties, then merges the storage slot while dropping the parent
 * back-reference — serialising it would create a cycle.
 * @param i - indentation of class members
 * @returns generated source
 */
function renderToJSON(i: string): string {
  return [
    `${i}/** ${GENERATED_BY}: the attributes of the behavior, without its parent. */`,
    `${i}toJSON() {`,
    `${i}  const result: Record<string, any> = {};`,
    `${i}  for (const key of Object.keys(this)) {`,
    `${i}    result[key] = (this as any)[key];`,
    `${i}  }`,
    `${i}  const storage: Record<string, any> | undefined = (this as any)[WEBDA_STORAGE];`,
    `${i}  if (storage) {`,
    `${i}    for (const key of Object.keys(storage)) {`,
    `${i}      if (key !== ${JSON.stringify(BEHAVIOR_PARENT_KEY)}) {`,
    `${i}        result[key] = storage[key];`,
    `${i}      }`,
    `${i}    }`,
    `${i}  }`,
    `${i}  return result;`,
    `${i}}`
  ].join("\n");
}

/**
 * One hydration block, for a single Behaviour-typed property.
 *
 * Takes the current value or the raw stored value, coerces it into a Behaviour
 * instance, and links it back to its owner.
 * @param property - property name
 * @param behaviorClass - Behaviour class to instantiate
 * @param i - indentation of the method body
 * @param arrayLike - fill an Array-derived behaviour item by item
 * @returns generated source
 */
function renderHydrationBlock(property: string, behaviorClass: string, i: string, arrayLike = false): string {
  const key = JSON.stringify(property);
  // An Array-derived behaviour (`BinariesImpl`) is filled item by item, as
  // the TypeScript 6 transformer does. `Object.assign` onto an array copies
  // indices but is not what ships, and the oracle holds it to what ships.
  const fill = arrayLike
    ? [
        `${i}    if (Array.isArray(v)) {`,
        `${i}      for (const item of v) {`,
        `${i}        inst.push(item);`,
        `${i}      }`,
        `${i}    }`
      ]
    : [
        `${i}    if (v !== undefined && v !== null) {`,
        // What a class with critical attributes has: an object of another copy of the class holds them where
        // Object.assign does not look
        `${i}      const assign = (inst as any)[Symbol.for("webda.assignAll")];`,
        `${i}      if (assign) {`,
        `${i}        assign.call(inst, v);`,
        `${i}      } else {`,
        `${i}        Object.assign(inst, v);`,
        `${i}      }`,
        `${i}    }`
      ];
  return [
    `${i}{`,
    `${i}  let v: any = this.${property};`,
    `${i}  if (rawData !== undefined && rawData !== null && rawData[${key}] !== undefined) {`,
    `${i}    v = rawData[${key}];`,
    `${i}  }`,
    `${i}  if (!(v instanceof ${behaviorClass})) {`,
    `${i}    const inst = new ${behaviorClass}();`,
    ...fill,
    `${i}    v = inst;`,
    `${i}  }`,
    `${i}  (v as any)[WEBDA_STORAGE] = (v as any)[WEBDA_STORAGE] || {};`,
    `${i}  (v as any)[WEBDA_STORAGE][${JSON.stringify(BEHAVIOR_PARENT_KEY)}] = { instance: this, attribute: ${key} };`,
    `${i}  this.${property} = v;`,
    `${i}}`
  ].join("\n");
}

/**
 * Create the behaviour generator.
 * @param options - generator options
 * @returns a generator
 */
export function behaviorsGenerator(options: BehaviorOptions = {}): Generator {
  const storageModule = options.storageModule ?? "@webda/models";

  return {
    name: "behaviors",
    /**
     * Perform analyze
     * @param ctx - the ctx
     * @returns the result
     */
    analyze(ctx: AnalysisContext): FileEdits[] {
      const out: FileEdits[] = [];

      const { noImplicitOverride } = ctx.program.getCompilerOptions();
      for (const sf of ctx.sourceFiles) {
        const edits: Edit[] = [];
        const diagnostics: GeneratedDiagnostic[] = [];
        const imports = new ValueImports(ctx, sf, "behaviors");
        // The first class that needs it
        let storageAnchor: number | undefined;

        for (const cls of classesOf(sf)) {
          const existing = declaredMembers(cls);
          // Members start immediately after the class's `{`; the closing brace
          // is the last character of the declaration.
          const openPos = (cls.members as any)?.pos ?? undefined;
          const closePos = cls.end - 1;
          if (openPos === undefined) continue;

          const memberIndent = `${ctx.textOf(sf, cls).match(/\n([ \t]+)\S/)?.[1] ?? "  "}`;

          const anchor = cls.name.getStart();
          if (hasBehaviorTag(ctx, sf, cls)) {
            storageAnchor ??= anchor;
            if (!hasStorageSlot(ctx, sf, cls)) {
              edits.push({
                start: openPos,
                end: openPos,
                text: `\n${memberIndent}[WEBDA_STORAGE]: Record<string, any> = {};`,
                source: "behaviors",
                anchor
              });
            }
            if (!existing.has("parent")) {
              edits.push({
                start: closePos,
                end: closePos,
                // Never part of a schema: toJSON() leaves it out
                text: `${memberIndent}/** @SchemaIgnore */\n${memberIndent}get parent() { return this[WEBDA_STORAGE][${JSON.stringify(
                  BEHAVIOR_PARENT_KEY
                )}]; }\n`,
                source: "behaviors",
                anchor
              });
            }
            // An author-written toJSON wins; replacing it would drop their shape.
            if (!existing.has("toJSON")) {
              edits.push({
                start: closePos,
                end: closePos,
                text: `${renderToJSON(memberIndent)}\n`,
                source: "behaviors",
                anchor
              });
            }
          }

          // Behaviour-typed properties anywhere gain hydration.
          if (existing.has("__hydrateBehaviors")) continue;
          const blocks: { text: string; start: number }[] = [];
          for (const member of cls.members ?? []) {
            if (!is.isPropertyDeclaration(member) || isStatic(member)) continue;
            const name = memberName(member);
            if (!name || !(member as any).type) continue;
            const typeNode = (member as any).type;
            const behaviorClass = resolveBehaviorClass(ctx, sf, typeNode);
            if (!behaviorClass) continue;
            // `new BinariesImpl()` needs a binding. `Binaries<...>` names the
            // alias, so its module is where the class is looked for.
            const via = [...new Set(ctx.textOf(sf, typeNode).match(/[A-Za-z_$][\w$]*/g) ?? [])];
            if (!imports.ensure(behaviorClass, typeNode, via)) {
              const start = (member as any).name.getStart();
              diagnostics.push({
                start,
                length: (member as any).name.end - start,
                code: WQL_NO_BEHAVIOR,
                messageText: `'${name}' is not attached to its Behavior: '${behaviorClass}' cannot be imported in this file. Export it from the module that the file imports the attribute type from`
              });
              continue;
            }
            const arrayLike = ctx.checker.isArrayLikeType(ctx.checker.getTypeFromTypeNode(typeNode));
            const text = renderHydrationBlock(name, behaviorClass, `${memberIndent}  `, arrayLike);
            blocks.push({ text, start: (member as any).name.getStart() });
          }
          if (!blocks.length) continue;

          // A subclass adds its own behaviors without dropping its base's password/MFA attributes.
          const base = ctx.baseNames(sf, cls)[0];
          const inherited = base
            ? `${memberIndent}  (${base}.prototype as any).__hydrateBehaviors?.call(this, rawData);\n`
            : "";
          storageAnchor ??= blocks[0].start;
          const modifier = noImplicitOverride && inheritsHydration(ctx, sf, cls) ? "override " : "";
          let text = `${memberIndent}protected ${modifier}__hydrateBehaviors(rawData?: any): void {\n${inherited}`;
          const origins: EditOrigin[] = [];
          for (const block of blocks) {
            origins.push({ at: text.length, length: block.text.length, start: block.start });
            text += `${block.text}\n`;
          }
          text += `${memberIndent}}\n`;
          edits.push({ start: closePos, end: closePos, text, source: "behaviors", anchor, origins });

          // What a constructor of the class assigned to these attributes is hydrated when it ends: `new` gives the
          // same object as `load()` does. A constructor that returns before its end does it itself.
          const constructor = cls.members.find((member: any) => member.kind === SyntaxKind.Constructor && member.body);
          if (constructor) {
            const end = (constructor as any).body.end - 1;
            edits.push({
              start: end,
              end,
              text: `${memberIndent}this.__hydrateBehaviors();\n${memberIndent}`,
              source: "behaviors",
              anchor
            });
          }
        }

        if (edits.length) {
          const needsStorage = storageAnchor !== undefined && !imports.binds("WEBDA_STORAGE");
          edits.push(...imports.collect());
          if (needsStorage) {
            edits.push({
              start: 0,
              end: 0,
              text: `import { WEBDA_STORAGE } from ${JSON.stringify(storageModule)};\n`,
              source: "behaviors",
              anchor: storageAnchor
            });
          }
        }
        if (edits.length || diagnostics.length) out.push({ fileName: sf.fileName, edits, diagnostics });
      }

      return out;
    }
  };
}

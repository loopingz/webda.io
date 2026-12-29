/**
 * Critical attributes generator: `@critical` on an attribute of a model or of a behavior.
 *
 * A critical attribute never travels with its object: it is not enumerable, so `JSON.stringify`, a spread,
 * `Object.keys` and a logger leave it out. A field cannot be that, as it is defined on each object when it is built.
 * The attribute is therefore only declared, and its class registers it with `defineCritical` of `@webda/models`,
 * which installs an accessor on the prototype. It is imported from a module the file already imports when one exports
 * it:
 *
 * | authored | generated |
 * |---|---|
 * | `__hash?: string;` | `declare __hash?: string;` |
 * | the class | `static { __webdaCritical(this, ["__hash"]); }` |
 *
 * A subclass that declares the attribute again keeps it critical, with or without the tag. A subclass with its own
 * `toJSON()`, written or generated for a behavior, registers itself too: the stored form goes through `toJSON()`.
 */
import { SyntaxKind, type SourceFile } from "typescript/ast";
import * as is from "typescript/ast/is";
import { classesOf, isStatic, memberName } from "../context.ts";
import type { AnalysisContext, Edit, FileEdits, GeneratedDiagnostic, Generator } from "../plan.ts";

/** The local name of `defineCritical` in a generated file: no author uses it */
const DEFINE = "__webdaCritical";

/** A critical attribute cannot be given a value where it is declared. */
const CRITICAL_INITIALIZER = 9008;

/** `@critical` as a tag of a documentation comment, not in a code span */
const CRITICAL_TAG = /(^|[\s*])@critical(?![\w$-])/;

/** Options for the critical attributes generator. */
export interface CriticalOptions {
  /** Module specifier providing `defineCritical`. */
  storageModule?: string;
}

/**
 * The class a class extends.
 * @param ctx - analysis context
 * @param cls - the class declaration
 * @returns its type, undefined without `extends`
 */
function baseTypeOf(ctx: AnalysisContext, cls: any): any {
  const heritage = cls.heritageClauses?.find((clause: any) => clause.token === SyntaxKind.ExtendsKeyword)?.types[0];
  return heritage ? ctx.checker.getTypeAtLocation(heritage) : undefined;
}

/**
 * Whether a property of a type is critical: tagged where it is declared, or in a class above.
 * @param ctx - analysis context
 * @param symbol - the property
 * @returns true when it is
 */
function isCriticalSymbol(ctx: AnalysisContext, symbol: any): boolean {
  if (symbol.getJsDocTags?.(ctx.checker).some((tag: any) => tag.name === "critical")) return true;
  const member: any = symbol.valueDeclaration?.resolve(ctx.project);
  const owner = member?.parent;
  if (!owner || !is.isClassDeclaration(owner)) return false;
  const inherited = memberName(member) && baseTypeOf(ctx, owner);
  const above = inherited && ctx.checker.getPropertyOfType(inherited, memberName(member)!);
  return above ? isCriticalSymbol(ctx, above) : false;
}

/**
 * The critical attributes a class declares: the ones it tags, and the ones of a parent class it declares again.
 * @param ctx - analysis context
 * @param sf - file declaring the class
 * @param cls - the class declaration
 * @returns their declarations
 */
export function criticalMembers(ctx: AnalysisContext, sf: SourceFile, cls: any): any[] {
  const base = baseTypeOf(ctx, cls);
  return (cls.members ?? []).filter((member: any) => {
    const name = memberName(member);
    if (!name || !is.isPropertyDeclaration(member) || isStatic(member)) return false;
    if (CRITICAL_TAG.test(ctx.triviaOf(sf, member))) return true;
    const inherited = base && ctx.checker.getPropertyOfType(base, name);
    return inherited ? isCriticalSymbol(ctx, inherited) : false;
  });
}

/**
 * Whether a class inherits a critical attribute.
 * @param ctx - analysis context
 * @param cls - the class declaration
 * @returns true when a parent class has one
 */
function inheritsCritical(ctx: AnalysisContext, cls: any): boolean {
  const base = baseTypeOf(ctx, cls);
  if (!base) return false;
  return ctx.checker.getPropertiesOfType(base).some((symbol: any) => isCriticalSymbol(ctx, symbol));
}

/**
 * The module a file takes `defineCritical` from: one it already imports, so that a package needs no other dependency
 * than the ones its author chose (`@webda/core` gives it as `@webda/models` does).
 * @param ctx - analysis context
 * @param sf - the file
 * @param storageModule - the module to use when the file imports none that exports it
 * @returns the module specifier, quoted
 */
function providerOf(ctx: AnalysisContext, sf: SourceFile, storageModule: string): string {
  const found: string[] = [];
  for (const statement of sf.statements) {
    if (!is.isImportDeclaration(statement)) continue;
    const specifier = (statement as any).moduleSpecifier;
    const symbol = specifier && ctx.checker.getSymbolAtLocation(specifier);
    if (symbol && ctx.checker.getExportsOfModule(symbol).some((exported: any) => exported.name === "defineCritical")) {
      found.push(JSON.stringify(specifier.text));
    }
  }
  const preferred = JSON.stringify(storageModule);
  if (found.includes(preferred)) return preferred;
  // A package before a file of the project, which may be loading this one
  return found.find(specifier => !specifier.startsWith('".')) ?? found[0] ?? preferred;
}

/**
 * Create the critical attributes generator.
 * @param options - generator options
 * @returns a generator
 */
export function criticalGenerator(options: CriticalOptions = {}): Generator {
  const storageModule = options.storageModule ?? "@webda/models";

  return {
    name: "critical",
    /**
     * Perform analyze
     * @param ctx - the ctx
     * @returns the result
     */
    analyze(ctx: AnalysisContext): FileEdits[] {
      const out: FileEdits[] = [];

      for (const sf of ctx.sourceFiles) {
        const edits: Edit[] = [];
        const diagnostics: GeneratedDiagnostic[] = [];
        let importAnchor: number | undefined;

        for (const cls of classesOf(sf)) {
          const text = ctx.textOf(sf, cls);
          const members = criticalMembers(ctx, sf, cls);
          const ownJson =
            (cls.members ?? []).some((member: any) => memberName(member) === "toJSON") ||
            /@WebdaBehavior\b/.test(ctx.triviaOf(sf, cls));
          if (!members.length && !(ownJson && cls.heritageClauses?.length && inheritsCritical(ctx, cls))) continue;
          const anchor = cls.name.getStart();

          for (const member of members) {
            const modifiers: any[] = [...(member.modifiers ?? [])];
            const kinds = new Set(modifiers.map(modifier => modifier.kind));
            if (kinds.has(SyntaxKind.DeclareKeyword) || kinds.has(SyntaxKind.AbstractKeyword)) continue;
            const nameStart = member.name.getStart();
            if (member.initializer) {
              diagnostics.push({
                start: nameStart,
                length: member.name.end - nameStart,
                code: CRITICAL_INITIALIZER,
                messageText: `The critical attribute '${memberName(member)}' cannot have an initializer: assign it in the constructor`
              });
              continue;
            }
            // `declare` goes after the accessibility and before `readonly`; it never has an `override`
            const override = modifiers.find(modifier => modifier.kind === SyntaxKind.OverrideKeyword);
            if (override) {
              const end = override.end + (/^\s+/.exec(sf.text.slice(override.end))?.[0].length ?? 0);
              edits.push({ start: override.getStart(), end, text: "", source: "critical", anchor: nameStart });
            }
            const readonly = modifiers.find(modifier => modifier.kind === SyntaxKind.ReadonlyKeyword);
            const at = readonly ? readonly.getStart() : nameStart;
            edits.push({ start: at, end: at, text: "declare ", source: "critical", anchor: nameStart });
            // A definite assignment assertion is refused on a declaration
            const afterName = sf.text.slice(member.name.end, member.type?.getStart?.() ?? member.end);
            const assertion = /^\s*!/.exec(afterName);
            if (assertion) {
              const start = member.name.end + assertion[0].length - 1;
              edits.push({ start, end: start + 1, text: "", source: "critical", anchor: nameStart });
            }
          }

          if (text.includes(`${DEFINE}(this,`)) continue;
          importAnchor ??= anchor;
          const indent = text.match(/\n([ \t]+)\S/)?.[1] ?? "  ";
          const names = members.map(member => JSON.stringify(memberName(member))).join(", ");
          const closePos = cls.end - 1;
          edits.push({
            start: closePos,
            end: closePos,
            text: `${indent}static {\n${indent}  ${DEFINE}(this, [${names}]);\n${indent}}\n`,
            source: "critical",
            anchor
          });
        }

        if (importAnchor !== undefined && !new RegExp(`\\b${DEFINE.replace(/\$/g, "\\$")}\\b`).test(sf.text)) {
          edits.push({
            start: 0,
            end: 0,
            text: `import { defineCritical as ${DEFINE} } from ${providerOf(ctx, sf, storageModule)};\n`,
            source: "critical",
            anchor: importAnchor
          });
        }
        if (edits.length || diagnostics.length) {
          out.push({ fileName: sf.fileName, edits, diagnostics });
        }
      }

      return out;
    }
  };
}

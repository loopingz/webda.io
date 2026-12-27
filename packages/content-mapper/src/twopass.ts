/**
 * Two-pass build.
 *
 * Injecting generated code through the virtual filesystem is chicken-and-egg:
 * `fs.readFile` has to return rewritten text, but deciding what to rewrite
 * needs a `Program` + `Checker` — which is the very thing being constructed.
 * The scanner-based shortcut avoided this by being purely syntactic, but that
 * cannot resolve `ManyToOne` -> `ModelLink` or `OneToMany` -> `ModelRelated`,
 * which is the dominant case in this codebase.
 *
 * So:
 *
 *   pass 1  Program over the ORIGINAL sources  ->  run generators  ->  plan
 *   pass 2  Program with fs.readFile injecting the plan  ->  check / emit
 *
 * Nothing is written to disk, and real file paths are preserved, so `nodenext`
 * module-format resolution behaves normally.
 */
import { dirname, resolve } from "node:path";
import { openSession } from "./context.ts";
import { accessorsGenerator, type AccessorOptions } from "./generators/accessors.ts";
import { defaultGenerators } from "./defaults.ts";
import { authoredDiagnostics, type RewrittenFile } from "./positions.ts";
import { authoredSourceMaps } from "./source-maps.ts";
import { applyEdits, mergePlan, type Edit, type GeneratedDiagnostic, type Generator } from "./plan.ts";

/** A generator diagnostic with the file it was reported against. */
export type FileDiagnostic = GeneratedDiagnostic & { fileName: string };

/**
 * Two pass options interface
 */
export interface TwoPassOptions extends AccessorOptions {
  /** Absolute tsconfig path. */
  configFile: string;
  /** Source root. */
  rootDir: string;
  /** Override the generator set. */
  generators?: Generator[];
  /** Emit rather than only type-check. */
  emit?: boolean;
  /** Module specifier providing the WebdaQL `escape` helper. */
  qlModule?: string;
}

/**
 * Two pass result interface
 */
export interface TwoPassResult {
  /** Rewritten text per file, for inspection. */
  injected: Map<string, string>;
  /**
   * The syntax errors of the authored sources when there are, otherwise the diagnostics of pass 2, i.e. on the
   * generated code, at their position in the authored sources.
   */
  diagnostics: any[];
  /** What the generators reported against the authored sources in pass 1 (the editor shows these too). */
  generated: FileDiagnostic[];
  /** Emitted output captured from the virtual filesystem. */
  emitted: Map<string, string>;
  /** Overlapping edits between generators, if any. */
  conflicts: { fileName: string; a: Edit; b: Edit }[];
  /**
   * Timing
   */
  timing: { pass1Ms: number; pass2Ms: number; totalMs: number };
  /** Which generator produced how many edits. */
  editCounts: Record<string, number>;
}

/**
 * Run both passes, or only the start of the first one when a source does not parse: as `tsc` does, its syntax errors are
 * then the only ones reported, and nothing is emitted.
 * @param options - run options
 * @returns the result of pass 2, plus the plan that produced it
 */
export function runTwoPass(options: TwoPassOptions): TwoPassResult {
  const generators = options.generators ?? defaultGenerators(options);

  // ---- Pass 1: typed analysis over the original sources ----
  const t0 = process.hrtime.bigint();
  const session = openSession(options.configFile, options.rootDir);
  const originals = new Map<string, string>();
  const all = [];
  const editCounts: Record<string, number> = {};
  try {
    const syntax = [...session.ctx.program.getSyntacticDiagnostics()];
    if (syntax.length) {
      const totalMs = Number(process.hrtime.bigint() - t0) / 1e6;
      return {
        injected: new Map(),
        diagnostics: syntax,
        generated: [],
        emitted: new Map(),
        conflicts: [],
        editCounts,
        timing: { pass1Ms: totalMs, pass2Ms: 0, totalMs }
      };
    }
    for (const sf of session.ctx.sourceFiles) originals.set(sf.fileName, sf.text);
    for (const g of generators) {
      const produced = g.analyze(session.ctx);
      editCounts[g.name] = produced.reduce((s, f) => s + f.edits.length, 0);
      all.push(...produced);
    }
  } finally {
    session.dispose();
  }
  const { plan, conflicts } = mergePlan(all);
  const generated = all.flatMap(f => (f.diagnostics ?? []).map(d => ({ fileName: f.fileName, ...d })));
  const pass1Ms = Number(process.hrtime.bigint() - t0) / 1e6;

  // Materialise the injected text once, so pass 2's readFile is a lookup.
  const injected = new Map<string, string>();
  const rewritten = new Map<string, RewrittenFile>();
  for (const [fileName, edits] of plan) {
    const original = originals.get(fileName);
    if (original === undefined) continue;
    injected.set(fileName, applyEdits(original, edits));
    rewritten.set(fileName, { original, edits });
  }

  // ---- Pass 2: compile against the injected text ----
  const t1 = process.hrtime.bigint();
  const emitted = new Map<string, string>();
  const session2 = openSession(options.configFile, options.rootDir, {
    readFile: (f: string) => injected.get(f),
    writeFile: (p: string, c: string) => void emitted.set(p, c)
  });
  let diagnostics: any[] = [];
  try {
    diagnostics = [...session2.ctx.program.getSemanticDiagnostics()];
    if (options.emit && !diagnostics.length) {
      const { program } = session2.ctx;
      diagnostics.push(...program.emit().diagnostics);
      const moveMap = authoredSourceMaps(
        rewritten,
        resolve(dirname(options.configFile), program.getCompilerOptions().rootDir ?? "")
      );
      for (const [path, text] of emitted) emitted.set(path, moveMap(path, text));
    }
  } finally {
    session2.dispose();
  }
  const pass2Ms = Number(process.hrtime.bigint() - t1) / 1e6;

  return {
    injected,
    diagnostics: diagnostics.map(authoredDiagnostics(rewritten)),
    generated,
    emitted,
    conflicts,
    editCounts,
    timing: { pass1Ms, pass2Ms, totalMs: pass1Ms + pass2Ms }
  };
}

export { accessorsGenerator };
export * from "./plan.ts";

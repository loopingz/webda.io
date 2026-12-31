/**
 * A warm analysis session for the content mapper.
 *
 * This is the part `transform` cannot do on its own. The protocol hands the
 * mapper one file's text and nothing else — no `Program`, no `Checker` — but
 * Webda's dominant coercions (`ManyToOne<T>` -> `ModelLink`, `OneToMany<T>` ->
 * `ModelRelated`, `@WebdaAutoSetter` set-methods) all need type resolution. So
 * the mapper runs *its own* TypeScript program over the original sources and
 * keeps it warm across requests: pass 1 of the two-pass design, resident.
 *
 * Two details make it work:
 *
 * - **The live buffer is served through `fs.readFile`.** The editor's unsaved
 *   text is put in an overlay, so the resident program analyses exactly what the
 *   user sees rather than what is on disk.
 * - **`.model.ts` degrades to plain TypeScript.** The mapper opens the project's
 *   own tsconfig without `runExternalCode`, so content mappers are inert there
 *   and no recursion is possible; the files are simply read as authored.
 */
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { API, type Checker, type Program, type Project } from "typescript/sync";
import { createFileSystemLayer } from "typescript/fs";
import type { SourceFile } from "typescript/ast";
import { baseNames, textOf, triviaOf } from "./context.ts";
import { defaultGenerators } from "./defaults.ts";
import { hideContentMappers } from "./mapper-config.ts";
import { mergePlan, type Edit, type GeneratedDiagnostic, type Generator } from "./plan.ts";
import { buildMappedText, type MappedText } from "./spans.ts";

/** How to open the resident program. */
export interface WarmSessionOptions {
  /** Absolute tsconfig path, as supplied by `openProject`. */
  configFile: string;
  /** Working directory for the resident API. */
  cwd: string;
  /** Module specifier providing `WEBDA_STORAGE`. */
  storageModule?: string;
  /** Treat every class as eligible, not just models. */
  accessorsForAll?: boolean;
  /** Module specifier providing the WebdaQL `escape` helper. */
  qlModule?: string;
  /** Override the generator set (tests). */
  generators?: Generator[];
  /**
   * How long the files of the project are taken for unchanged on the disk, in milliseconds: 200 by default. A build
   * transforms many files in a row, and each one would otherwise ask the disk about all the others.
   */
  diskCheckInterval?: number;
}

/** Per-request cost breakdown, in milliseconds. */
export interface TransformTiming {
  /** Refreshing the resident snapshot after a buffer change. */
  snapshotMs: number;
  /** Running the generators, i.e. the checker queries. */
  analyzeMs: number;
  /** Splicing edits and building the span map. */
  spliceMs: number;
  /**
   * Total ms
   */
  totalMs: number;
  /** False when the buffer was unchanged and the snapshot was reused. */
  changed: boolean;
}

/** A transform result plus what it cost. */
export interface TransformOutcome extends MappedText {
  /**
   * Timing
   */
  timing: TransformTiming;
  /**
   * Edit count
   */
  editCount: number;
  /** The edits, on the text that was given. */
  edits: Edit[];
  /** Generator diagnostics, for `TransformResult.diagnostics`. */
  diagnostics: GeneratedDiagnostic[];
}

const ms = (from: bigint) => Number(process.hrtime.bigint() - from) / 1e6;

/**
 * A resident `Program` + `Checker` that answers `transform` requests.
 */
export class WarmSession {
  /**
   * API
   */
  private readonly api: API;
  /**
   * Generators
   */
  private readonly generators: Generator[];
  /** Live buffer text per file, served to the resident program. */
  private readonly overlay = new Map<string, string>();
  /**
   * Snapshot
   */
  private snapshot: any;
  /** Project configs with their `contentMappers` hidden, kept ahead of the host filesystem. */
  private readonly configLayer: [string, string][];
  /** Cost of the initial program construction. */
  readonly startupMs: number;
  /** Size and modification time of the files of the project, as the resident program read them. */
  private readonly stamps = new Map<string, string>();
  /** When the disk was last asked about them. */
  private stampedAt = 0;
  /** See {@link WarmSessionOptions.diskCheckInterval}. */
  private readonly diskCheckInterval: number;

  /**
   * Open the resident program for a project.
   * @param options - how to open it
   */
  constructor(options: WarmSessionOptions) {
    this.generators = options.generators ?? defaultGenerators(options);
    this.diskCheckInterval = options.diskCheckInterval ?? 200;

    const t0 = process.hrtime.bigint();
    this.api = new API({ cwd: options.cwd });
    this.configLayer = hideContentMappers(options.configFile);
    this.snapshot = this.api.createSnapshot({
      openProjects: [options.configFile],
      ...(this.configLayer.length ? { fileSystem: createFileSystemLayer(this.configLayer) } : {})
    });
    /* v8 ignore start */
    if (!this.snapshot.getProjects()[0]) {
      this.api.close();
      throw new Error(`No project loaded for ${options.configFile}`);
    }
    /* v8 ignore stop */
    this.changedOnDisk();
    this.startupMs = ms(t0);
  }

  /**
   * The files of the project that are not as the resident program read them.
   *
   * The protocol only gives the text of the file to transform. What it generates depends on the others: when `Stamp`
   * goes from `Date` to `string` in another file, the attributes of that type lose their accessor. The files of the
   * installed packages are not looked at: they change with an install, which restarts the session.
   * @returns the files that changed and the ones that are gone, since the last call
   */
  private changedOnDisk(): { changed: string[]; deleted: string[] } {
    const moved = { changed: [] as string[], deleted: [] as string[] };
    const now = Date.now();
    if (this.stampedAt && now - this.stampedAt < this.diskCheckInterval) return moved;
    const first = this.stampedAt === 0;
    this.stampedAt = now;
    for (const file of this.fileNames) {
      if (file.includes("/node_modules/")) continue;
      const stat = statSync(file, { throwIfNoEntry: false });
      const stamp = stat ? `${stat.mtimeMs}:${stat.size}` : "";
      if (this.stamps.get(file) === stamp) continue;
      this.stamps.set(file, stamp);
      // The text of the editor is the one that is read
      if (first || this.overlay.has(file)) continue;
      (stat ? moved.changed : moved.deleted).push(file);
    }
    return moved;
  }

  /**
   * Files in the resident program, for benchmarking.
   * @returns the source file count
   */
  get fileCount(): number {
    return this.fileNames.length;
  }

  /**
   * Names of the files in the resident program.
   * @returns them, with "/" even on Windows
   */
  get fileNames(): readonly string[] {
    return this.project().program.getSourceFileNames();
  }

  /**
   * Identify what the generated code of a file can depend on, as it is on the disk: the options and every file of the
   * program, those of the packages included.
   * @returns a digest of them all
   */
  digest(): string {
    const { program } = this.project();
    const hash = createHash("sha256").update(JSON.stringify(program.getCompilerOptions()));
    for (const file of program.getSourceFileNames()) {
      const content = readFileSync(file);
      hash.update(`\0${file}\0${content.length}\0`).update(content);
    }
    return hash.digest("hex");
  }

  /**
   * The single project held by the current snapshot.
   * @returns the project
   */
  private project(): Project {
    return this.snapshot.getProjects()[0];
  }

  /**
   * Build an analysis context restricted to a single file.
   *
   * Restricting `sourceFiles` is what makes re-analysis incremental: the
   * generators only walk the file that changed, while the checker still resolves
   * types across the whole program.
   * @param fileName - the file to analyse
   * @returns a context the generators accept
   */
  private contextFor(fileName: string) {
    const project = this.project();
    const program: Program = project.program;
    const checker: Checker = project.checker;
    const sf = program.getSourceFile(fileName);
    const sourceFiles: SourceFile[] = sf ? [sf] : [];
    return { project, program, checker, sourceFiles, textOf, triviaOf, baseNames };
  }

  /**
   * Transform one file, refreshing the resident program only if its text moved, or a file of the project on the disk.
   * @param fileName - absolute path of the file being transformed
   * @param content - the editor's current buffer text
   * @returns generated text, span map and timings
   */
  transform(fileName: string, content: string): TransformOutcome {
    const t0 = process.hrtime.bigint();
    // Edits are keyed by TypeScript file names, which always use "/", even on Windows
    fileName = fileName.replace(/\\/g, "/");

    const moved = this.changedOnDisk();
    const changed = this.overlay.get(fileName) !== content || moved.changed.length + moved.deleted.length > 0;
    if (changed) {
      this.overlay.set(fileName, content);
      const previous = this.snapshot;
      // Two things are load-bearing here, and both were found the hard way:
      //
      // - a filesystem *layer* is consulted ahead of the host filesystem, which
      //   is how unsaved buffer text reaches the resident program. The
      //   spawn-time `APIOptions.fs` callback is not enough, because source
      //   files are cached and a later edit to the same path is never re-read.
      // - `ensurePrograms` is required. Programs update lazily, so without it
      //   the new snapshot still hands back the previous program and every
      //   transform silently analyses stale text.
      this.snapshot = this.snapshot.update({
        fileSystem: createFileSystemLayer([...this.configLayer, ...this.overlay]),
        fileNotifications: moved,
        ensurePrograms: true
      });
      previous.dispose();
    }
    const snapshotMs = ms(t0);

    const t1 = process.hrtime.bigint();
    const ctx = this.contextFor(fileName);
    const produced = ctx.sourceFiles.length ? this.generators.flatMap(g => g.analyze(ctx as any)) : [];
    const { plan } = mergePlan(produced);
    const edits: Edit[] = plan.get(fileName) ?? [];
    // The protocol has no severity: a warning reaches the editor as the others do (the build tells them apart)
    const diagnostics = produced
      .filter(f => f.fileName === fileName)
      .flatMap(f => f.diagnostics ?? [])
      .map(({ severity: _severity, ...diagnostic }) => diagnostic);
    const analyzeMs = ms(t1);

    const t2 = process.hrtime.bigint();
    const mapped = buildMappedText(content, edits);
    const spliceMs = ms(t2);

    return {
      ...mapped,
      diagnostics,
      editCount: edits.length,
      edits,
      timing: { snapshotMs, analyzeMs, spliceMs, totalMs: ms(t0), changed }
    };
  }

  /** Shut down the resident server process. */
  dispose(): void {
    try {
      this.snapshot?.dispose();
    } finally {
      this.api.close();
    }
  }
}

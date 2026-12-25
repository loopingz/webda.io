import { Project, ProjectOptions, SourceFile } from "ts-morph";
import { updateImports } from "./imports.js";
import { removeFilterRegistrations } from "./capabilities.js";
import { renameModelFiles, renameServiceFiles } from "./modelFiles.js";
import { annotatePrefixedAttributes } from "./visibility.js";
import { replaceGetUuid } from "./getUuid.js";
import { useCoreHooks } from "./coreHooks.js";
import { replaceModelStore } from "./modelStore.js";
import { isExposeIncomplete, migrateExpose, summarizeExpose } from "./expose.js";
import { migrateServiceParameters } from "./serviceParameters.js";
import { migrateCron } from "./cron.js";
import { replaceThrownStatus } from "./throwStatus.js";
import { useLog, useWorkerOutput } from "@webda/workout";
import { diffLines } from "diff";

// Replace all imports
// Specify after a : the exported name to replace
const replacePackages = {
  // Move to @webda/fs
  "@webda/core:FileStore,FileBinary,FileQueue,FileQueueParameters": "@webda/fs",
  // Move to @webda/utils
  "@webda/core:DeepPartial,NotEnumerable,FilterAttributes,Throttler,NDJSONStream,NDJSonReader,BufferWritableStream,GunzipConditional,StorageFinder,YAMLUtils,TransformCase,TransformCaseType,getCommonJS,JSONUtils,FileUtils,WaitFor,WaitLinearDelay,WaitDelayer,sleep,WaitExponentialDelay,WaitDelayerFactory,WaitDelayerDefinition,WaitDelayerFactories,CancelablePromise,CancelableLoopPromise":
    "@webda/utils",
  // Move to @webda/models
  "@webda/core:ModelRef,ModelRefWithCreate,UuidModel,ModelRelated,ModelLinker,ModelLink,ModelLinksSimpleArray,ModelLinksArray,ModelParent":
    "@webda/models",
  // Move to @webda/test
  "@testdeck/mocha": "@webda/test",
  // Rename WebdaQL to WebdaQL in its own module
  "@webda/core:WebdaQL": "@webda/ql:*WebdaQL",
  // Rename CoreModelDefinition to ModelClass
  "@webda/core:CoreModelDefinition": "@webda/core:ModelClass",
  "@webda/core/lib/test:WebdaTest": "@webda/core/lib/test/test:WebdaApplicationTest",
  "@webda/core/lib/test:WebdaSimpleTest": "@webda/core/lib/test/test:WebdaSimpleTest"
};

// TODO Replace this.metrics to this[WEBDA_METRICS] in Services
// TODO Ensure tsconfig.json does not have experimentalDecorators true
// TODO Auto add .js for local imports

// Only source migrations belong here. Accessors, loadParameters and
// deserializers used to be written into the source as well; `webdac build`
// generates what is still needed through `@webda/content-mapper`.
/**
 * Webda morpher options type definition
 */
type WebdaMorpherOptions = {
  project?: ProjectOptions;
  pretend?: boolean;
  /**
   * List of modules to check
   */
  modules?: string[];
  /**
   * Restrict the models without decorator where the `expose` module cannot tell whether they were migrated
   */
  restrictAll?: boolean;
  /**
   * Take the models that nothing says Webda 3 exposed as exposed on purpose, in the `expose` module
   */
  acceptExposed?: boolean;
};

/** Applies a set of source migration modules (import moves, capability registrations, file renames) to project source files */
export class WebdaMorpher {
  /**
   * Project
   */
  project: Project;
  /**
   * Modules
   */
  modules: { [key: string]: (sourceFile: SourceFile) => void } = {
    updateImports: sourceFile => updateImports(sourceFile, replacePackages),
    capabilities: removeFilterRegistrations,
    visibility: annotatePrefixedAttributes,
    modelFiles: renameModelFiles,
    serviceFiles: renameServiceFiles,
    getUuid: replaceGetUuid,
    coreHooks: useCoreHooks,
    modelStore: replaceModelStore,
    expose: sourceFile =>
      migrateExpose(sourceFile, { restrictAll: this.options.restrictAll, acceptExposed: this.options.acceptExposed }),
    serviceParameters: migrateServiceParameters,
    cron: migrateCron,
    throwStatus: replaceThrownStatus
  };

  /**
   * A file could not be written: the project is partly migrated on disk
   */
  protected saveFailed = false;

  /** Create a new WebdaMorpher.
   * @param options - morpher configuration options
   */
  constructor(protected options: WebdaMorpherOptions = {}) {
    this.project = new Project(options.project);
    this.options.modules ??= Object.keys(this.modules);
  }

  /**
   * Whether a file could not be saved, or a module reported something it could not migrate and that a person has to
   * settle
   * @returns true when the migration is not complete
   */
  get incomplete(): boolean {
    return this.saveFailed || isExposeIncomplete(this.project);
  }

  /**
   * Update the source files
   * @returns promise resolving when all files are saved
   */
  async check() {
    const sourceFiles = this.project.getSourceFiles();
    const modules = Object.keys(this.modules).filter(key => this.options.modules?.includes(key));
    useWorkerOutput().startProgress("check", sourceFiles.length * modules.length, "Updating source files");
    const origins = new Map(
      sourceFiles.map(sourceFile => [sourceFile, { path: sourceFile.getFilePath(), text: sourceFile.getFullText() }])
    );
    // One module after the other on the whole project: a module relying on the types
    // must not see the project while another one has moved only some of the files
    for (const key of modules) {
      for (const sourceFile of sourceFiles) {
        this.modules[key](sourceFile);
        useWorkerOutput().incrementProgress();
      }
    }

    // A module can rename a file, update its importers or load more files:
    // what to write is only known once every file is processed
    const p: Promise<void>[] = [];
    for (const sourceFile of this.project.getSourceFiles().filter(f => !f.isSaved())) {
      const path = sourceFile.getFilePath();
      const origin = origins.get(sourceFile) ?? { path, text: this.project.getFileSystem().readFileSync(path) };
      const update = sourceFile.getFullText();
      if (origin.path === path && origin.text === update) {
        continue;
      }
      if (this.options.pretend) {
        useLog(
          "INFO",
          origin.path === path ? path : `${origin.path} -> ${path}`,
          "\n",
          diffLines(origin.text, update, {
            ignoreWhitespace: true,
            ignoreNewlineAtEof: true,
            newlineIsToken: false
          })
        );
      } else {
        p.push(
          sourceFile
            .save()
            // The previous file goes once the renamed one is written
            .then(() => (origin.path === path ? undefined : this.project.getFileSystem().delete(origin.path)))
            .catch(e => {
              this.saveFailed = true;
              useLog("ERROR", "Error saving", path, e);
            })
        );
      }
    }
    const result = await Promise.all(p);
    const summary = summarizeExpose(this.project);
    if (summary) useLog("WARN", summary);
    return result;
  }

  /**
   * Parse on file and return the updated content
   * @param input - file path or SourceFile to process
   * @returns the updated file content
   */
  update(input: string | SourceFile): string {
    const sourceFile = typeof input === "string" ? this.project.addSourceFileAtPath(input) : input;

    for (const key in this.modules) {
      if (this.options.modules?.includes(key)) {
        this.modules[key](sourceFile);
      }
    }

    return sourceFile.getFullText();
  }
}

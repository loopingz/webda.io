import { Project, ProjectOptions, SourceFile } from "ts-morph";
import { updateImports } from "./imports.js";
import { removeFilterRegistrations } from "./capabilities.js";
import { annotatePrefixedAttributes } from "./visibility.js";
import { migrateServiceParameters } from "./serviceParameters.js";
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
  // Move to @webda/test
  "@testdeck/mocha": "@webda/test",
  // Rename WebdaQL to WebdaQL in its own module
  "@webda/core:WebdaQL": "@webda/ql:*WebdaQL",
  // Rename CoreModelDefinition to ModelClass
  "@webda/core:CoreModelDefinition": "@webda/core:ModelClass",
  "@webda/core/lib/test:WebdaTest": "@webda/core/lib/test/test:WebdaApplicationTest",
  "@webda/core/lib/test:WebdaSimpleTest": "@webda/core/lib/test/test:WebdaSimpleTest"
};

// TODO Replace getUuid() by getUUID() for Model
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
};

/** Applies a set of source migration modules (import moves, capability registrations) to project source files */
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
    serviceParameters: migrateServiceParameters
  };

  /** Create a new WebdaMorpher.
   * @param options - morpher configuration options
   */
  constructor(protected options: WebdaMorpherOptions = {}) {
    this.project = new Project(options.project);
    this.options.modules ??= Object.keys(this.modules);
  }

  /**
   * Update the source files
   * @returns promise resolving when all files are saved
   */
  async check() {
    const sourceFiles = this.project.getSourceFiles();
    const modules = Object.keys(this.modules).filter(key => this.options.modules?.includes(key));
    useWorkerOutput().startProgress("check", sourceFiles.length * modules.length, "Updating source files");
    const origins = new Map(sourceFiles.map(sourceFile => [sourceFile, sourceFile.getFullText()]));
    // One module after the other on the whole project: a module relying on the types
    // must not see the project while another one has moved only some of the files
    for (const key of modules) {
      for (const sourceFile of sourceFiles) {
        this.modules[key](sourceFile);
        useWorkerOutput().incrementProgress();
      }
    }

    const p: Promise<void>[] = [];
    for (const [sourceFile, origin] of origins) {
      const update = sourceFile.getFullText();
      if (origin === update) {
        continue;
      }
      if (this.options.pretend) {
        useLog(
          "INFO",
          sourceFile.getFilePath(),
          "\n",
          diffLines(origin, update, {
            ignoreWhitespace: true,
            ignoreNewlineAtEof: true,
            newlineIsToken: false
          })
        );
      } else {
        p.push(sourceFile.save().catch(e => useLog("ERROR", "Error saving", sourceFile.getFilePath(), e)));
      }
    }
    return await Promise.all(p);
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

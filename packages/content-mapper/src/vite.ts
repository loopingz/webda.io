import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";
import { fileFinder } from "./paths.ts";
import { WarmSession } from "./session.ts";
import { rewrittenSourceMap } from "./source-maps.ts";

/** Options for {@link webdaContentMapper} */
export interface WebdaContentMapperOptions {
  /** tsconfig used to build the resident program, relative to the vite root (default "tsconfig.json") */
  tsconfig?: string;
  /** Files to transform (default: `.ts` files outside node_modules, not `.d.ts`) */
  include?: RegExp;
}

/** What the plugin uses of the context Vitest gives to `configureVitest`, declared here as only the tests need Vitest. */
interface VitestContext {
  /** Add to the key under which Vitest keeps a transformed file. */
  defineCacheKeyGenerator?: (generator: (file: { id: string }) => string) => void;
}

/**
 * Identify the code of this package: its version, and its files as a workspace changes them without a new version.
 * @returns a digest
 */
function fingerprint(): string {
  const folder = dirname(fileURLToPath(import.meta.url));
  const hash = createHash("sha256").update(readFileSync(join(folder, "..", "package.json")));
  const files = readdirSync(folder, { recursive: true, encoding: "utf8" });
  for (const file of files.filter(name => /(?<!\.d|\.spec)\.[jt]s$/.test(name)).sort()) {
    hash.update(file).update(readFileSync(join(folder, file)));
  }
  return hash.digest("hex");
}

/**
 * Vite/Vitest plugin applying Webda's content-mapper generators (behaviors,
 * accessors, load parameters, WebdaQL validators) to TypeScript sources, so
 * specs exercise the same code `webdac build` emits.
 *
 * Files excluded from the tsconfig (typically `*.spec.ts`) are not part of the
 * resident program and pass through unchanged.
 * @param options - plugin options
 * @returns the vite plugin
 */
export function webdaContentMapper(
  options: WebdaContentMapperOptions = {}
): Plugin & { configureVitest(context: VitestContext): void } {
  const include = options.include ?? /^(?!.*node_modules).*(?<!\.d)\.(ts|wts)$/;
  let program: { session: WarmSession; find: ReturnType<typeof fileFinder>; digest?: string } | undefined;
  let root = process.cwd();
  /**
   * The resident program, opened when it is first needed
   * @returns it
   */
  const open = () => {
    if (!program) {
      const session = new WarmSession({ configFile: resolve(root, options.tsconfig ?? "tsconfig.json"), cwd: root });
      program = { session, find: fileFinder(session.fileNames) };
    }
    return program;
  };
  /** Forget the program and what it read. */
  const close = () => {
    program?.session.dispose();
    program = undefined;
  };
  return {
    name: "webda-content-mapper",
    enforce: "pre",
    /**
     * Perform config resolved
     * @param config - the config
     */
    configResolved(config) {
      root = config.root;
    },
    /**
     * Vitest keeps the transformed files on disk, by their content and the name of the plugins. The code generated in a
     * file also depends on this package and on the types of the other files.
     * @param context - what Vitest gives to a plugin
     */
    configureVitest(context) {
      const key = fingerprint();
      context.defineCacheKeyGenerator?.(({ id }) => {
        const file = id.split("?")[0];
        if (!include.test(file)) return key;
        const opened = open();
        if (!opened.find(file)) return key;
        opened.digest ??= opened.session.digest();
        return key + opened.digest;
      });
    },
    /**
     * A file changed while watching: the types of the others can have changed with it
     */
    watchChange() {
      close();
    },
    /**
     * Transform operation
     * @param code - the code
     * @param id - the ID
     * @returns the result
     */
    transform(code, id) {
      const file = id.split("?")[0];
      if (!include.test(file)) {
        return undefined;
      }
      const { session, find } = open();
      const outcome = session.transform(find(file) ?? file, code);
      if (!outcome.editCount) {
        return undefined;
      }
      // Vite puts the map of its own compilation after this one: a stack trace and a breakpoint are at the authored lines
      return { code: outcome.text, map: rewrittenSourceMap(file, { original: code, edits: outcome.edits }) };
    },
    /**
     * Build end
     */
    buildEnd() {
      close();
    }
  };
}

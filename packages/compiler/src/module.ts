/**
 * Write `webda.module.json` from what `@webda/content-mapper` generated.
 *
 * Module generation used to live here: 1,300 lines walking a TypeScript 6
 * program, plus seven metadata plugins. It now runs on TypeScript 7.1 in the
 * content mapper's worker, which produces every section byte for byte as
 * this code did (`packages/content-mapper/tools/module-diff.mjs`). What is
 * left is the part that needs no checker: the source digest, the file-naming
 * guard, writing the file, and the application's `.webda/module.d.ts`.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";
import { FileUtils, parseImportDescriptor } from "@webda/utils";
import { useLog } from "@webda/workout";
import type { Compiler } from "./compiler.js";
import type { WebdaModule } from "./definition.js";
import { mergeDependencyModules } from "./linter.js";
import type { GeneratedModule, NamingViolation } from "./schema-backend.js";
import { generateSessionTypes } from "./session-types.js";
import { requireInside } from "./inside.js";

export type { NamingViolation };

/**
 * Report Webda classes declared in files the content mapper cannot claim.
 *
 * Under TypeScript 7 the accessor and behaviour generation runs as a content
 * mapper, and a mapper can only claim files by extension — never plain `.ts`
 * (TS100021). A model in `user.ts` instead of `user.model.ts` is therefore
 * never transformed, compiles cleanly, and breaks only at runtime. Strict by
 * default; `WEBDA_STRICT_FILE_NAMING=0` downgrades it to a warning while an
 * application migrates. See `docs/contribute/TypeScript 7 Content Mappers.md` §8.
 * @param compiler - the compiler whose project is being built
 * @param violations - classes in unclaimable files
 * @throws when strict and any violation exists
 */
export function reportNamingViolations(compiler: Compiler, violations: NamingViolation[]): void {
  if (!violations.length) return;
  const strict = process.env.WEBDA_STRICT_FILE_NAMING !== "0";
  const lines = violations.map(
    v =>
      ` - ${relative(compiler.project.getAppPath(), v.fileName)} declares ${v.section.replace(/s$/, "")} '${
        v.className
      }' but is not a mapped file; rename it to '${v.expectedSuffix}'`
  );
  const message =
    `${violations.length} Webda class(es) are in files the content mapper cannot claim:\n` +
    `${lines.join("\n")}\n` +
    `A content mapper cannot register the built-in '.ts' extension, so these files are never transformed.`;
  if (strict) throw new Error(message);
  useLog("WARN", message);
}

/** JSON Schema keyword the `@sanitize` tag compiles to. */
const SANITIZE_KEYWORD = "x-webda-sanitize";

/**
 * Packages a sanitization mode needs at runtime.
 *
 * They are optional peer dependencies of `@webda/core`: an application that
 * tags an attribute with the mode installs them itself.
 */
export const SANITIZE_MODE_PACKAGES: Record<string, string[]> = {
  markdown: ["micromark", "micromark-util-decode-string"]
};

/** Schema keywords whose value is data, not a schema. */
const SCHEMA_DATA_KEYWORDS = ["default", "examples", "enum", "const"];

/**
 * List the properties of a schema tagged with a sanitization mode.
 * @param schema - a JSON schema, or any part of one
 * @param mode - the mode to look for
 * @param path - name of the property being visited
 * @returns the properties, as dotted paths (`[]` for array items, `#Name` for a definition)
 */
export function findSanitizeMode(schema: unknown, mode: string, path: string = ""): string[] {
  if (!schema || typeof schema !== "object") return [];
  if (Array.isArray(schema)) return schema.flatMap(item => findSanitizeMode(item, mode, path));
  const found = (schema as Record<string, unknown>)[SANITIZE_KEYWORD] === mode ? [path] : [];
  for (const [key, value] of Object.entries(schema)) {
    if (SCHEMA_DATA_KEYWORDS.includes(key) || !value || typeof value !== "object") continue;
    if (key === "properties" || key === "definitions") {
      // A map of names to schemas
      for (const [name, child] of Object.entries(value)) {
        const prefix = key === "definitions" ? `#${name}` : name;
        found.push(...findSanitizeMode(child, mode, path ? `${path}.${prefix}` : prefix));
      }
    } else {
      found.push(...findSanitizeMode(value, mode, key === "items" ? `${path}[]` : path));
    }
  }
  return found;
}

/**
 * Whether an application can import a package.
 *
 * Looks for `node_modules/<name>` in the application and its parent folders,
 * the way a bare `import` is resolved. `require.resolve` is not used: it also
 * searches `NODE_PATH`, which pnpm points at its store of every transitive
 * package while a script runs, and an `import` at runtime never looks there.
 * @param appPath - root of the application being compiled
 * @param name - the package name
 * @returns true when the package is installed for the application
 */
export function isPackageInstalled(appPath: string, name: string): boolean {
  for (let dir = appPath; ; dir = dirname(dir)) {
    if (existsSync(join(dir, "node_modules", name, "package.json"))) return true;
    if (dirname(dir) === dir) return false;
  }
}

/**
 * Check that the packages of the sanitization modes a module uses are installed.
 *
 * `@sanitize markdown` is sanitized at runtime with micromark, an optional
 * peer dependency of `@webda/core`. Without it every request carrying such a
 * text fails, so the build fails first. The packages are looked up from the
 * application being compiled, not from this package, which may see them when
 * the application does not.
 * @param appPath - root of the application being compiled
 * @param mod - the generated module
 * @returns one error per mode whose packages are missing, naming the properties that use it
 */
export function checkSanitizeModePackages(appPath: string, mod: Record<string, any>): string[] {
  const errors: string[] = [];
  for (const [mode, packages] of Object.entries(SANITIZE_MODE_PACKAGES)) {
    const missing = packages.filter(name => !isPackageInstalled(appPath, name));
    if (missing.length === 0) continue;
    const uses = [
      // What a client can send: the Input schema of a model, and the operation inputs among the top-level schemas
      ...Object.entries(mod.models ?? {}).flatMap(([name, model]: [string, any]) =>
        findSanitizeMode(model?.Schemas?.Input, mode).map(path => `model ${name}, attribute ${path}`)
      ),
      ...Object.entries(mod.schemas ?? {})
        .filter(([name]) => !name.endsWith(".output"))
        .flatMap(([name, schema]) => findSanitizeMode(schema, mode).map(path => `schema ${name}, property ${path}`))
    ];
    if (uses.length === 0) continue;
    errors.push(
      `@sanitize ${mode} requires ${missing.join(" and ")}, which ${missing.length > 1 ? "are" : "is"} not installed ` +
        `in ${appPath}. Install with: pnpm add ${packages.join(" ")}\n` +
        `Used by:\n${uses.map(use => ` - ${use}`).join("\n")}`
    );
  }
  return errors;
}

/**
 * Check the behavior actions a `@Restrict` names, when a dependency declares the behavior.
 *
 * `@webda/content-mapper` checks every other name; it does not read the modules of the dependencies.
 * @param appPath - root of the application being compiled
 * @param mod - the generated module
 * @returns one error per unknown action
 */
export function checkRestrictedBehaviors(appPath: string, mod: Record<string, any>): string[] {
  const restricted = Object.entries<any>(mod.models ?? {}).flatMap(([name, model]) =>
    (Array.isArray(model.Restrict) ? (model.Restrict as string[]) : []).flatMap(operation =>
      (model.Relations?.behaviors ?? [])
        .filter(
          (relation: any) => operation.startsWith(`${relation.attribute}.`) && !mod.behaviors?.[relation.behavior]
        )
        .map((relation: any) => ({ name, operation, ...relation }))
    )
  );
  if (!restricted.length) return [];
  // Only the modules: the conflicts of the application with them are reported when its own module is merged
  const merged = { behaviors: {} } as WebdaModule;
  try {
    mergeDependencyModules(appPath, merged, ["behaviors"]);
  } catch (err) {
    return [(err as Error).message];
  }
  return restricted
    .filter(
      ({ operation, attribute, behavior }) =>
        !merged.behaviors?.[behavior]?.Actions?.[operation.substring(attribute.length + 1)]
    )
    .map(
      ({ name, operation, attribute, behavior }) =>
        `@Restrict of ${name}: unknown operation "${operation}", the actions of ${attribute} are ` +
        (Object.keys(merged.behaviors?.[behavior]?.Actions ?? {}).join(", ") || `unknown (no module has ${behavior})`)
    );
}

/**
 * Write the generated module and its derived files.
 *
 * Refuses to write when generation reported errors — the cases the
 * TypeScript 6 generator threw on, such as an unresolved relation target —
 * so a partial module never replaces a complete one. A sanitization mode
 * whose packages the application did not install is such an error too.
 * @param compiler - the compiler whose project is being built
 * @param generated - the generator's answer
 * @returns the module written, or undefined when generation failed
 */
export function writeModule(compiler: Compiler, generated: GeneratedModule): WebdaModule | undefined {
  try {
    reportNamingViolations(compiler, generated.namingViolations);
    for (const warning of generated.warnings ?? []) {
      useLog("WARN", warning);
    }
    const errors = [
      ...generated.errors,
      ...checkSanitizeModePackages(compiler.project.getAppPath(), generated.module),
      ...checkRestrictedBehaviors(compiler.project.getAppPath(), generated.module)
    ];
    if (errors.length) {
      throw new Error(errors.join("\n"));
    }
    const { $schema, ...content } = generated.module as unknown as WebdaModule;
    const { namespace, packageDescription } = compiler.project;
    // The application reads it to name its models as the build did
    const mod: WebdaModule = { $schema, ...(packageDescription.webda?.namespace ? {} : { namespace }), ...content };
    FileUtils.save(mod, requireInside(compiler.project.getAppPath(), compiler.project.getAppPath("webda.module.json")));
    if (compiler.project.isApplication()) {
      generateTypescriptLibrary(compiler, mod);
    }
    return mod;
  } catch (err) {
    useLog("ERROR", "Cannot generate module", err instanceof Error ? err.message : String(err));
    useLog("TRACE", err instanceof Error ? err.stack : err);
    return undefined;
  }
}

/** Sections of a `package.json` whose packages the application's types can come from. */
export const DEPENDENCY_SECTIONS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];

/**
 * Locate an installed package the way Node does: `node_modules/<name>` in the
 * application root, then in each parent folder.
 *
 * Not `require.resolve`, as not every package exports `./package.json`.
 * @param name - package name
 * @param appRoot - application root
 * @returns the package folder, or undefined when it is not installed
 */
export function findPackage(name: string, appRoot: string): string | undefined {
  let dir = appRoot;
  while (true) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) {
      return candidate;
    }
    if (dirname(dir) === dir) {
      return undefined;
    }
    dir = dirname(dir);
  }
}

/**
 * Type of the class an `Import` descriptor of the application's own module names
 *
 * The descriptor points at the emitted file (`lib/services/x:X`); the type is
 * read from its source (`src/services/x.ts`) so it exists before the first
 * emit, through the tsconfig `outDir` and `rootDir`.
 * @param appRoot - application root
 * @param descriptor - the `Import` descriptor
 * @returns the type expression
 */
function localImportType(appRoot: string, descriptor: string): string {
  const { file, exportName } = parseImportDescriptor(descriptor);
  let options: { outDir?: string; rootDir?: string } = {};
  try {
    options = FileUtils.load(join(appRoot, "tsconfig.json")).compilerOptions ?? {};
  } catch {
    // No tsconfig: the default layout
  }
  const outDir = normalize(options.outDir ?? "lib").replace(/\\/g, "/");
  const rootDir = normalize(options.rootDir ?? "src").replace(/\\/g, "/");
  let path = normalize(file).replace(/\\/g, "/");
  if (path.startsWith(`${outDir}/`)) {
    path = `${rootDir}/${path.substring(outDir.length + 1)}`;
  }
  return `import("../${path}.js").${exportName}`;
}

/**
 * Type of each service type (`Webda/HttpServer`) the application can configure
 *
 * Read from the application's own module, then from the Webda modules among
 * its direct dependencies: their `Import` names a file of the package, or the
 * package itself when its `exports` map hides the other files.
 * @param compiler - the compiler whose project is being built
 * @param mod - the Webda module metadata
 * @returns the type expression of each service type
 */
function serviceTypes(compiler: Compiler, mod: WebdaModule): Map<string, string> {
  const appRoot = compiler.project.getAppPath();
  const types = new Map<string, string>();
  for (const section of ["moddas", "beans"] as const) {
    for (const [type, info] of Object.entries<any>(mod[section] ?? {})) {
      if (typeof info?.Import === "string") {
        types.set(type, localImportType(appRoot, info.Import));
      }
    }
  }
  const pkg: Record<string, any> = compiler.project.packageDescription ?? {};
  const names = new Set<string>(DEPENDENCY_SECTIONS.flatMap(section => Object.keys(pkg[section] ?? {})));
  for (const name of [...names].sort()) {
    const folder = findPackage(name, appRoot);
    if (!folder || !existsSync(join(folder, "webda.module.json"))) {
      continue;
    }
    let depMod: Record<string, any>;
    let depPkg: Record<string, any>;
    try {
      depMod = FileUtils.load(join(folder, "webda.module.json"), "json");
      depPkg = FileUtils.load(join(folder, "package.json"), "json");
    } catch {
      continue;
    }
    for (const section of ["moddas", "beans"]) {
      for (const [type, info] of Object.entries<any>(depMod[section] ?? {})) {
        if (types.has(type) || typeof info?.Import !== "string") {
          continue;
        }
        const { file, exportName } = parseImportDescriptor(info.Import);
        const specifier = depPkg.exports ? name : `${name}/${normalize(file).replace(/\\/g, "/")}.js`;
        types.set(type, `import("${specifier}").${exportName}`);
      }
    }
  }
  return types;
}

/**
 * Generate TypeScript library for the module
 *
 * `ServicesMap` lists every configured service with the class of its `type`
 * (`never` when no module declares the type) and every bean of the module.
 * @param compiler - the compiler whose project is being built
 * @param mod - the Webda module metadata
 */
export function generateTypescriptLibrary(compiler: Compiler, mod: WebdaModule) {
  const config = FileUtils.loadConfigurationFile(compiler.project.getAppPath("webda.config"));
  const namespace = compiler.project.namespace || "Webda";
  const types = serviceTypes(compiler, mod);
  const services = new Map<string, string>();
  Object.entries<any>(config.services || {}).forEach(([name, service]) => {
    const type: string = typeof service?.type === "string" ? service.type : name;
    const candidates = type.includes("/") ? [type] : [`${namespace}/${type}`, `Webda/${type}`];
    const found = candidates.find(candidate => types.has(candidate));
    services.set(name, found ? types.get(found)! : "never");
  });
  Object.entries(mod.beans || {}).forEach(([name, bean]) => {
    const shortName = name.split("/").pop()!;
    if (!services.has(shortName)) {
      services.set(shortName, localImportType(compiler.project.getAppPath(), bean.Import));
    }
  });
  let content = `import "@webda/core";\ndeclare module "@webda/core" {\n`;
  // Services Map
  content += `  interface ServicesMap {\n`;
  [...services.keys()].sort().forEach(name => {
    content += `    ${name}: ${services.get(name)};\n`;
  });
  content += `  }\n\n`;
  // Models Map
  content += `}`;

  content = `// This file is autogenerated by Webda, do not edit\n\n` + content;
  const outPath = requireInside(compiler.project.getAppPath(), compiler.project.getAppPath(".webda/module.d.ts"));
  if (!existsSync(dirname(outPath))) {
    mkdirSync(dirname(outPath), { recursive: true });
  }
  writeFileSync(outPath, content);
  useLog("INFO", `Generated TypeScript library at .webda/module.d.ts`);

  try {
    generateSessionTypes(compiler.project.getAppPath());
  } catch (err) {
    useLog("ERROR", "Failed to generate session types:", err instanceof Error ? err.message : String(err));
    throw err;
  }
}

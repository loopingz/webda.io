import { useLog } from "@webda/workout";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Application } from "../application/application.js";
import { createBootCacheMeta } from "../application/bootcache.js";
import { copyConfiguration } from "../application/configurationobject.js";
import type { Configuration, PackagedInformation } from "../application/iconfiguration.js";
import * as WebdaError from "../errors/errors.js";
import { getMachineId } from "../core/hooks.js";
import { getGitInformation } from "./git.js";

/**
 * Path of the configuration within a packaged application
 */
export const PACKAGED_CONFIGURATION = "webda.config.json";
/**
 * Marker file of a packaged application: the CLI loads it from its cached configuration
 */
export const PACKAGED_MARKER = ".webda/packaged.json";
/**
 * Top-level entry of a configuration holding the content of the {@link PACKAGED_MARKER} file: the CLI loads
 * this configuration as packaged too
 */
export const PACKAGED_INLINE_KEY = "$packaged";

/**
 * Environment variable holding the key of the default Registry in a packaged application
 */
export const REGISTRY_KEY_ENV = "WEBDA_REGISTRY_KEY";

/**
 * Top-level entries of the application never packaged, `webda.config.*` and dot entries are always skipped
 */
const DEFAULT_IGNORES = [
  "node_modules",
  "dist",
  "bin",
  "test",
  "src",
  "coverage",
  "reports",
  "deployments",
  "app",
  "Dockerfile",
  "README.md"
];

/**
 * Names of the files holding keys or passwords, packaged only when they are named
 */
const KEY_FILES = new RegExp(
  "^(" +
    [
      "keys\\.json",
      // A module has the name of what it handles: `id_rsa.js`
      "\\.env(?!.*\\.([cm]?js|map)$).*|.*\\.env",
      // Certificates are read to find a private key
      ".*\\.(pem|crt|cer)",
      ".*\\.(key|p8|p12|pfx|jks|keystore|ppk)",
      "id_(rsa|dsa|ecdsa|ed25519)(?!.*\\.(pub|[cm]?js|map)$).*",
      "\\.npmrc|[._]netrc|\\.pgpass|\\.git-credentials|kubeconfig"
    ].join("|") +
    ")(\\.(bak|old|orig|save)|~)?$",
  "i"
);

/**
 * Names of the {@link KEY_FILES} that can also hold only a public key or a certificate
 */
const PEM_FILES = /\.(pem|crt|cer)(\.\w+|~)?$/i;

/**
 * Content of the JSON key of a Google service account, whatever the name of the file
 */
const SERVICE_ACCOUNT = [/"type"\s*:\s*"service_account"/, /"private_key"\s*:/];

/**
 * Size over which a JSON file is not read to find a {@link SERVICE_ACCOUNT}: its key has about 2 KB
 */
const MAX_SERVICE_ACCOUNT_SIZE = 1024 * 1024;

/**
 * Types of the PEM blocks anybody can read
 */
const PUBLIC_PEM =
  /^((TRUSTED |X509 )?CERTIFICATE|(NEW )?CERTIFICATE REQUEST|X509 CRL|(RSA )?PUBLIC KEY|(DH|EC) PARAMETERS)$/;

/**
 * A file of the packaged application
 */
export interface PackageEntry {
  /**
   * Posix path of the file within the package
   */
  target: string;
  /**
   * Absolute path of the file to copy, symbolic links resolved
   */
  source?: string;
  /**
   * Content of a generated file, when there is no source
   */
  content?: string;
  /**
   * File mode of the source
   */
  mode?: number;
}

/**
 * Options of {@link packageApplication}
 */
export interface PackageOptions {
  /**
   * Additional top-level entries of the application to skip
   */
  ignores?: string[];
  /**
   * Regular expressions on the source path of the files to skip
   *
   * @default ["\\.d\\.ts$"]
   */
  excludePatterns?: string[];
  /**
   * Key files to package, as paths within the package like `certs/client.pem`
   *
   * The files that hold a key or a password by their name (`keys.json`, `.env*`, `*.key`, `*.p12`, `id_rsa`, `.npmrc`…)
   * or their content (a private key in a `.pem`, a Google service account) are left out, unless they are named here or
   * in the `files` of the `package.json`.
   */
  keyFiles?: string[];
  /**
   * Dependencies to add or remove from the application production dependencies
   */
  modules?: {
    includes?: string[];
    excludes?: string[];
  };
  /**
   * Services to remove from the packaged configuration, like the ones injected by the CLI to run a command
   */
  excludeServices?: string[];
}

/**
 * Options of {@link getDeployedConfiguration}
 */
export interface DeployedConfigurationOptions {
  /**
   * Services to remove from the configuration, in addition to the deployment units
   */
  excludeServices?: string[];
  /**
   * Rewrite the `Import` and `Configuration` paths of the cached modules, kept as is when omitted
   */
  rewriteImport?: (value: string) => string;
  /**
   * Add the {@link PACKAGED_INLINE_KEY} entry, so the configuration runs as packaged without the marker file
   */
  marker?: boolean;
}

/**
 * A packaged application
 */
export interface ApplicationPackage {
  /**
   * Every file of the package, including the generated configuration and marker
   */
  files: PackageEntry[];
  /**
   * The packaged configuration, also in `files` as {@link PACKAGED_CONFIGURATION}
   */
  configuration: Configuration;
}

/**
 * A dependency placed in the package
 */
interface PlacedPackage {
  /**
   * Real path of the package folder
   */
  real: string;
  /**
   * Target folder within the package
   */
  target: string;
}

/**
 * Read a package.json
 * @param dir - the package folder
 * @returns the package description
 */
function readPackage(dir: string): any {
  return JSON.parse(readFileSync(join(dir, "package.json")).toString());
}

/**
 * Find a dependency folder like Node.js does, walking up the node_modules folders
 * @param name - the dependency name
 * @param from - real folder of the requiring package
 * @returns the real folder of the dependency or undefined
 */
function findDependency(name: string, from: string): string | undefined {
  let dir = from;
  while (true) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) {
      return realpathSync(candidate);
    }
    const parent = dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

/**
 * What can be packaged from a folder
 */
interface PackageRules {
  /**
   * Whether a file is included
   */
  accept: (source: string) => boolean;
  /**
   * Real path of the project the files belong to, undefined for a published dependency: its files are public and
   * its links are the ones of the package manager
   */
  root?: string;
  /**
   * Key files to include, as paths within the package
   */
  named: Set<string>;
}

/**
 * Whether a file holds a key or a password
 * @param target - its path within the package
 * @param source - the file
 * @returns false for the other files, and for a certificate or `.pem` file with only public keys and certificates
 */
function isKeyFile(target: string, source: string): boolean {
  const names = [basename(target), basename(source)];
  const keyNames = names.filter(name => KEY_FILES.test(name));
  if (!keyNames.length) {
    if (!names.some(name => /\.json$/i.test(name))) {
      return false;
    }
    const file = openSync(source, "r");
    try {
      if (fstatSync(file).size > MAX_SERVICE_ACCOUNT_SIZE) {
        return false;
      }
      const content = readFileSync(file, "utf-8");
      return SERVICE_ACCOUNT.every(pattern => pattern.test(content));
    } finally {
      closeSync(file);
    }
  }
  if (!keyNames.every(name => PEM_FILES.test(name) && !/^(\.env|id_)/i.test(name))) {
    return true;
  }
  const blocks = [...readFileSync(source, "latin1").matchAll(/-----BEGIN ([^-\r\n]*)-----/g)];
  if (!blocks.length) {
    // A certificate can be binary, a `.pem` file cannot
    return keyNames.some(name => /\.pem/i.test(name));
  }
  return !blocks.every(([, type]) => PUBLIC_PEM.test(type));
}

/**
 * Warn that a key file is not packaged
 * @param target - its path within the package
 */
function warnKeyFile(target: string) {
  useLog(
    "WARN",
    `${target} can hold a secret: not packaged. To package it, name it in the 'files' of package.json or in the 'keyFiles' package option`
  );
}

/**
 * Add the files of a folder, following symbolic links and skipping nested node_modules
 * @param dir - the folder
 * @param target - its target within the package
 * @param entries - the entries to complete
 * @param rules - what can be packaged
 * @param visited - real folders already walked, to avoid cycles
 */
function addFolder(
  dir: string,
  target: string,
  entries: PackageEntry[],
  rules: PackageRules,
  visited: Set<string> = new Set()
) {
  const real = realpathSync(dir);
  if (visited.has(real)) {
    return;
  }
  visited.add(real);
  for (const name of readdirSync(real)) {
    if (name === "node_modules" || name === ".git") {
      continue;
    }
    addPath(join(real, name), target ? `${target}/${name}` : name, entries, rules, visited);
  }
}

/**
 * Validate and normalize an archive/package target path so it cannot escape its destination root.
 * @param target - raw POSIX target path
 * @returns normalized safe relative path
 */
function assertSafeArchiveTarget(target: string): string {
  if (!target || target.includes("\0") || target.includes("\\") || target.startsWith("/")) {
    throw new WebdaError.CodeError("PACKAGE_INVALID_TARGET", `Invalid package target path: ${target}`);
  }
  const parts = target.split("/").filter(p => p !== "" && p !== ".");
  if (parts.length === 0) {
    throw new WebdaError.CodeError("PACKAGE_INVALID_TARGET", `Invalid package target path: ${target}`);
  }
  if (parts.some(p => p === "..")) {
    throw new WebdaError.CodeError("PACKAGE_OUTSIDE_PROJECT", `Package target escapes project: ${target}`);
  }
  return parts.join("/");
}

/**
 * Add a file or folder
 * @param path - the path
 * @param target - its target within the package
 * @param entries - the entries to complete
 * @param rules - what can be packaged
 * @param visited - real folders already walked
 * @throws CodeError PACKAGE_OUTSIDE_PROJECT if the path leads out of the project
 */
function addPath(
  path: string,
  target: string,
  entries: PackageEntry[],
  rules: PackageRules,
  visited: Set<string> = new Set()
) {
  if (!existsSync(path)) {
    // Broken symbolic link or missing `files` entry
    return;
  }
  const safeTarget = target === "" ? "" : assertSafeArchiveTarget(target);
  const source = realpathSync(path);
  const stat = statSync(source);
  if (stat.isFile() && !(rules.accept(path) && rules.accept(source))) {
    return;
  }
  if (rules.root !== undefined) {
    const inside = relative(rules.root, source);
    if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
      throw new WebdaError.CodeError(
        "PACKAGE_OUTSIDE_PROJECT",
        `${path} leads to ${source}, outside of ${rules.root}: copy it in the project to package it`
      );
    }
  }
  if (stat.isDirectory()) {
    addFolder(source, safeTarget, entries, rules, visited);
  } else if (stat.isFile()) {
    if (rules.root !== undefined && !rules.named.has(safeTarget) && isKeyFile(safeTarget, source)) {
      warnKeyFile(safeTarget);
      return;
    }
    entries.push({ target: safeTarget, source, mode: stat.mode });
  }
}

/**
 * Add the files of a dependency: a published package entirely, a linked workspace package
 * only its package.json `files`
 * @param dir - real folder of the package
 * @param target - its target within the package
 * @param entries - the entries to complete
 * @param accept - whether a file is included
 * @param keyFiles - key files to include, as paths within the package
 */
function addPackageFiles(
  dir: string,
  target: string,
  entries: PackageEntry[],
  accept: (source: string) => boolean,
  keyFiles: string[]
) {
  if (dir.split(sep).includes("node_modules")) {
    addFolder(dir, target, entries, { accept, named: new Set() });
    return;
  }
  const files: string[] | undefined = readPackage(dir).files?.map(normalizeEntry);
  const named = new Set([...keyFiles, ...(files ?? []).map(file => `${target}/${file}`)]);
  const rules: PackageRules = { accept, root: dir, named };
  if (!files) {
    addFolder(dir, target, entries, rules);
    return;
  }
  addPath(join(dir, "package.json"), `${target}/package.json`, entries, rules);
  for (const file of files) {
    addPath(join(dir, file), `${target}/${file}`, entries, rules);
  }
}

/**
 * Normalize an entry of the `files` of a package.json
 * @param entry - the entry
 * @returns the entry without `./` before nor `/` after it
 */
function normalizeEntry(entry: string): string {
  return entry.replace(/^\.\//, "").replace(/\/$/, "");
}

/**
 * Mode of a file in a package: executable or not, whatever the umask of the machine, and readable by the group and
 * the others only when its source is
 * @param mode - the mode of the source, readable by everybody for a generated file
 * @returns the permission bits
 */
export function getPackagedMode(mode: number = 0o644): number {
  return mode & 0o111 ? 0o700 | (mode & 0o055) : 0o600 | (mode & 0o044);
}

/**
 * Rewrite an `Import` (`path[:export]` relative to the application) to the packaged location
 * @param value - the import
 * @param appPath - the application path
 * @param realAppPath - its real path
 * @param placed - the packaged dependencies, longest real path first
 * @returns the packaged import
 */
function rewriteImport(value: string, appPath: string, realAppPath: string, placed: PlacedPackage[]): string {
  const [file, ...exportName] = value.split(":");
  const absolute = resolve(appPath, file);
  const parent = existsSync(dirname(absolute)) ? realpathSync(dirname(absolute)) : dirname(absolute);
  const real = join(parent, absolute.substring(dirname(absolute).length + 1));
  const suffix = exportName.length ? `:${exportName.join(":")}` : "";
  const dependency = placed.find(pkg => real.startsWith(pkg.real + sep));
  if (dependency) {
    return `${dependency.target}/${relative(dependency.real, real).split(sep).join("/")}${suffix}`;
  }
  if (real.startsWith(realAppPath + sep)) {
    return `${relative(realAppPath, real).split(sep).join("/")}${suffix}`;
  }
  useLog("WARN", `Cannot find '${value}' in the packaged application`);
  return value;
}

/**
 * Compute the configuration of the application with its current deployment applied
 *
 * It is a copy of the current configuration without the deployment units, the excluded services and the
 * `$import` (already merged), with the deployment name and the git information baked in the cached project.
 *
 * @param app - the loaded application
 * @param options - excluded services, import rewriting and inline marker
 * @returns the deployed configuration
 * @throws CodeError MODULE_NOT_PACKAGED when a service comes from a development dependency
 */
export function getDeployedConfiguration(app: Application, options: DeployedConfigurationOptions = {}): Configuration {
  const configuration: Configuration = JSON.parse(JSON.stringify(copyConfiguration(app.getConfiguration())));
  for (const name of [
    ...(app.getDeployment()?.units ?? []).map(unit => unit.name),
    ...(options.excludeServices ?? [])
  ]) {
    delete configuration.services?.[name];
  }
  delete configuration.$import;
  // The default Registry key is the id of this machine: it would ship with the package and encrypt the
  // registry of every deployment with the same value. A packaged application reads its key from the environment.
  const persistence = configuration.services?.Registry?.persistence;
  if (persistence?.key !== undefined && persistence.key === getMachineId()) {
    delete persistence.key;
    persistence.keyEnv ??= REGISTRY_KEY_ENV;
    useLog("INFO", `The packaged Registry reads its persistence key from ${persistence.keyEnv}`);
  }
  // Only the modules of the production dependencies are packaged: the others are not installed with the package
  const production = app.getProductionModules(configuration.services);
  if (production && production !== app.getConfiguration().cachedModules) {
    configuration.cachedModules = JSON.parse(JSON.stringify(production));
  }
  const packagedNames = new Set((production?.modules ?? []).map(module => module.name));
  for (const { name, version, via } of app.getLoadedModules()) {
    useLog(
      "INFO",
      packagedNames.has(name)
        ? `Packaged module ${name}@${version} (${via.join(" > ")})`
        : `Module ${name}@${version} is a development dependency of ${via[0]}: not packaged`
    );
  }
  const modules: any = configuration.cachedModules ?? {};
  if (options.rewriteImport) {
    for (const section of ["moddas", "beans", "deployers", "models", "behaviors"]) {
      for (const definition of Object.values<any>(modules[section] ?? {})) {
        for (const key of ["Import", "Configuration"]) {
          if (typeof definition?.[key] === "string" && definition[key]) {
            definition[key] = options.rewriteImport(definition[key]);
          }
        }
      }
    }
  }
  if (modules.project) {
    const realAppPath = realpathSync(app.applicationPath);
    const description = readPackage(realAppPath);
    modules.project.deployment = { ...modules.project.deployment, name: app.getCurrentDeployment() ?? "" };
    modules.project.git = getGitInformation(realAppPath, description.name, description.version);
  }
  if (configuration.cachedModules) {
    configuration.cachedModules.bootCache = createBootCacheMeta(configuration, configuration.cachedModules);
  }
  if (options.marker) {
    // First entry, so the marker is visible at the top of the file
    return { [PACKAGED_INLINE_KEY]: getPackagedInformation(app, configuration), ...configuration };
  }
  return configuration;
}

/**
 * Content of the packaged marker, the {@link PACKAGED_MARKER} file or the {@link PACKAGED_INLINE_KEY} entry
 * @param app - the loaded application
 * @param configuration - its deployed configuration, with the git information baked
 * @returns the packaged deployment, package and git information
 */
function getPackagedInformation(app: Application, configuration: Configuration): PackagedInformation {
  const description = readPackage(realpathSync(app.applicationPath));
  return {
    deployment: app.getCurrentDeployment() ?? "",
    package: { name: description.name, version: description.version },
    git: configuration.cachedModules?.project?.git
  };
}

/**
 * Mode of a deployed configuration, which can hold the secrets of the files it comes from
 * @param app - the loaded application
 * @returns the permission bits the configuration file and the deployment file have in common
 */
export function getConfigurationMode(app: Application): number {
  return [app.configurationFile, app.deploymentFile]
    .filter(file => file && existsSync(file))
    .reduce((mode, file) => mode & getPackagedMode(statSync(file).mode & 0o666), 0o644);
}

/**
 * Write a packaged application into a folder
 *
 * The folder is created if needed and must be empty: a previous package is never overwritten.
 *
 * @param pkg - the package from {@link packageApplication}
 * @param output - the target folder
 * @throws CodeError PACKAGE_OUTPUT_NOT_EMPTY if the folder already contains files
 */
export function writeApplicationPackage(pkg: ApplicationPackage, output: string): void {
  if (existsSync(output) && readdirSync(output).length) {
    throw new WebdaError.CodeError("PACKAGE_OUTPUT_NOT_EMPTY", `Package folder ${output} is not empty`);
  }
  const resolvedOutput = resolve(output);
  for (const file of pkg.files) {
    const safeTarget = assertSafeArchiveTarget(file.target);
    const target = resolve(resolvedOutput, ...safeTarget.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    if (file.source) {
      copyFileSync(file.source, target);
    } else {
      writeFileSync(target, file.content ?? "");
    }
    // Same modes as the container layers
    chmodSync(target, getPackagedMode(file.mode));
  }
}

/**
 * Warn of the folders of the project that a service names and that are not in the package: a `ResourceService` without
 * its folder does not start
 * @param root - real path of the application
 * @param configuration - its packaged configuration
 * @param files - the files of the package
 */
function warnMissingFolders(root: string, configuration: Configuration, files: PackageEntry[]) {
  for (const [name, service] of Object.entries<any>(configuration.services ?? {})) {
    const folders = new Set<string>();
    const collect = (value: unknown) => {
      if (typeof value === "string" && /^\.\.?\//.test(value)) {
        if (statSync(resolve(root, value), { throwIfNoEntry: false })?.isDirectory()) folders.add(value);
      } else if (typeof value === "object" && value !== null) {
        Object.values(value).forEach(collect);
      }
    };
    collect(service);
    if (/^(Webda\/)?ResourceService$/.test(service?.type)) {
      folders.add(service.folder ?? `./${(service.url ?? "resources").replace(/^\//, "")}`);
    }
    for (const folder of folders) {
      const target = relative(root, resolve(root, folder)).split(sep).join("/");
      if (target && !files.some(file => file.target === target || file.target.startsWith(`${target}/`))) {
        useLog(
          "WARN",
          `The service '${name}' uses '${folder}', which is not in the package: add it to the 'files' of package.json, unless the service creates it`
        );
      }
    }
  }
}

/**
 * Compute the content of a deployable application: its files, its production dependencies and
 * its packaged configuration
 *
 * The application files are its package.json `files`, or its top-level entries minus the ignored ones.
 * Production dependencies (`dependencies`, `optionalDependencies` and resolvable `peerDependencies`) are
 * resolved like Node.js from the real path of each package, so pnpm, npm and workspace layouts work:
 * they are placed in `node_modules/<name>`, or nested under the requiring package on a version conflict.
 *
 * The configuration is the current configuration (with the deployment applied) without the deployment
 * units, its `cachedModules` imports rewritten to the packaged locations and the git information baked;
 * with the {@link PACKAGED_MARKER} file, the CLI loads it without scanning the modules.
 *
 * The files holding keys are left out with a warning, unless they are named: see {@link PackageOptions.keyFiles}.
 *
 * @param app - the loaded application
 * @param options - ignores, excludes and modules
 * @returns the files and configuration of the package
 * @throws CodeError PACKAGE_OUTSIDE_PROJECT if a link or an entry of `files` leads out of the project
 * @throws CodeError PACKAGE_KEY_FILE_NOT_FOUND if an entry of `keyFiles` is not a file of the package
 */
export async function packageApplication(app: Application, options: PackageOptions = {}): Promise<ApplicationPackage> {
  const appPath = app.applicationPath;
  const realAppPath = realpathSync(appPath);
  const excludes = (options.excludePatterns ?? ["\\.d\\.ts$"]).map(pattern => new RegExp(pattern));
  const accept = (source: string) => !excludes.some(pattern => pattern.test(source));
  const files: PackageEntry[] = [];
  const description = readPackage(realAppPath);

  // Application files
  const ignores = [...DEFAULT_IGNORES, ...(options.ignores ?? [])];
  const keyFiles = (options.keyFiles ?? []).map(normalizeEntry);
  const entries: string[] = (description.files ?? readdirSync(realAppPath)).map(normalizeEntry);
  const rules: PackageRules = {
    accept,
    root: realAppPath,
    named: new Set([...keyFiles, ...(description.files ? entries : [])])
  };
  for (const name of entries) {
    if (ignores.includes(name) || name.startsWith("webda.config.") || name === "package.json") {
      continue;
    }
    if (name.startsWith(".")) {
      if (KEY_FILES.test(name) && !keyFiles.includes(name)) {
        warnKeyFile(name);
      }
      continue;
    }
    addPath(join(realAppPath, name), name, files, rules);
  }
  for (const name of keyFiles.filter(file => !file.startsWith("node_modules/"))) {
    addPath(join(realAppPath, name), name, files, rules);
  }
  addPath(join(realAppPath, "package.json"), "package.json", files, rules);
  // Written by the build and read at runtime: the operations, and what `GrpcService` serves
  for (const name of [".webda/operations.json", ".webda/app.proto"]) {
    addPath(join(realAppPath, name), name, files, rules);
  }

  // Production dependencies, breadth first so the application dependencies are placed at the top
  const placed: PlacedPackage[] = [];
  const topLevel = new Map<string, string>();
  const dependenciesOf = (pkg: any, root: boolean) => {
    const names = [
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.optionalDependencies ?? {}),
      ...Object.keys(pkg.peerDependencies ?? {}),
      ...(root ? (options.modules?.includes ?? []) : [])
    ];
    const optional = new Set([
      ...Object.keys(pkg.optionalDependencies ?? {}),
      ...Object.keys(pkg.peerDependencies ?? {})
    ]);
    return [...new Set(names)]
      .filter(name => !root || !(options.modules?.excludes ?? []).includes(name))
      .map(name => ({ name, optional: optional.has(name) }));
  };
  const queue = dependenciesOf(description, true).map(dep => ({ ...dep, from: realAppPath, parent: "" }));
  while (queue.length) {
    const { name, optional, from, parent } = queue.shift()!;
    const real = findDependency(name, from);
    if (!real) {
      if (!optional) {
        useLog("WARN", `Cannot find package '${name}' required from ${from}`);
      }
      continue;
    }
    let target = `node_modules/${name}`;
    if (!topLevel.has(name)) {
      topLevel.set(name, real);
    } else if (topLevel.get(name) === real) {
      continue;
    } else {
      // Version conflict: nest under the requiring package
      target = `${parent}/node_modules/${name}`;
      /* v8 ignore start */
      if (placed.some(pkg => pkg.target === target)) {
        continue;
      }
      /* v8 ignore stop */
    }
    placed.push({ real, target });
    addPackageFiles(real, target, files, accept, keyFiles);
    queue.push(...dependenciesOf(readPackage(real), false).map(dep => ({ ...dep, from: real, parent: target })));
  }

  const missing = keyFiles.filter(name => !files.some(file => file.target === name));
  if (missing.length) {
    throw new WebdaError.CodeError(
      "PACKAGE_KEY_FILE_NOT_FOUND",
      `The 'keyFiles' package option names ${missing.join(", ")}: not a file of the package. Name each file, not its folder, and check 'excludePatterns'`
    );
  }

  // Packaged configuration
  const byLength = [...placed].sort((a, b) => b.real.length - a.real.length);
  const configuration = getDeployedConfiguration(app, {
    excludeServices: options.excludeServices,
    rewriteImport: value => rewriteImport(value, appPath, realAppPath, byLength)
  });
  files.push({
    target: PACKAGED_CONFIGURATION,
    content: JSON.stringify(configuration, undefined, 2),
    mode: getConfigurationMode(app)
  });
  files.push({
    target: PACKAGED_MARKER,
    content: JSON.stringify(getPackagedInformation(app, configuration), undefined, 2)
  });
  warnMissingFolders(realAppPath, configuration, files);
  // A file listed twice (overlapping `files` entries) is packaged once
  const unique = [...new Map(files.map(file => [file.target, file])).values()];
  unique.sort((a, b) => a.target.localeCompare(b.target));
  return { files: unique, configuration };
}

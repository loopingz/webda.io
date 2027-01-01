import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { getMachineId } from "../core/hooks.js";
import type { BootCacheMeta, CachedModule, Configuration } from "./iconfiguration.js";

/**
 * Default relative path of the precomputed boot cache inside an application directory
 */
export const BOOT_CACHE_FILE = ".webda/boot-cache.json";

/**
 * Format version of the serialized {@link BootCacheSnapshot}
 */
export const BOOT_CACHE_VERSION = 2;

/**
 * Environment variable that disables reading `.webda/boot-cache.json` when set to `"1"` or `"true"`
 */
export const NO_BOOT_CACHE_ENV = "WEBDA_NO_BOOT_CACHE";

/**
 * Default framework moddas always needed by {@link UnpackedApplication.ensureDefaultConfiguration}
 */
const DEFAULT_ACTIVE_MODDAS = [
  "Webda/Router",
  "Webda/MemoryStore",
  "Webda/CryptoService",
  "Webda/TokenService",
  "Webda/CookieSessionManager"
] as const;

/**
 * The services every application runs without declaring them, by name, with their type: `Core` creates them and
 * a boot cache always loads them
 */
export const CORE_DEFAULT_SERVICES = {
  RelationIntegrity: "Webda/RelationIntegrity",
  Mapper: "Webda/Mapper"
} as const;

/**
 * Remove the default key of the Registry, the id of this machine, from a configuration that is written for other
 * machines: a package, a boot cache
 * @param configuration - the configuration to update in place
 * @returns the persistence of the Registry when its key was removed, undefined when it has another key or none
 */
export function removeMachineRegistryKey(configuration: Configuration): Record<string, any> | undefined {
  const persistence = configuration.services?.Registry?.persistence;
  if (persistence?.key === undefined || persistence.key !== getMachineId()) {
    return undefined;
  }
  delete persistence.key;
  return persistence;
}

/**
 * Serialized precomputed boot cache written to `.webda/boot-cache.json`
 */
export interface BootCacheSnapshot {
  /**
   * Format version
   */
  version: typeof BOOT_CACHE_VERSION;
  /**
   * SHA-256 fingerprint over all watched input manifests, Node version, and deployment name
   */
  fingerprint: string;
  /**
   * Deployment name this snapshot was precomputed for (`""` for default)
   */
  deployment: string;
  /**
   * Input file paths (relative to applicationPath) covered by `fingerprint`
   */
  inputs: string[];
  /**
   * The `webda.module.json` files merged in the cached modules (relative to applicationPath): the application
   * packages and builds its cache again from them
   */
  moduleFiles: string[];
  /**
   * Set when the Registry had the default key, the id of the machine: it is not written, each machine that loads
   * the cache uses its own
   */
  machineRegistryKey?: true;
  /**
   * Precomputed boot metadata (active moddas, pre-validation flags)
   */
  meta: BootCacheMeta;
  /**
   * Precomputed merged configuration (including `cachedModules` and default services)
   */
  configuration: Configuration;
}

/**
 * Options for {@link computeActiveModdas} and {@link buildBootCache}
 */
export interface BootCacheOptions {
  /**
   * Additional modda types to keep eagerly loaded (for services resolved dynamically after boot)
   */
  extraModdas?: string[];
  /**
   * Custom path to write the cache file (defaults to `<applicationPath>/.webda/boot-cache.json`)
   */
  cacheFile?: string;
}

/**
 * Check whether boot cache loading is disabled via the environment
 * @returns true when `WEBDA_NO_BOOT_CACHE` is `"1"` or `"true"`
 */
export function isBootCacheDisabled(): boolean {
  const val = process.env[NO_BOOT_CACHE_ENV];
  return val === "1" || val === "true";
}

/**
 * Resolve a short or namespaced modda name against the available modda map
 * @param name - configured service type or service name
 * @param namespace - application namespace
 * @param moddas - available modda descriptors
 * @returns the matched canonical modda id, or undefined if not found
 */
export function resolveModdaId(name: string, namespace: string, moddas: Record<string, unknown>): string | undefined {
  if (moddas[name]) return name;
  if (!name.includes("/")) {
    const namespaced = `${namespace}/${name}`;
    if (moddas[namespaced]) return namespaced;
    const webda = `Webda/${name}`;
    if (moddas[webda]) return webda;
  }
  return undefined;
}

/**
 * Compute the minimal set of modda IDs that must be imported eagerly at cold boot for a given configuration.
 *
 * Includes:
 * - Default framework services (`Router`, `MemoryStore`, `CryptoService`, `TokenService`, `CookieSessionManager`)
 * - The services `Core` creates without configuration ({@link CORE_DEFAULT_SERVICES})
 * - Every service declared in `configuration.services` (by explicit `type` or inferred from the service key)
 * - Any configured `application.configurationService`
 * - Any caller-supplied `extraModdas`
 *
 * @param configuration - resolved application configuration
 * @param cachedModules - merged module metadata
 * @param options - optional extra moddas to retain
 * @returns sorted list of canonical modda IDs to eagerly import
 */
export function computeActiveModdas(
  configuration: Configuration,
  cachedModules: CachedModule | undefined,
  options: BootCacheOptions = {}
): string[] {
  const moddas = cachedModules?.moddas ?? {};
  const namespace = cachedModules?.project?.webda?.namespace || "Webda";
  const active = new Set<string>();

  const add = (candidate?: string) => {
    if (!candidate) return;
    const id = resolveModdaId(candidate, namespace, moddas);
    if (id) active.add(id);
  };

  for (const def of [...DEFAULT_ACTIVE_MODDAS, ...Object.values(CORE_DEFAULT_SERVICES)]) {
    add(def);
  }
  for (const [serviceName, serviceConfig] of Object.entries<any>(configuration.services ?? {})) {
    if (serviceConfig && typeof serviceConfig === "object" && typeof serviceConfig.type === "string") {
      add(serviceConfig.type);
    } else {
      add(serviceName);
    }
  }
  if (configuration.application?.configurationService) {
    add(configuration.application.configurationService);
  }
  for (const extra of options.extraModdas ?? []) {
    add(extra);
  }

  return [...active].sort();
}

/**
 * The real path of a file or a folder: the same directory can be given under several forms (a link, `/tmp` on
 * macOS, a short name on Windows), and the files found by walking the dependencies are given by their real path
 * @param path - a path
 * @returns its real path, the path itself when it does not exist
 */
function realPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

/**
 * The form of a path in a boot cache: relative to the application, with `/` whatever the platform
 * @param appPath - application root directory
 * @param file - a file, absolute or relative to the application
 * @returns the path to store
 */
export function toBootCachePath(appPath: string, file: string): string {
  const root = realPath(appPath);
  return relative(root, realPath(resolve(root, file)))
    .split(sep)
    .join("/");
}

/**
 * The file a path of a boot cache stands for, see {@link toBootCachePath}
 * @param appPath - application root directory
 * @param stored - the stored path
 * @returns the absolute path, from the real path of the application
 */
export function fromBootCachePath(appPath: string, stored: string): string {
  return resolve(realPath(appPath), stored);
}

/**
 * Compute a deterministic SHA-256 fingerprint over all watched input files, deployment name, and Node version.
 * Returns `undefined` if any watched file no longer exists.
 *
 * @param appPath - application root directory
 * @param inputs - relative input paths recorded in the snapshot
 * @param deployment - active deployment name (`""` for default)
 * @returns hex SHA-256 fingerprint, or undefined if an input file is missing
 */
export function computeBootCacheFingerprint(
  appPath: string,
  inputs: string[],
  deployment: string = ""
): string | undefined {
  const hash = createHash("sha256");
  hash.update(`v${BOOT_CACHE_VERSION}\0${process.version}\0${deployment}\0`);
  for (const rel of [...inputs].sort()) {
    const abs = fromBootCachePath(appPath, rel);
    if (!existsSync(abs)) {
      return undefined;
    }
    hash.update(rel);
    hash.update("\0");
    hash.update(readFileSync(abs));
    hash.update("\0");
  }
  return hash.digest("hex");
}

/**
 * Load and validate a precomputed {@link BootCacheSnapshot} from disk.
 *
 * Returns `undefined` whenever:
 * - `WEBDA_NO_BOOT_CACHE=1` is set
 * - the cache file does not exist or is unreadable/corrupted
 * - the format version or deployment does not match
 * - any watched input file (`webda.config.*`, `$import`, deployment file, `package.json`, or `webda.module.json`)
 *   changed since the cache was generated
 *
 * @param appPath - application root directory
 * @param deployment - active deployment name (`""` for default)
 * @param cacheFile - optional custom cache file path
 * @returns validated snapshot, or undefined on miss/staleness
 */
export function loadBootCache(
  appPath: string,
  deployment: string = "",
  cacheFile: string = join(appPath, BOOT_CACHE_FILE)
): BootCacheSnapshot | undefined {
  if (isBootCacheDisabled() || !existsSync(cacheFile)) {
    return undefined;
  }
  try {
    const snapshot = JSON.parse(readFileSync(cacheFile, "utf-8")) as BootCacheSnapshot;
    if (
      !snapshot ||
      snapshot.version !== BOOT_CACHE_VERSION ||
      snapshot.deployment !== deployment ||
      !Array.isArray(snapshot.inputs) ||
      !Array.isArray(snapshot.moduleFiles) ||
      typeof snapshot.fingerprint !== "string" ||
      !snapshot.configuration?.cachedModules
    ) {
      return undefined;
    }
    const current = computeBootCacheFingerprint(appPath, snapshot.inputs, deployment);
    if (!current || current !== snapshot.fingerprint) {
      return undefined;
    }
    return snapshot;
  } catch {
    return undefined;
  }
}

/**
 * Collect the list of watched input files for a loaded application
 * @param appPath - application root directory
 * @param configFile - configuration file path
 * @param configuration - resolved configuration
 * @param deploymentFile - active deployment file path, if any
 * @param moduleFiles - discovered `webda.module.json` files
 * @returns deduplicated sorted list of relative input paths
 */
export function collectBootCacheInputs(
  appPath: string,
  configFile: string | undefined,
  configuration: Configuration,
  deploymentFile: string | undefined,
  moduleFiles: string[] = []
): string[] {
  const inputs = new Set<string>();
  const add = (file?: string) => {
    if (!file) return;
    const abs = isAbsolute(file) ? file : resolve(appPath, file);
    if (existsSync(abs)) {
      inputs.add(toBootCachePath(appPath, abs));
    }
  };
  add(configFile);
  add(join(appPath, "package.json"));
  add(deploymentFile);
  for (const imp of configuration.$import ?? []) {
    add(imp);
  }
  for (const modFile of moduleFiles) {
    add(modFile);
  }
  return [...inputs].sort();
}

/**
 * Atomically write a {@link BootCacheSnapshot} to disk
 * @param appPath - application root directory
 * @param snapshot - snapshot to persist
 * @param cacheFile - optional custom output file path
 * @returns path written
 */
export function saveBootCache(
  appPath: string,
  snapshot: BootCacheSnapshot,
  cacheFile: string = join(appPath, BOOT_CACHE_FILE)
): string {
  mkdirSync(dirname(cacheFile), { recursive: true });
  const tmpFile = `${cacheFile}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpFile, JSON.stringify(snapshot));
  renameSync(tmpFile, cacheFile);
  return cacheFile;
}

/**
 * Remove the persisted boot cache file if present
 * @param appPath - application root directory
 * @param cacheFile - optional custom cache file path
 */
export function clearBootCache(appPath: string, cacheFile: string = join(appPath, BOOT_CACHE_FILE)): void {
  if (existsSync(cacheFile)) {
    rmSync(cacheFile, { force: true });
  }
}

/**
 * Build a {@link BootCacheMeta} block for a resolved configuration and merged module map
 * @param configuration - resolved configuration
 * @param cachedModules - merged module metadata
 * @param options - optional extra moddas
 * @returns precomputed boot metadata
 */
export function createBootCacheMeta(
  configuration: Configuration,
  cachedModules: CachedModule | undefined,
  options: BootCacheOptions = {}
): BootCacheMeta {
  const activeModdas = computeActiveModdas(configuration, cachedModules, options);
  return {
    version: BOOT_CACHE_VERSION,
    ...(activeModdas.length > 0 ? { activeModdas } : {}),
    relationsValidated: true,
    formerModulesChecked: true
  };
}

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { generateKeyPairSync, randomBytes } from "crypto";
import { FileUtils, YAMLProxy } from "@webda/utils";
import { mergeConfigurations } from "../../application/configurationmerge.js";
import { isConfigurationObject } from "../../application/configurationobject.js";
import { useApplication } from "../../application/hooks.js";
import type { ConfigurationEncryption } from "../../application/iconfiguration.js";
import { useLog, useOutput } from "../../loggers/hooks.js";
import { CryptoServiceParameters } from "../icryptoservice.js";
import { checkKid, parsePkiValue, PKI_MIN_BITS, PkiKeyring } from "../pki.encrypter.js";
import {
  classifySecret,
  findConfigurationSecrets,
  getSecretSchemas,
  MASKED_SECRET,
  OPT_OUT_ENCRYPTER,
  secretPathExcluder,
  type SecretFinding
} from "../secretscheck.js";
import {
  checkEncryptionSettings,
  type ConfigurationEncryptionOptions,
  encrypters,
  type EncryptionPass,
  formatPath,
  getAppPath,
  getEncrypter,
  KEY_FORMAT,
  parseEncryptedValue,
  requireEncrypter,
  SecretString,
  SETTINGS_PATH,
  type StringEncrypter,
  type WrittenSecret,
  type WrittenValue
} from "./types.js";

/**
 * Typed wrapper for Node's overloaded generateKeyPairSync across CryptoService asymmetric key types
 */
const generateAsymmetricKeyPair = generateKeyPairSync as (
  type: CryptoServiceParameters["asymetricType"],
  options: CryptoServiceParameters["asymetricOptions"]
) => { publicKey: string; privateKey: string };

/**
 * Start an encryption or decryption pass
 * @param data - the configuration
 * @param options - the options
 * @param path - the path of data
 * @param mode - encrypt or decrypt
 * @returns the pass
 */
export function startPass(
  data: any,
  options: ConfigurationEncryptionOptions,
  path: (string | number)[],
  mode: "encrypt" | "decrypt"
): EncryptionPass {
  // Read the settings from the configuration itself when given the whole configuration
  const settings = options.settings ?? (path.length === 0 ? data?.parameters?.configurationEncryption : undefined);
  return {
    settings: checkEncryptionSettings(settings ?? {}),
    context: { appPath: options.appPath ?? getAppPath(), mode },
    configured: new Set()
  };
}

/**
 * Get an encrypter, configured for this pass
 * @param name - the encrypter name
 * @param pass - the current pass
 * @param path - the configuration path, for messages
 * @returns the encrypter
 */
export async function useEncrypter(
  name: string,
  pass: EncryptionPass,
  path: (string | number)[]
): Promise<StringEncrypter> {
  const encrypter = requireEncrypter(name, path);
  if (encrypter.configure && !pass.configured.has(name)) {
    pass.configured.add(name);
    await encrypter.configure(pass.settings.encrypters?.[name] ?? {}, pass.context);
  }
  return encrypter;
}

/**
 * Encrypt the `encrypt:[<encrypter>:]<plain>` and `sencrypt:[<encrypter>:]<plain>` values of a configuration
 *
 * The structure is modified in place, so a comment-preserving document loaded with
 * `FileUtils.load` can be saved back with its comments.
 *
 * `encrypt:<plain>` uses the default encrypter, `parameters.configurationEncryption.default`. The output
 * always names its encrypter.
 *
 * @param data - the configuration, or a single value
 * @param options - options
 * @param options.migrate - also re-encrypt the already encrypted values with this encrypter, with the
 *   default encrypter when `""`, or with their own encrypter when `true` (same as `upgrade`)
 * @param options.upgrade - also re-encrypt the already encrypted values with their own encrypter, to its
 *   current format or key
 * @param path - the path of data, for error messages
 * @returns the encrypted data
 */
export async function encryptConfiguration(
  data: any,
  options: { migrate?: string | boolean; upgrade?: boolean } & ConfigurationEncryptionOptions = {},
  path: (string | number)[] = []
): Promise<any> {
  return encryptValues(data, startEncryption(data, options, path), path);
}

/**
 * Start to encrypt a configuration, see {@link encryptConfiguration}
 * @param data - the configuration, or a single value
 * @param options - options of encryptConfiguration
 * @param path - the path of data
 * @returns the pass
 */
export function startEncryption(
  data: any,
  options: { migrate?: string | boolean; upgrade?: boolean } & ConfigurationEncryptionOptions,
  path: (string | number)[]
): EncryptionPass {
  const pass = startPass(data, options, path, "encrypt");
  pass.migrate = typeof options.migrate === "string" ? options.migrate : undefined;
  pass.upgrade = options.upgrade || options.migrate === true;
  if (pass.migrate === "") {
    pass.migrate = pass.settings.default;
    if (!pass.migrate) {
      throw new Error(`No default encrypter to migrate to, set ${SETTINGS_PATH}.default`);
    }
  }
  return pass;
}

/**
 * Encrypt the values of a configuration, see {@link encryptConfiguration}
 * @param data - the configuration, or a single value
 * @param pass - the current pass
 * @param path - the path of data
 * @returns the encrypted data
 */
export async function encryptValues(data: any, pass: EncryptionPass, path: (string | number)[]): Promise<any> {
  if (data !== null && typeof data === "object" && !(data instanceof SecretString)) {
    for (const i in data) {
      // The encryption settings are never encrypted
      if (path.length === 1 && path[0] === "parameters" && i === "configurationEncryption") {
        continue;
      }
      data[i] = await encryptValues(data[i], pass, [...path, i]);
    }
    return data;
  }
  const parsed = parseEncryptedValue(data, pass.settings.default);
  if (!parsed) {
    return data;
  }
  let { encrypter, data: plain } = parsed;
  if (parsed.mode === "crypt") {
    // An opted-out value stays in clear text, it is not migrated to another encrypter
    if ((!pass.migrate && !pass.upgrade) || !encrypter || encrypter === OPT_OUT_ENCRYPTER) {
      return data;
    }
    const target = pass.migrate || encrypter;
    if (target === encrypter) {
      const current = await useEncrypter(encrypter, pass, path);
      if (current.needsUpgrade && !current.needsUpgrade(parsed.data)) {
        return data;
      }
    }
    plain = await decryptValue(encrypter, parsed.data, path, pass);
    encrypter = target;
  } else if (!encrypter) {
    throw new Error(`No default encrypter for the value at ${formatPath(path)}, set ${SETTINGS_PATH}.default`);
  } else if (!getEncrypter(encrypter) && !pass.settings.default) {
    throw new Error(
      `Unknown encrypter '${encrypter}' at ${formatPath(path)} (registered: ${Object.keys(encrypters).join(", ")}), ` +
        `or set ${SETTINGS_PATH}.default to encrypt the whole value with the default encrypter`
    );
  }
  if (plain === MASKED_SECRET) {
    throw new Error(`The value at ${formatPath(path)} is ${MASKED_SECRET}, the mask of a secret: set the secret`);
  }
  const encrypted = await (await useEncrypter(encrypter, pass, path)).encrypt(plain);
  return `${parsed.plain ? "s" : ""}crypt:${encrypter}:${encrypted}`;
}

/**
 * Decrypt one value with an encrypter, with a message that never contains the value
 * @param encrypter - the encrypter name
 * @param data - the encrypted data
 * @param path - the configuration path
 * @param pass - the current pass, to configure the encrypter
 * @returns the plain value
 */
export async function decryptValue(
  encrypter: string,
  data: string,
  path: (string | number)[],
  pass?: EncryptionPass
): Promise<string> {
  const impl = pass ? await useEncrypter(encrypter, pass, path) : requireEncrypter(encrypter, path);
  try {
    return await impl.decrypt(data);
  } catch (err: any) {
    throw new Error(`Cannot decrypt the value at ${formatPath(path)} with encrypter '${encrypter}': ${err.message}`);
  }
}

/**
 * Decrypt the `crypt:` and `scrypt:` values of a configuration
 *
 * - `crypt:<encrypter>:<data>` becomes a {@link SecretString}
 * - `scrypt:<encrypter>:<data>` becomes a plain string, for a module that cannot handle SecretString
 *
 * The input is not modified: a decrypted copy is returned. Only the objects and
 * arrays of a configuration are traversed, not the class instances.
 *
 * A value still marked `encrypt:` is kept as is, with a warning.
 *
 * @param data - the configuration, or a single value
 * @param path - the path of data, for messages
 * @param options - the encryption settings and the application path
 * @returns the decrypted copy
 */
export async function decryptConfiguration(
  data: any,
  path: (string | number)[] = [],
  options: ConfigurationEncryptionOptions = {}
): Promise<any> {
  return decryptValues(data, startPass(data, options, path, "decrypt"), path);
}

/**
 * Decrypt the values of a configuration, see {@link decryptConfiguration}
 * @param data - the configuration, or a single value
 * @param pass - the current pass
 * @param path - the path of data
 * @returns the decrypted copy
 */
export async function decryptValues(data: any, pass: EncryptionPass, path: (string | number)[]): Promise<any> {
  if (Array.isArray(data)) {
    const res = [];
    for (let i = 0; i < data.length; i++) {
      res.push(await decryptValues(data[i], pass, [...path, i]));
    }
    return res;
  }
  if (isConfigurationObject(data)) {
    const res: any = {};
    for (const i of Object.keys(data)) {
      res[i] = await decryptValues(data[i], pass, [...path, i]);
    }
    return res;
  }
  const parsed = parseEncryptedValue(data);
  if (!parsed) {
    return data;
  }
  if (parsed.mode === "encrypt" || !parsed.encrypter) {
    useLog(
      "WARN",
      `The value at ${formatPath(path)} is marked for encryption but not encrypted, run 'webda config encrypt'`
    );
    return data;
  }
  const plain = await decryptValue(parsed.encrypter, parsed.data, path, pass);
  return parsed.plain ? plain : new SecretString(plain, parsed.encrypter);
}

/**
 * Get the encryption settings of the application, merged with the ones of a configuration file
 * @param data - the configuration file content
 * @returns the settings
 */
export function getEncryptionSettings(data?: any): ConfigurationEncryption {
  return checkEncryptionSettings(
    mergeConfigurations(
      useApplication().getConfiguration()?.parameters?.configurationEncryption ?? {},
      data?.parameters?.configurationEncryption ?? {}
    )
  );
}

/**
 * Encrypt the secrets of the configuration files, keeping their comments, or check them
 *
 * Encrypts the values marked `encrypt:` or `sencrypt:`, and the plain values of the secret fields: the fields
 * typed `SecretString` or tagged `@secret` in their service parameters, marked `x-webda-secret` in the compiled
 * schemas. The plain secrets are encrypted with the default encrypter.
 *
 * Without `file`, it updates the application configuration and the file of the selected deployment.
 *
 * With `check`, nothing is written: it fails when a secret is not encrypted. It needs no key, so it runs in CI.
 * Only the paths are reported, never the values.
 *
 * It only needs the loaded application: the configuration is not decrypted and no service is created.
 *
 * @param file - the configuration file (json, jsonc or yaml) to update
 * @param migrate - re-encrypt the already encrypted values with this encrypter, the default one when empty
 * @param upgrade - re-encrypt the already encrypted values with their own encrypter, to its current format or key
 * @param check - only check that the secrets are encrypted, write nothing
 * @param strict - with check, report the values still marked `encrypt:` as failures
 * @param format - with check, output format: text or json
 * @param none - with check, accept the values kept in clear text with `crypt:none:`, false to fail on them
 * @param exclude - secret paths to leave alone, comma-separated: not checked, not auto-encrypted
 * @returns with check, 1 when a secret is not encrypted, otherwise 0
 */
export async function encryptConfigurationFile(
  /**
   * File
   * @alias f @description Configuration file to update (json, jsonc or yaml), the application and deployment files by default
   */
  file?: string,
  /** @description Re-encrypt the already encrypted values with this encrypter, the default one when empty */
  migrate?: string,
  /** @description Re-encrypt the already encrypted values with their own encrypter, to its current format or key */
  upgrade?: boolean,
  /** @description Only check that the secrets are encrypted, write nothing and fail if one is not */
  check: boolean = false,
  /** @description With --check, report the values marked encrypt: as failures */
  strict: boolean = true,
  /** @description With --check, output format: text or json */
  format: "text" | "json" = "text",
  /** @description With --check, accept the values kept in clear text with crypt:none: (--no-none to fail on them) */
  none: boolean = true,
  /** @description Secret paths to leave alone, comma-separated (services.demo.password, units[*].token, $.parameters.**) */
  exclude?: string
): Promise<number> {
  const files = getConfigurationFiles(file);
  if (check) {
    return checkFiles(files, { strict, format, none, exclude });
  }
  // The count is logged, not returned: a command result is its exit code
  for (const filename of files) {
    await encryptFile(filename, migrate, upgrade, exclude);
  }
  return 0;
}

/**
 * The configuration files to encrypt or check
 * @param file - the file given on the command line
 * @returns the absolute paths: the file, or the application configuration and the selected deployment file
 */
export function getConfigurationFiles(file?: string): string[] {
  const app = useApplication();
  if (file) {
    return [resolve(app.getPath(), file)];
  }
  const files = [app.configurationFile, app.getDeployment() ? app.deploymentFile : undefined].filter((f): f is string =>
    Boolean(f && existsSync(f))
  );
  if (!files.length) {
    throw new Error("No configuration file found, use --file");
  }
  return files;
}

/**
 * Check that the secrets of configuration files are encrypted
 * @param files - the files to check
 * @param options - check options
 * @param options.strict - report the values still marked `encrypt:` as failures
 * @param options.format - output format: text or json
 * @param options.none - accept the values kept in clear text with `crypt:none:`
 * @param options.exclude - secret paths not checked, comma-separated
 * @returns 1 when a secret is not encrypted, 0 otherwise
 */
export function checkFiles(
  files: string[],
  options: { strict?: boolean; format?: "text" | "json"; none?: boolean; exclude?: string } = {}
): number {
  const { strict = true, format = "text", none = true, exclude } = options;
  const app = useApplication();
  const failures: (SecretFinding & { file: string })[] = [];
  const warnings: (SecretFinding & { file: string })[] = [];
  for (const filename of files) {
    // Same report on every OS: forward slashes
    const file = (relative(app.getPath(), filename) || filename).replace(/\\/g, "/");
    const findings = findWrittenSecrets(FileUtils.load(filename), exclude);
    for (const finding of findings) {
      const failure =
        finding.reason === "plain" ||
        (strict && finding.reason === "marked") ||
        (!none && finding.reason === "opted-out");
      const message = {
        plain:
          typeof finding.values[0].value === "number"
            ? "secret is a number in clear text, write it between quotes to encrypt it"
            : "secret is not encrypted",
        marked: "secret is marked encrypt: but not encrypted, run 'webda config encrypt'",
        "opted-out": "secret is kept in clear text on purpose (crypt:none:)"
      }[finding.reason];
      useLog(
        failure ? "ERROR" : "WARN",
        `${failure ? "✗" : "!"} ${file}: ${finding.path}${finding.writtenIn ? `, written in ${finding.writtenIn}` : ""} (${finding.type}): ${message}`
      );
      const { location: _location, values: _values, nested: _nested, ...reported } = finding;
      (failure ? failures : warnings).push({ file, ...reported });
    }
  }
  if (format === "json") {
    useOutput(JSON.stringify({ findings: failures, warnings }, undefined, 2));
  } else {
    const optedOut = warnings.filter(w => w.reason === "opted-out").length;
    useOutput(
      (failures.length ? `${failures.length} unencrypted secret(s) found` : "No unencrypted secret found") +
        (optedOut ? `, ${optedOut} kept in clear text on purpose` : "")
    );
  }
  return failures.length ? 1 : 0;
}

/**
 * Find the unencrypted secrets of a configuration or deployment file
 *
 * A service the file overrides without its type takes the type of the application configuration, and the
 * file `parameters` are also checked against the services of the application.
 *
 * @param data - the file content, as plain JSON
 * @param exclude - secret paths to leave out, comma-separated patterns, see {@link secretPathExcluder}
 * @returns the findings, with their location in data, without the values
 */
export function findFileSecrets(data: any, exclude?: string | string[]): SecretFinding[] {
  const app = useApplication();
  const services = app.getConfiguration().services ?? {};
  const { findings, unknownTypes } = findConfigurationSecrets(
    { services: data?.services, parameters: data?.parameters, resources: data?.resources, units: data?.units },
    {
      ...getSecretSchemas(app),
      getType: name => services[name]?.type,
      inheritingServices: services
    }
  );
  for (const type of unknownTypes) {
    useLog("WARN", `No schema for service type ${type}, its secrets are not checked`);
  }
  const excluded = secretPathExcluder(exclude);
  return findings.filter(finding => {
    if (!excluded(finding.path)) return true;
    useLog("DEBUG", `Secret ${finding.path} excluded`);
    return false;
  });
}

/**
 * Find the unencrypted secrets of a loaded file where they are written
 *
 * In a YAML file, a secret field can get its value from an alias or a merge key. The value of a merged map is found
 * too when the service overrides it: it is still in the file.
 *
 * @param data - the content, from `FileUtils.load`
 * @param exclude - secret paths to leave out, comma-separated patterns, see {@link secretPathExcluder}
 * @returns the findings, with the values to change
 */
export function findWrittenSecrets(data: any, exclude?: string | string[]): WrittenSecret[] {
  // Plain JSON: the comment-preserving loader returns wrapper objects
  const visible = findFileSecrets(JSON.parse(JSON.stringify(data)), exclude);
  const written = YAMLProxy.getWritten(data);
  if (!written) {
    return visible.map(finding => ({ ...finding, values: [getValue(data, finding.location!)] }));
  }
  // With each value unencrypted, the findings are all the secret fields: the check of a value then only depends on it
  const fields = JSON.parse(JSON.stringify(written.toFull()), (key, value) =>
    key !== "type" && (value === null || (typeof value !== "object" && classifySecret(value, true) !== "plain"))
      ? "plain"
      : value
  );
  const secrets = new Map<string, WrittenSecret>();
  for (const finding of [...visible, ...findFileSecrets(fields, exclude)]) {
    const location = finding.location!;
    for (const value of written.at(location)) {
      const reason = classifySecret(value.value, finding.nested);
      const writtenIn = value.path.join(".");
      const key = JSON.stringify([finding.path, reason, writtenIn]);
      if (!reason || secrets.has(key)) continue;
      secrets.set(key, {
        ...finding,
        reason,
        ...(writtenIn && writtenIn !== location.join(".") ? { writtenIn } : {}),
        values: [value]
      });
    }
  }
  return [...secrets.values()];
}

/**
 * Get the access to a value of a configuration
 * @param data - the configuration
 * @param path - the path of the value
 * @returns the value, to read or change it
 * @throws if the path is not one of the configuration, an inherited property for example
 */
export function getValue(data: any, path: (string | number)[]): WrittenValue {
  let parent = data;
  let item = data;
  for (const segment of path) {
    if (!Object.hasOwn(item, segment)) {
      throw new Error(`Unknown configuration path ${path.join(".")}`);
    }
    parent = item;
    item = item[segment];
  }
  const key = path[path.length - 1];
  return {
    path,
    /**
     * Get the value
     * @returns the value
     */
    get value() {
      return parent[key];
    },
    /**
     * Set the value
     */
    set value(value) {
      parent[key] = value;
    }
  };
}

/**
 * Get every value of a loaded file, once
 * @param data - the content, from `FileUtils.load`
 * @returns the values
 */
export function getWrittenValues(data: any): WrittenValue[] {
  const list = (item: any, path: (string | number)[]): WrittenValue[] =>
    item !== null && typeof item === "object"
      ? Object.keys(item).flatMap(key => list(item[key], [...path, key]))
      : [getValue(data, path)];
  return YAMLProxy.getWritten(data)?.values ?? list(data, []);
}

/**
 * Encrypt the secrets of a configuration file, keeping its comments
 *
 * The values marked `encrypt:` or `sencrypt:`, and the plain values of the secret fields, with the default
 * encrypter. A value read through YAML aliases or merge keys is encrypted once, where it is written.
 *
 * @param file - the configuration file (json, jsonc or yaml) to update
 * @param migrate - re-encrypt the already encrypted values with this encrypter, the default one when empty
 * @param upgrade - re-encrypt the already encrypted values with their own encrypter, to its current format or key
 * @param exclude - secret paths not auto-encrypted, comma-separated patterns, see {@link secretPathExcluder}
 * @returns the number of values changed
 * @throws if a secret would stay in clear text in the file, which is then not modified
 */
export async function encryptFile(
  file: string,
  migrate?: string,
  upgrade?: boolean,
  exclude?: string | string[]
): Promise<number> {
  const filename = resolve(useApplication().getPath(), file);
  const data = FileUtils.load(filename, undefined, { edit: true });
  const values = getWrittenValues(data).map(item => ({ item, before: item.value }));
  const settings = getEncryptionSettings(data);
  const secrets = findWrittenSecrets(data, exclude);
  const plain = secrets.filter(f => f.reason === "plain");
  if (plain.length && !settings.default) {
    throw new Error(
      `${plain.length} secret(s) are not encrypted in ${filename} (${plain.map(f => f.path).join(", ")}): ` +
        `set ${SETTINGS_PATH}.default or prefix them with encrypt:<encrypter>:`
    );
  }
  for (const secret of plain) {
    for (const item of secret.values) {
      // Another field can read the same value
      if (item.isKey || typeof item.value === "number" || classifySecret(item.value) !== "plain") continue;
      // The encrypter is explicit: a plain value starting with an encrypter name is not misread
      item.value = `encrypt:${settings.default}:${item.value}`;
      useLog("INFO", `Encrypting the plain secret ${secret.writtenIn ?? secret.path}`);
    }
  }
  const pass = startEncryption(data, { migrate, upgrade, settings, appPath: useApplication().getPath() }, []);
  for (const { item } of values) {
    // The encryption settings are never encrypted
    if (item.isKey || (item.path[0] === "parameters" && item.path[1] === "configurationEncryption")) continue;
    const encrypted = await encryptValues(item.value, pass, [...item.path]);
    if (encrypted !== item.value) {
      item.value = encrypted;
    }
  }
  const left = secrets.filter(secret =>
    secret.values.some(item => {
      const reason = classifySecret(item.value);
      return reason === "plain" || reason === "marked";
    })
  );
  if (left.length) {
    throw new Error(
      `Cannot encrypt ${left.map(f => f.path).join(", ")} in ${filename}, nothing is written: ` +
        `write a number between quotes, and a text that is also the name of a key or an encryption setting in its own field`
    );
  }
  const changes = values.filter(({ item, before }) => item.value !== before).length;
  if (changes) {
    FileUtils.save(data, filename);
  }
  useLog("INFO", `${changes} value(s) encrypted in ${filename}`);
  return changes;
}

/**
 * Get the keyring of the `pki` encrypter, as configured for the application
 * @param data - a configuration file content, its settings override the application ones
 * @returns the keyring
 */
export function getPkiKeyring(data?: any): PkiKeyring {
  return new PkiKeyring(getEncryptionSettings(data).encrypters?.pki ?? {}, useApplication().getPath());
}

/**
 * Generate a key pair for the `pki` encrypter
 *
 * The public key is written in the public keys directory, to commit. The private key is written
 * outside of it, to store in the runtime secrets (a Kubernetes Secret for example), never in the repository.
 *
 * @param kid - the key id
 * @param bits - the RSA modulus length
 * @param out - the private key file
 * @returns the written files
 */
export async function pkiGenerate(
  /** @description Key id, for example 2026-10 */
  kid: string,
  /** @description RSA modulus length */
  bits: number = 4096,
  /** @description Private key file, ./<kid>.pem by default */
  out?: string
): Promise<{ publicKey: string; privateKey: string }> {
  checkKid(kid);
  if (!(bits >= PKI_MIN_BITS)) {
    throw new Error(`RSA ${PKI_MIN_BITS} bits at least is required`);
  }
  const keyring = getPkiKeyring();
  const publicKey = resolve(keyring.publicKeysDir, `${kid}.pub.pem`);
  const privateKey = resolve(useApplication().getPath(), out || `${kid}.pem`);
  const fromPublicDir = relative(keyring.publicKeysDir, privateKey);
  if (!fromPublicDir.startsWith("..") && !isAbsolute(fromPublicDir)) {
    throw new Error(`The private key cannot be written in the public keys directory ${keyring.publicKeysDir}`);
  }
  for (const f of [publicKey, privateKey]) {
    if (existsSync(f)) {
      throw new Error(`${f} already exists`);
    }
  }
  const pair = generateKeyPairSync("rsa", {
    modulusLength: bits,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" }
  });
  mkdirSync(keyring.publicKeysDir, { recursive: true });
  writeFileSync(privateKey, pair.privateKey, { mode: 0o600, flag: "wx" });
  writeFileSync(publicKey, pair.publicKey, { flag: "wx" });
  useLog("INFO", `Public key written to ${publicKey}, commit it`);
  useLog("INFO", `Private key written to ${privateKey}, never commit it. Ignore it in git:\n  *.pem\n  !*.pub.pem`);
  useLog(
    "INFO",
    `Store it in the runtime, then delete the local file:\n  kubectl create secret generic webda-pki --from-file=${kid}.pem=${privateKey}`
  );
  useLog("INFO", `Set ${SETTINGS_PATH}.encrypters.pki.activeKey to '${kid}' to encrypt the new values with it`);
  return { publicKey, privateKey };
}

/**
 * List the public keys of the `pki` encrypter and the number of values encrypted with each key in a file
 *
 * A key with no value left can be retired.
 *
 * @param file - the configuration file to inspect
 * @returns the active key, the public keys and the values count by kid
 */
export async function pkiList(
  /**
   * File
   * @alias f @description Configuration file to inspect (json, jsonc or yaml)
   */
  file: string
): Promise<{ activeKey?: string; publicKeys: string[]; values: Record<string, number> }> {
  const filename = resolve(useApplication().getPath(), file);
  const data = FileUtils.load(filename);
  const keyring = getPkiKeyring(data);
  const values: Record<string, number> = {};
  const count = (value: any) => {
    if (value !== null && typeof value === "object") {
      Object.values(value).forEach(count);
      return;
    }
    const parsed = parseEncryptedValue(value);
    if (parsed?.mode !== "crypt" || parsed.encrypter !== "pki") {
      return;
    }
    let kid: string;
    try {
      kid = parsePkiValue(parsed.data).kid;
    } catch {
      kid = "<invalid>";
    }
    values[kid] = (values[kid] ?? 0) + 1;
  };
  count(data);
  const publicKeys = keyring.listKids();
  const lines = [
    `Active key: ${keyring.activeKey ?? "<none>"}`,
    `Public keys in ${keyring.publicKeysDir}: ${publicKeys.join(", ") || "<none>"}`,
    `Values in ${filename}:`
  ];
  for (const kid of [...new Set([...publicKeys, ...Object.keys(values)])].sort()) {
    lines.push(`  ${kid}${kid === keyring.activeKey ? " (active)" : ""}: ${values[kid] ?? 0}`);
  }
  useOutput(lines.join("\n"));
  return { activeKey: keyring.activeKey, publicKeys, values };
}

/**
 * Generate a keys file for the `keysFile` parameter
 *
 * The keys use the default algorithms: RSA 2048 bits and a 256 bits symmetric key.
 *
 * @param out - the keys file to write
 * @returns the written file
 */
export async function cryptoGenerateKeys(
  /** @description Keys file to write */
  out: string = "keys.json"
): Promise<string> {
  const file = resolve(getAppPath(), out);
  const params = new CryptoServiceParameters().load({});
  const { publicKey, privateKey } = generateAsymmetricKeyPair(params.asymetricType, params.asymetricOptions);
  // Same id format as the registry rotation
  const created = Math.floor(Date.now() / 1000);
  const id = created.toString(36);
  const keys = {
    current: id,
    [`key_${id}`]: {
      publicKey,
      privateKey,
      symetric: randomBytes(params.symetricKeyLength! / 8).toString("base64"),
      created,
      v: KEY_FORMAT
    }
  };
  try {
    writeFileSync(file, JSON.stringify(keys, undefined, 2), { mode: 0o600, flag: "wx" });
  } catch (err) {
    throw (err as NodeJS.ErrnoException)?.code === "EEXIST" ? new Error(`${file} already exists`) : err;
  }
  useLog("INFO", `Keys written to ${file}, never commit it`);
  useLog(
    "INFO",
    `Store it in the runtime, then delete the local file:\n  kubectl create secret generic webda-crypto-keys --from-file=keys.json=${file}`
  );
  return file;
}

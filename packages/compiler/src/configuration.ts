import { FileUtils, JSONUtils, YAMLUtils } from "@webda/utils";
import { JSONSchema7 } from "json-schema";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, sep, resolve, isAbsolute } from "node:path";
import { isInside, requireInside } from "./inside.js";

/**
 * File extensions of configuration and deployment files
 */
const CONFIGURATION_EXTENSIONS = [".json", ".jsonc", ".yaml", ".yml"];

/**
 * Schema references written by previous versions of webda, they are considered managed by webda
 */
const LEGACY_SCHEMA_REFERENCES = [".webda-config-schema.json", ".webda-deployment-schema.json"];

/**
 * YAML modeline understood by the YAML language server (VSCode, IntelliJ, ...)
 *
 * YAML has no `$schema` keyword, so the reference is written as a comment
 */
const YAML_MODELINE = /^#\s*yaml-language-server:\s*\$schema=(\S*).*$/m;

/**
 * First `$schema` property of a JSON/JSONC document, webda keeps it as first property of the root
 */
const JSON_SCHEMA_PROPERTY = /("\$schema"\s*:\s*)"(?:[^"\\]|\\.)*"/;

/**
 * Check if a schema reference is managed by webda and can be updated
 *
 * A reference is managed if it targets the generated schema or a legacy webda schema,
 * any other reference (remote url, custom schema) is left untouched.
 *
 * @param current - the current reference
 * @param schemaFile - the generated schema file
 * @returns true if the reference can be replaced
 */
function isManagedSchemaReference(current: string, schemaFile: string): boolean {
  const name = basename(current);
  return name === basename(schemaFile) || LEGACY_SCHEMA_REFERENCES.includes(name);
}

/**
 * Root keys of a deployment, see the `Deployment` interface of `@webda/core`
 */
const DEPLOYMENT_KEYS = ["parameters", "services", "models", "resources", "units"];

/**
 * Root keys of a Kubernetes manifest, such a file is never a deployment
 */
const KUBERNETES_KEYS = ["apiVersion", "kind"];

/**
 * Parse the root of a JSON, JSONC or YAML document
 *
 * @param content - the document
 * @param yaml - true to parse the document as YAML
 * @returns the root if it is an object, undefined if the document cannot be parsed, contains
 * several YAML documents or has any other root
 */
function parseRootObject(content: string, yaml: boolean): Record<string, any> | undefined {
  let parsed: any;
  try {
    // A YAML stream of several documents is parsed as an array. The YAML parser is tolerant, as the one
    // loading the deployments: it returns what it could read of an invalid document instead of throwing
    parsed = yaml ? YAMLUtils.parse(content) : JSONUtils.parse(content);
  } catch {
    return undefined;
  }
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined;
}

/**
 * Check if the root of a file of the `deployments` folder is a deployment
 *
 * This folder often contains other files, Kubernetes manifests for example. A deployment
 * has no `apiVersion` nor `kind` key and, beside `$schema`, it is either empty or defines
 * at least one of `parameters`, `services`, `models`, `resources` or `units`.
 *
 * @param root - the root object of the file
 * @returns true if the file is a deployment
 */
export function isDeployment(root: Record<string, any>): boolean {
  const keys = Object.keys(root).filter(key => key !== "$schema");
  if (keys.some(key => KUBERNETES_KEYS.includes(key))) {
    return false;
  }
  return keys.length === 0 || keys.some(key => DEPLOYMENT_KEYS.includes(key));
}

/**
 * Ensure a configuration or deployment file references its JSON schema
 *
 * - JSON/JSONC: the `$schema` property is added as first property, formatting and comments are kept
 * - YAML: a `# yaml-language-server: $schema=...` modeline is added on the first line
 *
 * The reference is relative to the file. An existing reference is only replaced if it is
 * managed by webda (stale path or legacy name), custom references are kept.
 *
 * A file is left untouched if it cannot be parsed, if its root is not an object (which includes
 * a YAML stream of several documents) or if `accept` rejects its root.
 *
 * @param file - the configuration or deployment file
 * @param schemaFile - the schema file to reference
 * @param accept - check the root object of the file before referencing the schema
 * @returns true if the file was updated
 */
export function ensureSchemaReference(
  file: string,
  schemaFile: string,
  accept: (root: Record<string, any>) => boolean = () => true
): boolean {
  const reference = relative(dirname(file), schemaFile).split(sep).join("/");
  const yaml = /\.ya?ml$/.test(file);
  const content = readFileSync(file, "utf-8");
  const parsed = parseRootObject(content, yaml);
  if (!parsed || !accept(parsed)) {
    return false;
  }
  if (yaml) {
    const match = YAML_MODELINE.exec(content);
    if (!match) {
      writeFileSync(file, `# yaml-language-server: $schema=${reference}\n${content}`);
      return true;
    }
    if (match[1] === reference || !isManagedSchemaReference(match[1], schemaFile)) {
      return false;
    }
    writeFileSync(file, content.replace(YAML_MODELINE, `# yaml-language-server: $schema=${reference}`));
    return true;
  }
  if (parsed.$schema === reference) {
    return false;
  }
  if (parsed.$schema !== undefined) {
    if (typeof parsed.$schema !== "string" || !isManagedSchemaReference(parsed.$schema, schemaFile)) {
      return false;
    }
    writeFileSync(file, content.replace(JSON_SCHEMA_PROPERTY, `$1${JSON.stringify(reference)}`));
    return true;
  }
  writeFileSync(file, insertSchemaProperty(content, reference));
  return true;
}

/**
 * Insert a `$schema` property as first property of a JSON/JSONC document
 *
 * The document is edited as text, so formatting and comments are kept as is
 *
 * @param content - the JSON/JSONC document, its root must be an object
 * @param reference - the schema reference
 * @returns the updated document
 */
function insertSchemaProperty(content: string, reference: string): string {
  // Skip leading whitespaces and comments to find the root object
  let start = 0;
  while (start < content.length) {
    if (/\s/.test(content[start])) {
      start++;
    } else if (content.startsWith("//", start)) {
      const end = content.indexOf("\n", start + 2);
      start = end + 1;
    } else if (content.startsWith("/*", start)) {
      const end = content.indexOf("*/", start + 2);
      start = end + 2;
    } else {
      // ensureSchemaReference has already parsed and validated the root object.
      start++;
      break;
    }
  }
  const after = content.substring(start);
  const property = `"$schema": ${JSON.stringify(reference)}`;
  // Empty object
  if (/^\s*}/.test(after)) {
    return `${content.substring(0, start)} ${property} ${after.trimStart()}`;
  }
  // Multiline object: reuse the indentation of the first property
  const multiline = /^[ \t]*\r?\n(\s*?)([ \t]*)\S/.exec(after);
  if (multiline) {
    const eol = after.includes("\r\n") ? "\r\n" : "\n";
    return `${content.substring(0, start)}${eol}${multiline[2]}${property},${after}`;
  }
  return `${content.substring(0, start)}${property},${after}`;
}

/**
 * List the configuration files of a deployments folder, sub-folders are ignored
 *
 * Any of them can be loaded as a deployment, {@link isDeployment} tells the other files apart
 *
 * @param deploymentsDir - the `deployments` folder
 * @returns the files, empty if the folder does not exist
 */
export function listDeploymentFiles(deploymentsDir: string): string[] {
  if (!existsSync(deploymentsDir)) {
    return [];
  }
  return readdirSync(deploymentsDir, { withFileTypes: true })
    .filter(entry => entry.isFile() && CONFIGURATION_EXTENSIONS.some(ext => entry.name.endsWith(ext)))
    .map(entry => join(deploymentsDir, entry.name))
    .sort();
}

/**
 * Interface for the application methods needed by configuration schema generation
 */
export interface ConfigSchemaApplication {
  /**
   * Get the moddas
   */
  getModdas(): { [key: string]: any };
  /**
   * Get the schema
   */
  getSchema(type: string): JSONSchema7;
  /**
   * Get the deployers
   */
  getDeployers(): { [key: string]: any };
  /**
   * Get the configuration
   */
  getConfiguration(): { services: { [key: string]: any } };
  /**
   * Get the modules
   */
  getModules(): { beans?: { [key: string]: any }; models?: Record<string, any>; behaviors?: Record<string, any> };
  /**
   * Complete namespace
   */
  completeNamespace(name: string): string;
}

/**
 * Generate regex based on a service name
 *
 * The regex will ensure the namespace is optional
 *
 * @param app - the application to resolve namespaces
 * @param type - the service type name
 * @returns regex pattern string
 */
function getServiceTypePattern(app: ConfigSchemaApplication, type: string): string {
  const split = app.completeNamespace(type).split("/");
  return `^(${split[0]}/)?${split[1]}$`;
}

/**
 * Generate the configuration and deployment schemas
 *
 * @param app to use for application metadata
 * @param filename to save config schema to
 * @param deploymentFilename to save deployment schema to
 * @param full to keep all required
 * @param configFile - optional config file path to update $schema reference
 * @param deploymentsDir - optional deployments folder, each deployment file gets its $schema reference
 */
export function generateConfigurationSchemas(
  app: ConfigSchemaApplication,
  filename: string = ".webda/config.schema.json",
  deploymentFilename: string = ".webda/deployment.schema.json",
  full: boolean = false,
  configFile?: string,
  deploymentsDir?: string
): void {
  const projectDir = configFile ? dirname(resolve(configFile)) : process.cwd();
  const absFilename = isAbsolute(filename) ? filename : resolve(projectDir, filename);
  const absDeploymentFilename = isAbsolute(deploymentFilename)
    ? deploymentFilename
    : resolve(projectDir, deploymentFilename);
  // A file asked for out of the project is a choice, a link is not
  for (const file of [absFilename, absDeploymentFilename].filter(name => name.startsWith(projectDir + sep))) {
    requireInside(projectDir, file);
  }
  // Build the base configuration schema structure
  let res: JSONSchema7 & {
    properties: NonNullable<JSONSchema7["properties"]>;
    definitions: NonNullable<JSONSchema7["definitions"]>;
  } = {
    type: "object",
    properties: {
      $schema: { type: "string" },
      $import: {
        anyOf: [{ type: "string" }, { items: { type: "string" }, type: "array" }],
        description: "Include other configuration files"
      },
      version: { type: "number" },
      parameters: {
        type: "object",
        additionalProperties: true,
        description: "Global parameters shared between all services"
      },
      services: {
        type: "object",
        additionalProperties: {
          oneOf: []
        }
      },
      models: {
        type: "object",
        additionalProperties: true
      }
    },
    definitions: {}
  };
  // Add the definition for types
  res.definitions.ServicesType = {
    type: "string",
    enum: Object.keys(app.getModdas() || {})
  };
  const addServiceSchema = (type: "ServiceType" | "BeanType") => {
    return (serviceType: string) => {
      const key = `${type}$${serviceType.replace(/\//g, "$")}`;
      const definition: JSONSchema7 = (res.definitions[key] = app.getSchema(serviceType));
      /* should try to mock the getSchema */
      /* c8 ignore next 3 */
      if (!definition) {
        return;
      }
      definition.title ??= serviceType;
      if (definition.properties?.type) {
        (<JSONSchema7>definition.properties.type).pattern = getServiceTypePattern(app, serviceType);
      }
      ((<JSONSchema7>(<JSONSchema7>res.properties.services).additionalProperties).oneOf ??= []).push({
        $ref: `#/definitions/${key}`
      });
      delete definition["$schema"];
      // Flatten definition (might not be the best idea)
      for (const def in definition.definitions) {
        res.definitions[def] ??= definition.definitions[def];
      }
      delete definition.definitions;
      // Remove mandatory depending on option
      if (!full) {
        definition.required = ["type"];
      }
      // Predefine beans
      if (type === "BeanType") {
        const services = <JSONSchema7>res.properties.services;
        services.properties ??= {};
        services.properties[definition.title ?? serviceType] = {
          $ref: `#/definitions/${key}`
        };
        definition.required = (definition.required ?? []).filter(p => p !== "type");
      }
    };
  };
  Object.keys(app.getModdas()).forEach(addServiceSchema("ServiceType"));
  Object.keys(app.getModules().beans || {}).forEach(addServiceSchema("BeanType"));
  // Model and behavior policies use their own parameter schemas, never instance input schemas.
  const modelSchemas: JSONSchema7 & { properties: NonNullable<JSONSchema7["properties"]> } = {
    type: "object",
    additionalProperties: false,
    properties: {}
  };
  const parameterSchema = (id: string, source?: JSONSchema7): JSONSchema7 => {
    if (!source) return { type: "object", additionalProperties: true };
    const prefix = `Parameters$${Buffer.from(id).toString("hex")}$`;
    const schema: JSONSchema7 = JSON.parse(
      JSON.stringify(source).replaceAll("#/definitions/", `#/definitions/${prefix}`)
    );
    for (const [name, definition] of Object.entries(schema.definitions ?? {})) {
      res.definitions[prefix + name] = definition;
    }
    delete schema.definitions;
    if (!full) delete schema.required;
    return schema;
  };
  const modules = app.getModules();
  for (const [id, metadata] of Object.entries(modules.models ?? {})) {
    const behaviors: JSONSchema7 & { properties: NonNullable<JSONSchema7["properties"]> } = {
      type: "object",
      additionalProperties: false,
      properties: {}
    };
    for (const relation of metadata.Relations?.behaviors ?? []) {
      behaviors.properties[relation.attribute] = parameterSchema(
        `${id}/${relation.attribute}`,
        modules.behaviors?.[relation.behavior]?.Schema
      );
    }
    modelSchemas.properties[id] = {
      type: "object",
      additionalProperties: false,
      properties: { parameters: parameterSchema(id, metadata.Schema), behaviors }
    };
  }
  res.properties.models = modelSchemas;
  if (!existsSync(dirname(absFilename))) {
    mkdirSync(dirname(absFilename), { recursive: true });
  }
  FileUtils.save(res, absFilename);
  // Build the deployment schema
  // Ensure builtin deployers are there
  const definitions = JSONUtils.duplicate(res.definitions);
  res = {
    type: "object",
    properties: {
      $schema: { type: "string" },
      parameters: {
        type: "object",
        additionalProperties: true
      },
      models: modelSchemas,
      resources: {
        type: "object",
        additionalProperties: true
      },
      services: {
        type: "object",
        additionalProperties: false,
        properties: {}
      },
      units: {
        type: "array",
        items: { oneOf: [] }
      }
    },
    definitions: res.definitions
  };
  const appServices = app.getConfiguration().services;
  Object.keys(appServices || {}).forEach(k => {
    if (!appServices[k]) {
      return;
    }
    const key = `Service$${k}`;
    ((<JSONSchema7>res.properties.services).properties ??= {})[k] = {
      type: "object",
      oneOf: [
        { $ref: `#/definitions/${key}` },
        ...Object.keys(definitions)
          .filter(name => name.startsWith("ServiceType"))
          .map(dkey => ({ $ref: `#/definitions/${dkey}` }))
      ]
    };
  });
  Object.keys(app.getDeployers()).forEach(serviceType => {
    const key = `DeployerType$${serviceType.replace(/\//g, "$")}`;
    const definition: JSONSchema7 = (res.definitions[key] = app.getSchema(serviceType));
    if (!definition) {
      return;
    }
    definition.title = serviceType;
    if (definition.properties?.type) {
      (<JSONSchema7>definition.properties.type).pattern = getServiceTypePattern(app, serviceType);
    }
    ((<JSONSchema7>(<JSONSchema7>res.properties.units).items).oneOf ??= []).push({
      $ref: `#/definitions/${key}`
    });
    delete definition["$schema"];
    // Remove mandatory depending on option
    if (!full) {
      definition["required"] = ["type"];
    }
  });
  if (!existsSync(dirname(absDeploymentFilename))) {
    mkdirSync(dirname(absDeploymentFilename), { recursive: true });
  }
  FileUtils.save(res, absDeploymentFilename);

  if (configFile && isInside(projectDir, configFile)) {
    ensureSchemaReference(configFile, absFilename);
  }
  const targetDeploymentsDir = deploymentsDir
    ? resolve(projectDir, deploymentsDir)
    : configFile
      ? join(projectDir, "deployments")
      : undefined;
  if (targetDeploymentsDir && existsSync(targetDeploymentsDir)) {
    // Deployments are the `deployments/<name>` files: sub-folders are not read
    for (const filePath of listDeploymentFiles(targetDeploymentsDir)) {
      if (!deploymentsDir && !isInside(projectDir, filePath)) continue;
      ensureSchemaReference(filePath, absDeploymentFilename, isDeployment);
    }
  }
}

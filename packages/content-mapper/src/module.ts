import { SchemaConverter } from "./schema/converter.ts";
/**
 * The whole `webda.module.json`, generated on the TypeScript 7.1 API.
 *
 * A port of `@webda/compiler`'s `ModuleGenerator.generate()` and its metadata
 * plugins (`metadata/*.ts`). The target is byte identity with the artefact the
 * TypeScript 6 generator writes, so key order is reproduced as carefully as
 * the values: `beans`, `deployers`, `moddas` and `models` are key-sorted with
 * the default code-unit sort (`JSONUtils.sortObject`), every other map keeps
 * insertion order, and insertion order follows the TypeScript 6 program walk.
 *
 * Discovery, reflection and the schemas are not reimplemented here — they
 * come from `module-discovery.ts` and `schema/*.ts`. Metadata extraction is
 * split across `./module/*.ts`, and this file orchestrates assembly.
 *
 * The module holds no source digest: the compiler keeps it in `.webda/cache`
 * so the committed file only changes when its content does.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { ClassDeclaration, Node, SourceFile } from "typescript/ast";
import { SyntaxKind } from "typescript/ast";
import * as is from "typescript/ast/is";
import {
  discoverWebdaObjects,
  exportedName,
  outputTarget,
  type DiscoveredObject,
  type DiscoveryOptions,
  type Section
} from "./module-discovery.ts";
import { compileFlows, formatFlowError } from "./flows/compile.ts";
import type { AnalysisContext } from "./plan.ts";
import { generateModelSchemas } from "./schema/model.ts";
import { generateTopLevelSchemas } from "./schema/project.ts";
import { findParametersNode, findStaticParametersDeclaration, generateServiceSchema } from "./schema/service.ts";
import { AttributeOwners } from "./schema/unreaddocs.ts";
import {
  criticalAttributesOf,
  declaredTypeOf,
  findTag,
  formerHookWarnings,
  getPlural,
  manifestOf,
  permissionQueryErrors,
  sortObject,
  sourceFileOf,
  text,
  timestampsOf,
  timestampWarnings,
  valueDeclarationOf,
  visibilityWarnings,
  webdaTags
} from "./module/ast.ts";
import {
  actionAccessErrors,
  behaviorIdentifier,
  buildBehaviorActions,
  buildModelActions,
  buildModelAliases,
  buildModelRestrictions,
  domainAccessErrors,
  restrictErrors
} from "./module/actions.ts";
import {
  buildModelEvents,
  buildModelPrimaryKey,
  buildModelPrimaryKeySeparator,
  buildModelShared
} from "./module/shared.ts";
import { buildCapabilities, buildCommands, buildOperations, filterProblems } from "./module/services.ts";
import { processModels } from "./module/models.ts";
import {
  DEFAULT_SHARED_IMPORTS,
  MAPPED_SUFFIXES,
  SECTION_SUFFIX,
  WEBDA_MODULE_SCHEMA,
  type ModelTarget,
  type ModuleOptions,
  type ModuleResult,
  type NamingViolation,
  type ServiceEntry,
  type WebdaModuleJson
} from "./module/types.ts";

export {
  DEFAULT_SHARED_IMPORTS,
  WEBDA_MODULE_SCHEMA,
  type BehaviorEntry,
  type CommandArgDefinition,
  type CommandDefinition,
  type ModelEntry,
  type ModelTimestamps,
  type ModuleOptions,
  type ModuleRelations,
  type ModuleResult,
  type NamingViolation,
  type OperationAccess,
  type ServiceEntry,
  type SharedMethodEntry,
  type WebdaModuleJson
} from "./module/types.ts";
export { FORMER_MODEL_HOOKS, getPlural, sortObject } from "./module/ast.ts";
export {
  buildBehaviorActions,
  buildModelActions,
  buildModelAliases,
  buildModelRestrictions
} from "./module/actions.ts";
export {
  buildModelEvents,
  buildModelPrimaryKey,
  buildModelPrimaryKeySeparator,
  buildModelShared,
  type SharedOptions
} from "./module/shared.ts";
export { buildCapabilities, buildCommands, buildOperations } from "./module/services.ts";

/**
 * Find a class declaration by file and written name.
 * @param ctx - analysis context
 * @param fileName - declaring file
 * @param className - class name
 * @returns the declaration
 */
function findClass(ctx: AnalysisContext, fileName: string, className: string): ClassDeclaration | undefined {
  const sf = ctx.program.getSourceFile(fileName);
  return sf?.statements.find(
    (statement): statement is ClassDeclaration => is.isClassDeclaration(statement) && statement.name?.text === className
  );
}

/**
 * `getJSTargetFile` without extension: the output path for a project file, or
 * `node_modules/<package>/<path>` for a dependency's declaration file.
 * @param fileName - the source file
 * @param options - discovery options
 * @returns the import path
 */
function jsTarget(fileName: string, options: DiscoveryOptions): string {
  // TypeScript file names always use "/", even on Windows
  const normalized = fileName.replace(/\\/g, "/");
  if (!normalized.startsWith(options.appPath.replace(/\\/g, "/")) || normalized.includes("/node_modules/")) {
    let folder = fileName;
    let libPath = "node_modules/";
    for (;;) {
      const parent = join(folder, "..");
      if (parent === folder || parent.length <= 2) break;
      folder = parent;
      const manifest = join(folder, "package.json");
      if (!existsSync(manifest)) continue;
      const name = JSON.parse(readFileSync(manifest, "utf8")).name;
      if (name) {
        libPath += name + "/";
        break;
      }
    }
    return (libPath + relative(folder, fileName).replace(/\\/g, "/")).replace(/\.d\.ts$/, ".js").replace(/\.js$/, "");
  }
  return outputTarget(fileName, options);
}

/**
 * The `Configuration` of a service: where its parameters class is exported.
 * @param ctx - analysis context
 * @param declaration - the service class
 * @param base - parameters base type
 * @param options - discovery options
 * @returns `path:export`, or undefined when there is no parameters type
 * @throws when the parameters class is not exported
 */
function configurationOf(
  ctx: AnalysisContext,
  declaration: ClassDeclaration,
  base: string,
  options: DiscoveryOptions
): string | undefined {
  const node =
    base === "Parameters"
      ? findStaticParametersDeclaration(declaration, ctx.checker, ctx.project)
      : findParametersNode(declaration, ctx.checker, ctx.project, base);
  if (!node) return undefined;
  const type = ctx.checker.getTypeAtLocation(node);
  const target: any = valueDeclarationOf(ctx, type.getSymbol());
  if (!target) throw new Error(`Cannot find the declaration of ${text(ctx, node)}`);
  const sf = sourceFileOf(target);
  const exportName = exportedName(ctx, sf, target);
  if (!exportName) {
    throw new Error(`Cannot find exported name for ${target.name?.text}, check that the class is exported`);
  }
  return `${jsTarget(sf.fileName, options)}:${exportName}`;
}

/**
 * Metadata for runtime configuration declared through static Parameters.
 * @param ctx - analysis context
 * @param declaration - configurable class
 * @param options - module discovery options
 * @returns configuration schema and parameter export
 */
function runtimeConfigurationOf(
  ctx: AnalysisContext,
  declaration: ClassDeclaration,
  options: DiscoveryOptions
): { Schema?: any; Configuration?: string } {
  const parameters = findStaticParametersDeclaration(declaration, ctx.checker, ctx.project);
  if (!parameters) return {};
  return {
    Schema: new SchemaConverter({ project: ctx.project, checker: ctx.checker, mode: "input" }).fromNode(parameters),
    Configuration: configurationOf(ctx, declaration, "Parameters", options)
  };
}

/**
 * Generate the complete `webda.module.json` for a project.
 * @param ctx - analysis context over the project
 * @param options - roots, namespace and capabilities
 * @returns the module, naming violations and errors
 */
export function generateWebdaModule(ctx: AnalysisContext, options: ModuleOptions): ModuleResult {
  const compilerOptions: any = (ctx.program as any).getCompilerOptions?.() ?? {};
  const discovery: DiscoveryOptions = {
    appPath: options.appPath,
    rootDir: options.rootDir ?? compilerOptions.rootDir ?? join(options.appPath, "src"),
    outDir: options.outDir ?? compilerOptions.outDir ?? join(options.appPath, "lib"),
    namespace: options.namespace
  };
  const namespace = options.namespace;
  const errors: string[] = [];
  const warnings: string[] = [];

  // TypeScript 6 walks `program.getSourceFiles()` in program order; several
  // maps below keep that insertion order, so reproduce it.
  const fileOrder = new Map<string, number>();
  ctx.program.getSourceFileNames().forEach((fileName, index) => fileOrder.set(fileName, index));
  const walkOrder = (a: { fileName: string; pos: number }, b: { fileName: string; pos: number }) =>
    (fileOrder.get(a.fileName) ?? 0) - (fileOrder.get(b.fileName) ?? 0) || a.pos - b.pos;

  const classified = discoverWebdaObjects(ctx, { ...discovery, keepDuplicates: true })
    .map(object => ({ object, declaration: findClass(ctx, object.fileName, object.className) }))
    .filter((item): item is { object: DiscoveredObject; declaration: ClassDeclaration } => !!item.declaration)
    // A `@WebdaSchema` class is a top-level schema and nothing else: the
    // TypeScript 6 walk returns before classifying it.
    .filter(item => webdaTags(item.declaration).WebdaSchema === undefined)
    .sort((a, b) =>
      walkOrder(
        { fileName: a.object.fileName, pos: a.declaration.pos },
        { fileName: b.object.fileName, pos: b.declaration.pos }
      )
    );

  // Two classes can share a namespaced name. TypeScript 6 let the last class
  // in program order win silently, which registered one class while code
  // saved the other (`@webda/core` shipped two AuditEntry models). Keep that
  // choice so the module stays inspectable, but report it: the build fails.
  const slots = new Map<string, number>();
  const discovered: typeof classified = [];
  for (const item of classified) {
    const key = `${item.object.section}:${item.object.name}`;
    const slot = slots.get(key);
    if (slot === undefined) {
      slots.set(key, discovered.length);
      discovered.push(item);
    } else {
      const previous = discovered[slot].object;
      errors.push(
        `${item.object.name} is declared twice: ${previous.className} in ${previous.fileName} and ` +
          `${item.object.className} in ${item.object.fileName}; rename one`
      );
      discovered[slot] = item;
    }
  }

  // Naming guard, in walk order, one report per file — every classified
  // class counts, including a duplicate that loses its slot.
  const namingViolations: NamingViolation[] = [];
  for (const { object } of classified) {
    const expectedSuffix = SECTION_SUFFIX[object.section];
    if (!expectedSuffix) continue;
    if (MAPPED_SUFFIXES.some(suffix => object.fileName.endsWith(suffix))) continue;
    if (namingViolations.some(v => v.fileName === object.fileName)) continue;
    namingViolations.push({
      fileName: object.fileName,
      className: object.className,
      section: object.section,
      expectedSuffix
    });
  }

  const services: Record<Exclude<Section, "models">, Record<string, ServiceEntry>> = {
    beans: {},
    deployers: {},
    moddas: {}
  };
  const models: ModelTarget[] = [];
  for (const { object, declaration } of discovered) {
    if (object.section === "models") {
      const type = declaredTypeOf(ctx, declaration);
      if (type) models.push({ object, declaration, type, tags: webdaTags(declaration) });
      continue;
    }
    services[object.section][object.name] = { Import: object.importTarget, Schema: {} };
  }

  const module: WebdaModuleJson = {
    $schema: WEBDA_MODULE_SCHEMA,
    beans: sortObject(services.beans),
    deployers: sortObject(services.deployers),
    moddas: sortObject(services.moddas),
    models: sortObject(processModels(ctx, models, namespace, errors, options.appPath)),
    schemas: {},
    behaviors: {},
    capabilities: options.capabilities ?? manifestOf(options.appPath).webda?.capabilities
  };

  // The types of the attributes of the models and behaviors, to check their documentation
  const owners = new AttributeOwners();
  const onAttribute = (attribute: Node) => owners.add(attribute);

  // Schemas and Configuration — `WebdaSchemaResults.generateSchemas`.
  for (const { object, declaration } of discovered) {
    if (object.section === "models") {
      const entry = module.models[object.name];
      if (!entry) continue;
      warnings.push(...visibilityWarnings(declaration, object.fileName, true));
      warnings.push(...timestampWarnings(declaration, object.fileName));
      warnings.push(...formerHookWarnings(ctx, declaration, object.fileName));
      try {
        entry.Schemas = generateModelSchemas(declaration, {
          project: ctx.project,
          checker: ctx.checker,
          onAttribute
        }) as any;
        const dates = timestampsOf(entry.Schemas.Stored);
        if (dates.timestamps) entry.Timestamps = dates.timestamps;
        errors.push(...dates.errors.map(error => `${object.name}: ${error}`));
        // Specialize each property rather than mutating shared generic schema definitions.
        for (const link of entry.Relations.polymorphicLinks ?? []) {
          for (const schema of Object.values(entry.Schemas)) {
            const field: any = schema.properties?.[link.attribute];
            if (!field) continue;
            const dereference = (value: any): any =>
              value?.$ref?.startsWith("#/definitions/")
                ? (schema.definitions?.[decodeURIComponent(value.$ref.slice("#/definitions/".length))] ??
                  schema.definitions?.[value.$ref.slice("#/definitions/".length)] ??
                  value)
                : value;
            const array = dereference(field);
            const item = dereference(array.items);
            if (item?.properties?.model && link.models) {
              schema.properties![link.attribute] = {
                ...array,
                items: { ...item, properties: { ...item.properties, model: { type: "string", enum: link.models } } }
              };
            }
          }
        }
        Object.assign(entry, runtimeConfigurationOf(ctx, declaration, discovery));
      } catch (error) {
        errors.push(`${object.name}: ${error instanceof Error ? error.message : String(error)}`);
      }
      continue;
    }
    const entry = module[object.section][object.name];
    const base = object.section === "deployers" ? "DeployerResources" : "ServiceParameters";
    if (
      declaration.members.some(
        member => is.isMethodDeclaration(member) && (member.name as any)?.text === "loadParameters"
      )
    ) {
      warnings.push(
        `${object.fileName}: ${object.className} defines loadParameters(), which is never called. ` +
          `Declare literal defaults with @default on its parameters class and compute the others in the load() of that class`
      );
    }
    /* v8 ignore start */
    try {
      const schema = generateServiceSchema(declaration, {
        project: ctx.project,
        checker: ctx.checker,
        addOpenApi: object.section !== "deployers",
        parametersBase: object.section === "deployers" ? base : undefined,
        title: declaration.name?.text ?? object.className
      });
      if (schema) entry.Schema = schema;
    } catch (error) {
      errors.push(`${object.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
    /* v8 ignore stop */
    try {
      const configuration = configurationOf(ctx, declaration, base, discovery);
      if (configuration) entry.Configuration = configuration;
    } catch (error) {
      errors.push(`${object.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  /* v8 ignore start */
  try {
    const primaryKeys = Object.fromEntries(
      models.map(({ object, declaration }) => [object.name, buildModelPrimaryKey(ctx, declaration) ?? ["uuid"]])
    );
    Object.assign(module.schemas, generateTopLevelSchemas(ctx, { ...discovery, primaryKeys }));
  } catch (error) {
    errors.push(`schemas: ${error instanceof Error ? error.message : String(error)}`);
  }
  /* v8 ignore stop */

  // Plugins, in the TypeScript 6 order: Actions, Behaviors, Capabilities,
  // Commands, Events, PrimaryKey, Plural.
  for (const { object, declaration } of models) {
    const entry = module.models[object.name];
    if (!entry) continue;
    entry.Actions = buildModelActions(ctx, declaration);
    if (Object.keys(entry.Actions).length) entry.ActionsAccess = true;
    const shared = buildModelShared(ctx, declaration, {
      modelName: object.name,
      sharedImports: options.sharedImports ?? DEFAULT_SHARED_IMPORTS
    });
    if (Object.keys(shared.methods).length) entry.Shared = shared.methods;
    errors.push(...shared.errors);
  }
  for (const { sf, declaration } of behaviorClasses(ctx)) {
    const identifier = behaviorIdentifier(declaration, namespace)!;
    const exportName = exportedName(ctx, sf, declaration)!;
    warnings.push(...visibilityWarnings(declaration, sf.fileName, false));
    try {
      new SchemaConverter({
        project: ctx.project,
        checker: ctx.checker,
        mode: "output",
        keepServerOnly: true,
        classShape: true,
        onAttribute
      }).fromNode(declaration);
    } catch {
      // Only read for its attributes: a type without schema is an error of the models holding the behavior
    }
    try {
      const actions = buildBehaviorActions(ctx, declaration, identifier);
      module.behaviors[identifier] = {
        Identifier: identifier,
        Import: `${outputTarget(sf.fileName, discovery)}:${exportName}`,
        Actions: actions,
        ...(Object.keys(actions).length ? { ActionsAccess: true } : {}),
        ...runtimeConfigurationOf(ctx, declaration, discovery)
      };
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  errors.push(
    ...actionAccessErrors(ctx, [
      ...models.map(({ declaration }) => declaration),
      ...behaviorClasses(ctx).map(({ declaration }) => declaration)
    ]),
    ...domainAccessErrors(
      ctx,
      models.map(({ declaration }) => declaration)
    )
  );
  errors.push(...restrictErrors(ctx, module, models));
  for (const { object, declaration } of models) {
    const entry = module.models[object.name];
    if (entry) Object.assign(entry, buildModelRestrictions(ctx, declaration));
  }
  for (const { object, declaration } of discovered) {
    if (object.section !== "moddas" && object.section !== "beans") continue;
    const capabilities = buildCapabilities(ctx, declaration);
    if (capabilities.length > 0) module[object.section][object.name].capabilities = capabilities;
    const problems = filterProblems(ctx, declaration, object.fileName);
    errors.push(...problems.errors);
    warnings.push(...problems.warnings);
  }
  for (const { object, declaration } of discovered) {
    if (object.section !== "moddas" && object.section !== "beans") continue;
    const commands = buildCommands(ctx, declaration);
    if (Object.keys(commands).length > 0) module[object.section][object.name].commands = commands;
    module[object.section][object.name].operations = buildOperations(ctx, declaration);
  }
  for (const { object, declaration, tags } of models) {
    const entry = module.models[object.name];
    if (!entry) continue;
    const events = buildModelEvents(ctx, declaration);
    if (events) entry.Events = events;
    const primaryKey = buildModelPrimaryKey(ctx, declaration);
    if (primaryKey) entry.PrimaryKey = primaryKey;
    const primaryKeySeparator = buildModelPrimaryKeySeparator(ctx, declaration);
    if (primaryKeySeparator) entry.PrimaryKeySeparator = primaryKeySeparator;
    entry.Plural = tags.WebdaPlural || getPlural(object.name.split("/").pop()!);
    const aliases = buildModelAliases(declaration, namespace).filter(alias => alias !== object.name);
    if (aliases.length) entry.Aliases = aliases;
    if (((declaration as any).modifiers ?? []).some((modifier: Node) => modifier.kind === SyntaxKind.AbstractKeyword)) {
      entry.Abstract = true;
    }
  }

  errors.push(...permissionQueryErrors(ctx), ...owners.unreadVisibilityErrors(options.appPath));

  const secrets = criticalAttributesOf(ctx, [
    ...models.map(({ declaration }) => declaration),
    ...behaviorClasses(ctx).map(({ declaration }) => declaration)
  ]);
  if (Object.keys(secrets.critical).length) module.critical = secrets.critical;
  errors.push(...secrets.errors);

  // Flows: a forbidden construct fails the build, as it is a diagnostic in the editor
  const flows = compileFlows(ctx);
  if (Object.keys(flows.flows).length) module.flows = flows.flows;
  errors.push(...flows.errors.map(error => formatFlowError(ctx, error)));

  // An alias naming another model would make its rows ambiguous: the build fails instead
  for (const [name, entry] of Object.entries(module.models)) {
    for (const alias of entry.Aliases ?? []) {
      if (module.models[alias]) {
        errors.push(`${name}: @WebdaAlias ${alias} is the identifier of another model`);
      }
    }
  }

  return { module, namingViolations, errors, warnings };
}

/**
 * Exported `@WebdaBehavior` classes of the project, in walk order.
 *
 * The same filter as `searchForWebdaObjects`' `allClasses` for root files:
 * not a spec, not `@WebdaSchema`, not `@WebdaIgnore`, exported.
 * @param ctx - analysis context
 * @returns the behaviour classes
 */
function behaviorClasses(ctx: AnalysisContext): { sf: SourceFile; declaration: ClassDeclaration }[] {
  const found: { sf: SourceFile; declaration: ClassDeclaration }[] = [];
  const own = new Set(ctx.sourceFiles.map(sf => sf.fileName));
  for (const fileName of ctx.program.getSourceFileNames()) {
    if (!own.has(fileName) || fileName.endsWith(".spec.ts")) continue;
    const sf = ctx.program.getSourceFile(fileName);
    if (!sf) continue;
    for (const statement of sf.statements) {
      const tags = webdaTags(statement);
      if (tags.WebdaSchema !== undefined) continue;
      if (!is.isClassDeclaration(statement) || !statement.name) continue;
      if (tags.WebdaIgnore !== undefined) continue;
      if (!findTag(statement, "WebdaBehavior")) continue;
      if (!exportedName(ctx, sf, statement)) continue;
      found.push({ sf, declaration: statement });
    }
  }
  return found;
}

/**
 * Webda's compile-time code generation, as a TypeScript 7.1 content mapper.
 *
 * TypeScript 7 removed custom emit transformers, `ts-patch` and language-service
 * plugins. This package replaces them with the supported mechanism: a content
 * mapper process that rewrites model and service sources into ordinary
 * TypeScript before the compiler sees them, plus span maps so diagnostics,
 * hover and rename still land on the authored text.
 *
 * Two hosts share one implementation of the transform:
 *
 * - {@link WarmSession} — used by the mapper process ({@link ./server.ts}) to
 *   serve the editor and `tsc`.
 * - {@link runTwoPass} — used by `@webda/compiler` to type-check and emit.
 *
 * See `docs/contribute/TypeScript 7 Content Mappers.md` for the rationale.
 */
export { DEFAULT_COERCIONS } from "./coercions.ts";
export type { CoercionRegistry, CoercionRule } from "./coercions.ts";

export { baseNames, classesOf, isStatic, memberName, openSession, textOf, triviaOf } from "./context.ts";
export type { Session } from "./context.ts";

export { applyEdits, mergePlan } from "./plan.ts";
export type { AnalysisContext, Edit, FileEdits, GeneratedDiagnostic, Generator } from "./plan.ts";

export { accessorsGenerator } from "./generators/accessors.ts";
export type { AccessorOptions } from "./generators/accessors.ts";
export { behaviorsGenerator, BEHAVIOR_PARENT_KEY } from "./generators/behaviors.ts";
export { criticalGenerator } from "./generators/critical.ts";
export type { BehaviorOptions } from "./generators/behaviors.ts";
export { qlValidatorGenerator, WQL_CODES } from "./generators/qlvalidator.ts";
export { flowsGenerator } from "./generators/flows.ts";
export { compileFlows, formatFlowError } from "./flows/compile.ts";
export type { FlowCompileError, FlowCompileResult } from "./flows/compile.ts";
export { FLOW_ERROR } from "./flows/types.ts";
export type { CompiledFlow, FlowCron, OperationTarget } from "./flows/types.ts";
export type { QlValidatorOptions } from "./generators/qlvalidator.ts";

export { buildMappedText, SpanMapKind } from "./spans.ts";
export type { MappedText, SpanMapping } from "./spans.ts";

export {
  backfillModelRelations,
  buildModelMetadata,
  buildRelations,
  discoverWebdaObjects,
  reflectAttributes
} from "./module-discovery.ts";
export { DELETE_POLICIES } from "./relations.ts";
export type { DeletePolicy, RelationDependent } from "./relations.ts";
export type {
  DiscoveredObject,
  DiscoveryOptions,
  ModelMetadata,
  ModelRelations,
  ReflectedAttribute,
  Section
} from "./module-discovery.ts";

export { FORMER_MODEL_HOOKS, generateWebdaModule } from "./module.ts";
export type { ModuleOptions, ModuleResult, WebdaModuleJson } from "./module.ts";
export { WarmSession } from "./session.ts";
export type { TransformOutcome, TransformTiming, WarmSessionOptions } from "./session.ts";

export { defaultGenerators } from "./defaults.ts";
export type { DefaultGeneratorOptions } from "./defaults.ts";
export { runTwoPass } from "./twopass.ts";
export type { TwoPassOptions, TwoPassResult } from "./twopass.ts";

export { DEFAULT_TEMPLATE_KEYWORD } from "./schema/annotations.ts";
export { SchemaConverter, SECRET_KEYWORD } from "./schema/converter.ts";
export type { BufferStrategy, ConverterOptions, SchemaMode } from "./schema/converter.ts";
export { generateActionInput, generateActionOutput, normalizeDefinitions } from "./schema/action.ts";
export type { ActionSchemaOptions } from "./schema/action.ts";
export { generateModelSchemas } from "./schema/model.ts";
export type { ModelSchemaOptions, ModelSchemas } from "./schema/model.ts";
export { generateTopLevelSchemas, namespaceOf } from "./schema/project.ts";
export type { TopLevelSchemaOptions } from "./schema/project.ts";
export { findParametersNode, generateServiceSchema, literalDefaultOf, templatedDefaultOf } from "./schema/service.ts";
export type { ServiceSchemaOptions } from "./schema/service.ts";
export { SchemaConversionError } from "./schema/types.ts";
export type { JSONSchema7 } from "./schema/types.ts";

export {
  findGoFunctionFileOffset,
  findTextSectionFileOffset,
  findTscBinary,
  HAS_RESERVED_EXTENSION_SYMBOL,
  IS_PACKAGE_ALLOWED_SYMBOL,
  patchTsc
} from "./patch-tsc.ts";
export type { PatchTscOptions, PatchTscResult } from "./patch-tsc.ts";

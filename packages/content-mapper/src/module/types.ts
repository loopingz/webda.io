import type { CompiledFlow } from "../flows/types.ts";
import type { DeletePolicy, RelationDependent } from "../relations.ts";
import type { JSONSchema7 } from "../schema/types.ts";
import type { ClassDeclaration } from "typescript/ast";
import type { Type } from "typescript/sync";
import type { DiscoveredObject, ReflectedAttribute } from "../module-discovery.ts";

/** Value of `$schema` in every generated module. */
export const WEBDA_MODULE_SCHEMA = "https://webda.io/schemas/webda.module.v4.json";

/** One `@Command` argument. */
export interface CommandArgDefinition {
  /**
   * Type
   */
  type: "string" | "number" | "boolean";
  /**
   * Whether required is enabled
   */
  required?: boolean;
  /**
   * Default
   */
  default?: string | number | boolean;
  /**
   * Alias
   */
  alias?: string;
  /**
   * Description
   */
  description?: string;
  /**
   * Deprecated
   */
  deprecated?: string;
}

/** One `@Command` / `@BuildCommand`. */
export interface CommandDefinition {
  /**
   * Description
   */
  description: string;
  /**
   * Method
   */
  method: string;
  /**
   * Args
   */
  args: Record<string, CommandArgDefinition>;
  /**
   * Requires
   */
  requires?: string[];
  /**
   * Phase
   */
  phase?: "application" | "packaging" | "resolved" | "initialized" | "repair";
  /**
   * Run the Core in debug mode for this command
   */
  debug?: boolean;
}

/** Who may reach an operation of a service, and through which transports: the options of its decorator. */
export interface OperationAccess {
  /** Permission query */
  permission?: string;
  /** Kept out of every transport: only written when true */
  hidden?: true;
  /** Second factor freshness */
  maxMfaAge?: number | string;
  /** Feature flag gating the operation */
  featureFlag?: string | true;
  /** Kept out of the REST transport */
  rest?: false;
  /** Kept out of the GraphQL transport */
  graphql?: false;
  /** Kept out of the gRPC transport */
  grpc?: false;
  /** Kept out of the MCP transport */
  mcp?: false;
  /** Options with a value only known at runtime: the access rules are not complete */
  unreadable?: string[];
}

/** A modda, bean or deployer entry. */
export interface ServiceEntry {
  /**
   * Import
   */
  Import: string;
  /**
   * Schema
   */
  Schema: JSONSchema7;
  /**
   * Configuration
   */
  Configuration?: string;
  /**
   * Capabilities
   */
  capabilities?: string[];
  /**
   * Commands
   */
  commands?: Record<string, CommandDefinition>;
  /**
   * Access rules of the operations, by method name: always there for a modda or a bean, empty without operation
   */
  operations?: Record<string, OperationAccess>;
}

/** Relations recorded for a model, in TypeScript 6 insertion order. */
export interface ModuleRelations {
  /** `onDelete`: policy applied to this model when the parent is deleted, `CASCADE` by default. */
  parent?: { attribute: string; model?: string; onDelete?: DeletePolicy };
  /** `onDelete` is omitted for the default `NONE`; `ownership` marks a `Contains`. */
  links?: { attribute: string; model?: string; type: string; onDelete?: DeletePolicy; ownership?: "CONTAINS" }[];
  /** Polymorphic references, optionally constrained to exact model identifiers. */
  polymorphicLinks?: { attribute: string; models?: string[] }[];
  /**
   * Queries
   */
  queries?: { attribute: string; model?: string; targetAttribute?: string }[];
  /**
   * Maps
   */
  maps?: {
    attribute: string;
    cascadeDelete: boolean;
    model?: string;
    targetLink: string;
    targetAttributes: string[];
  }[];
  /**
   * Behaviors
   */
  behaviors?: { attribute: string; behavior: string }[];
  /** Attributes tagged `@Index` / `@Unique`, those sharing a `name` forming one composite index. */
  indexes?: { attribute: string; unique?: boolean; name?: string }[];
  /** Models declaring this model as their parent. */
  children?: string[];
  /** Relations of other models targeting this model, with a policy other than `NONE`. */
  dependents?: RelationDependent[];
}

/** A model entry. */
export interface ModelEntry {
  /**
   * Plural
   */
  Plural: string;
  /**
   * Import
   */
  Import: string;
  /**
   * Relations
   */
  Relations: ModuleRelations;
  /**
   * Ancestors
   */
  Ancestors: string[];
  /**
   * Subclasses
   */
  Subclasses: string[];
  /**
   * Reflection
   */
  Reflection: Record<string, ReflectedAttribute>;
  /**
   * Schemas
   */
  Schemas: Record<string, JSONSchema7>;
  /**
   * Actions
   */
  Actions: Record<string, Record<string, unknown>>;
  /**
   * The access options of the actions are recorded, absent without action
   */
  ActionsAccess?: true;
  /** Operations `@Restrict` keeps out of the domain, `true` for all: only when the model or an ancestor has some. */
  Restrict?: true | string[];
  /**
   * `Restrict` holds all the restrictions of the model, those of its other ancestors are discarded: the class or an
   * ancestor of the project has `@Restrict.replace`. A reader that ignores it adds the lists, which restricts more.
   */
  RestrictReplace?: true;
  /** The class is `abstract`: the domain does not create objects of it. */
  Abstract?: true;
  /** `@Shared()` methods, only when the model declares some. */
  Shared?: Record<string, SharedMethodEntry>;
  /**
   * Events
   */
  Events: string[];
  /**
   * Primary key
   */
  PrimaryKey: string[];
  /**
   * Primary key separator
   */
  PrimaryKeySeparator?: string;
  /**
   * Identifier
   */
  Identifier: string;
  /**
   * Aliases
   */
  Aliases?: string[];
  /**
   * The attributes Webda sets on a write: the one tagged `@createdAt` on creation, the one tagged `@updatedAt`
   * on every write. Only when the model, or an ancestor, tags one.
   */
  Timestamps?: ModelTimestamps;
}

/** The date attributes of a model that Webda maintains. */
export interface ModelTimestamps {
  /** Attribute tagged `@createdAt` */
  createdAt?: string;
  /** Attribute tagged `@updatedAt` */
  updatedAt?: string;
}

/** A model method shared with the frontend SDK. */
export interface SharedMethodEntry {
  /** Static method. */
  static?: boolean;
  /** The method declaration, decorators removed, type annotations kept. */
  source: string;
  /** Identifiers used from the allowlisted modules, by module specifier. */
  imports?: Record<string, string[]>;
}

/** Modules a `@Shared` method may import from when the application sets no `sharedImports`. */
export const DEFAULT_SHARED_IMPORTS = ["@webda/utils", "@webda/ql"];

/** A behaviour entry. */
export interface BehaviorEntry {
  /**
   * Identifier
   */
  Identifier: string;
  /**
   * Import
   */
  Import: string;
  /**
   * Actions
   */
  Actions: Record<string, Record<string, unknown>>;
  /**
   * The access options of the actions are recorded, absent without action
   */
  ActionsAccess?: true;
}

/** `webda.module.json`. */
export interface WebdaModuleJson {
  /**
   * $schema
   */
  $schema: string;
  /**
   * Beans
   */
  beans: Record<string, ServiceEntry>;
  /**
   * Deployers
   */
  deployers: Record<string, ServiceEntry>;
  /**
   * Moddas
   */
  moddas: Record<string, ServiceEntry>;
  /**
   * Models
   */
  models: Record<string, ModelEntry>;
  /**
   * Schemas
   */
  schemas: Record<string, JSONSchema7>;
  /**
   * Behaviors
   */
  behaviors: Record<string, BehaviorEntry>;
  /**
   * Capabilities
   */
  capabilities?: Record<string, string>;
  /**
   * Flows compiled from the `.flow.ts` files, by flow id (`<Class>.<Method>`): present only when there is one
   */
  flows?: Record<string, CompiledFlow>;
  /**
   * The `@critical` attributes of the models and behaviors, with the classes declaring each: present only when there
   * is one. The `no-critical-read` rule of `@webda/eslint-plugin` reads it.
   */
  critical?: Record<string, string[]>;
}

/** A Webda class declared in a file that does not follow the naming convention. */
export interface NamingViolation {
  /** Absolute path of the offending source file. */
  fileName: string;
  /** Class that triggered the requirement. */
  className: string;
  /** Section it was classified into. */
  section: string;
  /** Suffix the file is required to carry. */
  expectedSuffix: string;
}

/** Options for {@link generateWebdaModule}. */
export interface ModuleOptions {
  /** Application root. */
  appPath: string;
  /** Source root; defaults to the tsconfig `rootDir`, else `<appPath>/src`. */
  rootDir?: string;
  /** Output root; defaults to the tsconfig `outDir`, else `<appPath>/lib`. */
  outDir?: string;
  /** Namespace prefix applied to unqualified names. */
  namespace?: string;
  /**
   * Top-level `capabilities`. Defaults to `webda.capabilities` from the
   * application's `package.json`.
   */
  capabilities?: Record<string, string>;
  /**
   * Modules a `@Shared` model method may import from; {@link DEFAULT_SHARED_IMPORTS}
   * by default.
   */
  sharedImports?: string[];
}

/** What {@link generateWebdaModule} returns. */
export interface ModuleResult {
  /** The module, ready to serialise. */
  module: WebdaModuleJson;
  /** Files the content mapper cannot claim; the caller decides how loud to be. */
  namingViolations: NamingViolation[];
  /**
   * Problems the TypeScript 6 generator would have thrown on — an unresolved
   * parent or query model, an unconvertible schema. Reported rather than
   * thrown so the rest of the module is still inspectable.
   */
  errors: string[];
  /**
   * Problems that do not prevent the build: a service defining a
   * `loadParameters()` nothing calls, a `_` or `__` attribute of a model
   * without `@readOnly` or `@serverOnly`. The caller logs them.
   */
  warnings: string[];
}

/** Suffixes the content mapper is registered for. */
export const MAPPED_SUFFIXES = [".model.ts", ".service.ts", ".flow.ts", ".model.wts", ".service.wts", ".flow.wts"];

/** Suffix suggested for a section when a file has none of {@link MAPPED_SUFFIXES}. */
export const SECTION_SUFFIX: Record<string, string> = {
  models: ".model.ts",
  moddas: ".service.ts",
  beans: ".service.ts",
  deployers: ".service.ts"
};

/**
 * A discovered model class together with its resolved TypeScript type and JSDoc tags.
 */
export interface ModelTarget {
  /** Discovered metadata object */
  object: DiscoveredObject;
  /** Class declaration AST node */
  declaration: ClassDeclaration;
  /** Declared TypeScript type */
  type: Type;
  /** Parsed `@Webda*` JSDoc tags */
  tags: Record<string, string>;
}

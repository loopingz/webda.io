import { createMethodDecorator, createPropertyDecorator } from "@webda/decorators";
import { truncate } from "fs/promises";
import { recordAction } from "./actionaccess.js";
import type { GraphQLParameters, GrpcParameters, McpParameters } from "../core/icore.js";

/**
 * Options accepted by `@Action()` and `@Operation()`.
 *
 * The compiler scans for these decorators by name to populate model and
 * Behavior metadata. The runtime decorator itself is a no-op pass-through —
 * its only job is to make `@Action()` a valid runtime call so the source
 * compiles. All actual action wiring is metadata-driven (see
 * `compiler/src/metadata/actions.ts` and `metadata/behaviors.ts`).
 */
export interface ActionOptions {
  /** Override the registered action name (defaults to the method name). */
  name?: string;
  /** OpenAPI overrides for the registered route. */
  openapi?: any;
  /** HTTP methods accepted by the action; defaults to `["PUT"]`. */
  methods?: string[];
  /** Mark the action as global (class-level) rather than instance-level. */
  global?: boolean;
  /**
   * REST URI template and HTTP verb. Instance actions implicitly include the model primary key.
   *
   *   - `route: "."` ⇒ `/<plural>/{uuid}/<attribute>` (no extra segment)
   *   - `route: "url"` ⇒ `/<plural>/{uuid}/<attribute>/url`
   *   - `route: "{hash}"` ⇒ `/<plural>/{uuid}/<attribute>/{hash}`
   *
   * `method` overrides the HTTP verb; defaults to `"PUT"` when omitted. `false` leaves the action out of the REST
   * transport.
   */
  rest?:
    | false
    | {
        /** URI template relative to the model collection (or behavior attribute). */
        path?: string;
        /** Use the whole JSON body as this method parameter. */
        body?: string;
        route?: string;
        method?: string;
      };
  /** GraphQL transport hints, `false` to leave the action out of it. */
  graphql?: GraphQLParameters["graphql"];
  /** gRPC transport hints, `false` to leave the action out of it. */
  grpc?: GrpcParameters["grpc"];
  /** MCP transport hints, `false` to leave the action out of it. */
  mcp?: McpParameters["mcp"];
  /** Keep the action out of every transport: only the code of the application calls it. */
  hidden?: boolean;
  /** Permission query on the session, checked before the `canAct` of the model: both must allow the call. */
  permission?: string;
  /** Free-form description forwarded into operation metadata. */
  description?: string;
  /** Free-form summary forwarded into operation metadata. */
  summary?: string;
  /**
   * Require the second factor to be verified within this duration (Duration syntax: `600`, `"10m"`), see
   * `OperationDefinition.maxMfaAge`. Read by the compiler: use a string or number literal
   */
  maxMfaAge?: number | string;
  /**
   * Feature flag gating the operation. When the flag is off for the caller
   * the operation answers NotFound and is left out of listings.
   * `true` uses the operation id as flag name.
   */
  featureFlag?: string | true;
}

/**
 * Marker decorator used to expose a method as a model or Behavior action.
 *
 * The body is intentionally empty. The compiler discovers `@Action`-decorated
 * methods by inspecting the AST during module generation, then writes the
 * action metadata into `webda.module.json`. At runtime the decorator
 * returns the method untouched, and records its options: the `DomainService`
 * compares the access ones with the module, which may be older.
 *
 * Both `@Action` (no parens) and `@Action({...})` are supported.
 */
export const Action = createMethodDecorator((value: any, context: any, options?: ActionOptions) => {
  recordAction(context, options);
  return value;
});

/**
 * Marker decorator for a model method shared with the frontend SDK (`@webda/sdk`)
 *
 * The runtime decorator is a no-op; the compiler copies the method's source into `ModelMetadata.Shared` and the SDK
 * generator inlines it into the generated model class, so the method runs identically on both sides. The compiler
 * enforces that the body is pure: it may only use its parameters, `this.<attribute>`, `this.<other @Shared method>`,
 * `<Model>.<static @Shared method>`, the standard globals (`Date`, `Math`, `JSON`, `Array`...) and identifiers imported
 * from the allowlisted modules (`sharedImports`, `@webda/utils` and `@webda/ql` by default). Anything else fails the
 * build.
 *
 * ```ts
 * @Shared()
 * isOverdue(now: Date = new Date()): boolean {
 *   return this.status === "open" && this.due < now;
 * }
 * ```
 */
export const Shared = createMethodDecorator((value: any, _context: any) => value);

/* v8 ignore start */
/**
 * Some simple annotations that can be used to add some behavior to attributes
 */
export const Masked = createPropertyDecorator((value: any, context, mask: string) => {
  if (context.kind === "field") {
    context.addInitializer(function maskedInit(this: any) {
      const descriptor = Object.getOwnPropertyDescriptor(this, context.name) || {};
      Object.defineProperty(this, context.name, {
        ...descriptor,

        /**
         * Perform masked get
         * @returns the result
         */
        get: function maskedGet() {
          return this[`__${context.name}`];
        },

        /**
         * Perform masked set
         * @param value - the value
         */
        set: function maskedSet(value) {
          value = value.padEnd(mask.length, "?");
          for (let i = 0; i < mask.length; i++) {
            if (mask[i] === "X") {
              value = value.substring(0, i) + "X" + value.substring(i + 1);
            }
          }
          if (truncate) {
            value = value.substring(0, mask.length);
          }
          this[`__${context.name}`] = value;
        }
      });
    });
  }
});

/**
 * Placeholder that only prefixes the value with "ENCRYPTED:": it does NOT encrypt anything
 * @deprecated use the {@link EncryptedField} behavior (`field: EncryptedField<T>`), encrypted with the CryptoService
 */
export const Encrypted = createPropertyDecorator((value: any, context) => {
  if (context.kind === "field") {
    context.addInitializer(function encryptedInit(this: any) {
      const descriptor = Object.getOwnPropertyDescriptor(this, context.name) || {};
      Object.defineProperty(this, context.name, {
        ...descriptor,

        /**
         * Perform encrypted get
         * @returns the result
         */
        get: function encryptedGet() {
          const val = this[`__${context.name}`];
          if (val && val.startsWith("ENCRYPTED:")) {
            return val.substring("ENCRYPTED:".length);
          }
          return val;
        },

        /**
         * Perform encrypted set
         * @param value - the value
         */
        set: function encryptedSet(value) {
          this[`__${context.name}`] = "ENCRYPTED:" + value;
        }
      });
    });
  }
});
/* v8 ignore stop */

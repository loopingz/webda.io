import { createMethodDecorator } from "@webda/decorators";

/**
 * Lifecycle phase at which a command runs, see {@link CommandOptions.phase}
 */
export type CommandPhase = "application" | "packaging" | "resolved" | "initialized" | "repair";

/**
 * Options for the @Command decorator
 *
 * @example
 * ```typescript
 * @Command("serve", { description: "Start the HTTP server" })
 * async serve(port: number = 18080): Promise<void> { ... }
 * ```
 */
export interface CommandOptions {
  /**
   * Human-readable description of the command, displayed in `--help` output
   * and shell tab completion
   */
  description: string;
  /**
   * Capabilities required by this command.
   * Each string names a capability that must be provided by a configured service.
   * If not configured, the CLI auto-injects the default provider from the
   * capabilities map in webda.module.json.
   */
  requires?: string[];
  /**
   * Lifecycle phase at which this command runs.
   * - `"initialized"` (default): runs after `Core.init()` — full runtime including service.init() (DB, network).
   * - `"resolved"`: runs after `Core.resolve()` only — services are constructed and resolve()d but init() is skipped.
   *   Use for build-time codegen hooks that shouldn't touch the network.
   * - `"application"`: runs with the loaded application only — no Core, no service, the configuration is not
   *   decrypted. The method must be static. Use for tooling on the configuration files, like `webda config encrypt`.
   * - `"packaging"`: like `"resolved"`, without bootstrapping the configuration service. Use for the commands
   *   building an artifact of the application (`package`, `container build`): the configuration sources are runtime
   *   ones (a Kubernetes secret mounted in the pod), the artifact packages the deployment as configured.
   * - `"repair"`: like `"initialized"`, but the rules that name no operation are logged instead of stopping the start.
   *   Use for the commands correcting them in a store.
   */
  phase?: CommandPhase;
  /**
   * Run the Core in debug mode for this command: `useCore().isDebug()` returns true, so services enable their
   * development defaults (OpenAPI and GraphiQL exposed, templates reloaded on every render).
   *
   * The CLI decides it when it creates the Core, from the command run: it cannot be changed afterwards.
   */
  debug?: boolean;
}

/**
 * Declare a CLI command on a service method.
 *
 * The method parameters define the CLI arguments automatically:
 * - Parameter name becomes the `--flag` name (e.g., `port` → `--port`)
 * - TypeScript type annotation determines the flag type (`string`, `number`, `boolean`)
 * - Default value from the method signature becomes the flag default
 * - JSDoc `@alias` on parameter provides a single-character shorthand (e.g., `-p`)
 * - JSDoc `@description` on parameter provides help text for the flag
 * - JSDoc `@deprecated` on parameter marks the flag as deprecated
 *
 * A handler returning a number sets the process exit code (the highest one when
 * several services run the command); any other result exits with `0`. Log counts
 * rather than returning them.
 *
 * Multiple services can declare the same command name — they all run in
 * dependency-graph order. Use `--service=ServiceName` to filter at invocation.
 * The CLI accepts the union of their parameters and calls every handler with the
 * same positional values, in the merged order: declare shared parameters in the
 * same order and type (a warning is logged otherwise).
 *
 * A subclass inherits the commands of its parent class. Redeclaring the command
 * on a subclass adds a provider, it does not replace the parent's: the application
 * selects the providers with the `webda.cli` section of its package.json —
 * `"exclude": ["Webda/HttpServer:serve"]` lets a `RunnerHttpServer extends HttpServer`
 * serve alone, with its own parameters.
 *
 * Subcommands use space-separated names. The service owns its subtree:
 * `@Command("aws s3")` handles everything under `webda aws s3`.
 *
 * @param name - Command name, space-separated for subcommands (e.g., `"serve"`, `"aws s3"`)
 * @param options - Command options including description
 *
 * @example Simple command
 * ```typescript
 * class HttpServer extends Service {
 *   @Command("serve", { description: "Start the HTTP server" })
 *   async serve(
 *     /&ast;&ast; @alias b @description Bind address &ast;/
 *     bind: string = "127.0.0.1",
 *     /&ast;&ast; @alias p @description Port to listen on &ast;/
 *     port: number = 18080
 *   ): Promise<void> { ... }
 * }
 * // Usage: webda serve --port 3000 --bind 0.0.0.0
 * // Usage: webda serve -p 3000 -b 0.0.0.0
 * ```
 *
 * @example Subcommand
 * ```typescript
 * class S3Service extends Service {
 *   @Command("aws s3", { description: "Manage S3 buckets" })
 *   async s3(bucket?: string): Promise<void> { ... }
 * }
 * // Usage: webda aws s3 --bucket my-bucket
 * ```
 *
 * @example Composable command (multiple services)
 * ```typescript
 * class PostgresMigrator extends Service {
 *   @Command("migrate", { description: "Run PostgreSQL migrations" })
 *   async migrate(dryRun: boolean = false): Promise<void> { ... }
 * }
 * class MongoMigrator extends Service {
 *   @Command("migrate", { description: "Run MongoDB migrations" })
 *   async migrate(dryRun: boolean = false): Promise<void> { ... }
 * }
 * // webda migrate              → runs both
 * // webda migrate --service=PostgresMigrator  → runs only PostgreSQL
 * ```
 */
export const Command = createMethodDecorator(
  (value: any, context: ClassMethodDecoratorContext, name: string, options: CommandOptions = { description: "" }) => {
    context.metadata["webda.commands"] ??= [];
    (context.metadata["webda.commands"] as any[]).push({
      name,
      description: options.description,
      method: context.name,
      requires: options.requires,
      phase: options.phase,
      debug: options.debug
    });
  }
);

/**
 * Sugar for `@Command("build", { phase: "resolved", ...options })`.
 *
 * Marks a service method as a build-time hook. The method is invoked during
 * `webda build` after `Core.resolve()` completes; `service.init()` is NOT
 * called, so the method must not depend on DB/network connections.
 *
 * The compiler (`@webda/compiler`) emits a `build` command entry into
 * `webda.module.json` when it sees this decorator; `webdac build` then
 * auto-invokes `webda build` if any configured service declares it.
 *
 * @param options - Same options as `@Command`, minus `phase` (fixed to `"resolved"`).
 * @returns A method decorator that registers the method as a `build` command with `phase: "resolved"`.
 *
 * @example
 * ```typescript
 * class GrpcService extends Service {
 *   @BuildCommand({ description: "Generate proto", requires: ["rest-domain"] })
 *   async build() {
 *     writeFileSync(this.parameters.protoFile, generateProto(...));
 *   }
 * }
 * ```
 */
export function BuildCommand(options: Omit<CommandOptions, "phase"> = { description: "" }) {
  return Command("build", { ...options, phase: "resolved" });
}

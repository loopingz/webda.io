import { Core } from "../core/core.js";
import type { Application } from "../application/application.js";
import { executeServiceCommand, type ServiceCommandInfo } from "../services/servicecommands.js";
import type { CommandPhase } from "../services/command.js";

/**
 * Decide which Core lifecycle phase a CLI command should run at, based on the
 * phases declared by every service that provides the command.
 *
 * Rule:
 * - All declared phases `"application"` → no Core, see {@link executeApplicationCommand}.
 * - All declared phases `"resolved"` → run `Core.resolve()` only (no service.init()).
 * - All declared phases `"packaging"` → run `Core.resolve()` only, without the configuration service bootstrap.
 * - All `undefined` or `"initialized"` → run `Core.init()` (full initialization).
 * - All `"repair"` → run `Core.init()`, the rules that name no operation are logged, see {@link createCoreForCommand}.
 * - Mixed → throw with an error naming the command and conflicting phases.
 * - Empty array → `"initialized"` (no providers = safest fallback).
 *
 * `undefined` in the input is treated as `"initialized"` (a service declaring no
 * phase means "no opinion — use the default, full init").
 * @param phases - per-provider phase declarations collected by `collectServiceCommands`.
 * @param cmdName - name of the command, included in the mixed-phase error for diagnosability.
 * @returns the lifecycle phase Core should run at for this command.
 */
export function selectPhase(phases: Array<CommandPhase | undefined>, cmdName: string = "<unknown>"): CommandPhase {
  if (phases.length === 0) return "initialized";
  const normalized = phases.map(p => p ?? "initialized");
  const unique = new Set(normalized);
  if (unique.size === 1) {
    return normalized[0];
  }
  throw new Error(
    `Command '${cmdName}' has inconsistent phases across services: ${[...unique].join(", ")}. ` +
      `All services declaring a command must agree on phase.`
  );
}

/**
 * Create the Core running a command
 *
 * It runs in debug mode for a command declaring `debug: true` (`webda debug`) or with the `--devMode` option
 * (`webda serve --devMode`). The mode is fixed for the life of the Core: nothing in the configuration or the
 * services can turn it on. So is the repair mode, for a command of the `"repair"` phase.
 * @param app - the loaded application
 * @param cmdInfo - merged command info from `collectServiceCommands`
 * @param args - the parsed CLI arguments
 * @param args.devMode - `--devMode`: run in debug mode
 * @returns the new Core, not yet resolved or initialized
 */
export function createCoreForCommand(
  app: Application,
  cmdInfo: Pick<ServiceCommandInfo, "debug"> & Partial<Pick<ServiceCommandInfo, "phases">>,
  args: { devMode?: unknown } = {}
): Core {
  return new Core(app, {
    debug: cmdInfo.debug === true || args.devMode === true,
    repair: cmdInfo.phases?.includes("repair")
  });
}

/**
 * Boot a Core instance up to the phase required by the given command. Shared
 * entry point for every cli.ts site that dispatches a `@Command`.
 * @param core - a freshly-constructed `Core` instance (not yet resolved or initialized).
 * @param cmdName - name of the command being dispatched.
 * @param cmdInfo - merged command info from `collectServiceCommands`.
 */
export async function bootCoreForCommand(core: Core, cmdName: string, cmdInfo: ServiceCommandInfo): Promise<void> {
  const phase = selectPhase(cmdInfo.phases, cmdName);
  if (phase === "application") {
    throw new Error(`Command '${cmdName}' runs without Core, use executeApplicationCommand`);
  }
  if (phase === "resolved") {
    // A source can be absent where the application is built (a file ignored by git), the other commands need it
    await core.resolve(cmdName === "build" ? { configurationSources: "optional" } : {});
  } else if (phase === "packaging") {
    // The configuration sources are the runtime ones (e.g. a secret mounted in the pod): not read to build
    await core.resolve({ configurationSources: false });
  } else {
    await core.init();
  }
}

/**
 * Run a command declared with the `"application"` phase
 *
 * Its static methods are called on the service classes with the loaded application only: no Core is
 * created, the configuration is not decrypted and its configuration sources are not loaded.
 *
 * @param app - the loaded application, with its deployment applied
 * @param cmdName - name of the command
 * @param cmdInfo - merged command info from `collectServiceCommands`
 * @param args - the parsed CLI arguments
 * @param serviceFilter - restrict to these services
 * @returns the exit code
 */
export async function executeApplicationCommand(
  app: Pick<Application, "getModda">,
  cmdName: string,
  cmdInfo: ServiceCommandInfo,
  args: Record<string, any>,
  serviceFilter?: string[]
): Promise<number> {
  const classes: Record<string, any> = {};
  for (const svc of cmdInfo.services) {
    classes[svc.name] = app.getModda(svc.type);
  }
  return executeServiceCommand(cmdName, cmdInfo, args, classes, serviceFilter);
}

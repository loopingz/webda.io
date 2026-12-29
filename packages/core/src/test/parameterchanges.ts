import * as assert from "assert";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import { Parameters } from "../application/parameters.js";
import { useCore } from "../core/hooks.js";

/**
 * Names of the parameters that a running service read while it started, without a `parameters.with()` callback to
 * follow them: their change is applied with a warning
 *
 * A package compares the result with the list it expects: a parameter that a service starts to read in its
 * constructor, its `resolve()` or its `init()` has to be read in a `parameters.with()` callback, or to be listed.
 * @param name - the name of the service in the running application
 * @returns the names, sorted
 */
export function getStartReads(name: string): string[] {
  const service = useCore().getServices()[name];
  assert.ok(service, `${name} is not a service of the application`);
  return Parameters.getStartReads(service.parameters).sort();
}

/**
 * Change the configuration of the running application, as a configuration service does
 *
 * The values are added to the configuration the application started with: the ones of a former call are forgotten, and
 * `changeParameters({})` gives every service its first parameters back.
 * @param services - the new parameters, by service name
 * @returns the warnings and the errors logged, each one with its level, once the change is applied
 */
export async function changeParameters(services: Record<string, any>): Promise<string[]> {
  const logger = new MemoryLogger(useWorkerOutput(), "WARN");
  try {
    await useCore().updateConfiguration({ services });
    return logger.getLogs().map(({ log }) => `${log!.level} ${log!.args.join(" ")}`);
  } finally {
    logger.close();
  }
}

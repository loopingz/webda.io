import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Core } from "../core/core.js";
import type { OperationContext } from "../contexts/operationcontext.js";
import { useInstanceStorage } from "../core/instancestorage.js";
import { useContext } from "../contexts/execution.js";

/**
 * Find the service of an operation among the ones a test gives to a Core it does not start
 * @param services - the services, by name
 * @param serviceName - the first part of the operation id
 * @returns its name and the service, undefined when there is none
 */
function findFixtureService(services: Record<string, any>, serviceName: string): [string, any] | undefined {
  if (services[serviceName]) return [serviceName, services[serviceName]];
  return Object.entries(services).find(
    ([name, service]) => service?.constructor?.name === serviceName || name.endsWith(`/${serviceName}`)
  );
}

/**
 * Register the operations of the `.webda/operations.json` a test wrote, for a Core whose `init()` is mocked: its
 * services are plain objects, and nothing registered their operations
 *
 * An operation `Service.Method` calls `method` of the service with the parameters and the input of the call as
 * positional arguments, in dry mode too. An operation whose service or method does not exist is not registered.
 * @param core - the Core the command line created
 */
export function registerFixtureOperations(core: Core): void {
  const file = join((core as any).application.getPath(), ".webda", "operations.json");
  if (!existsSync(file)) return;
  const services: Record<string, any> = core.getServices();
  for (const id of Object.keys(JSON.parse(readFileSync(file, "utf-8")).operations ?? {})) {
    const dot = id.indexOf(".");
    const methodName = dot >= 0 ? id.substring(dot + 1, dot + 2).toLowerCase() + id.substring(dot + 2) : id;
    const found = findFixtureService(services, dot >= 0 ? id.substring(0, dot) : id);
    if (!found || typeof found[1][methodName] !== "function") continue;
    const [name, service] = found;
    const dispatcher = {
      /**
       * Call the method of the fixture with positional arguments
       * @returns what the method returns
       */
      call: async () => {
        const context = useContext<OperationContext>();
        return service[methodName](...Object.values({ ...context.getParameters(), ...(await context.getInput()) }));
      }
    };
    (core as any).services[`${name}#${id}`] = dispatcher;
    (useInstanceStorage().operations ??= {})[id] = {
      id,
      service: `${name}#${id}`,
      method: "call",
      input: "void",
      output: "void",
      dryRun: "delegate"
    } as any;
  }
}

/**
 * In place of `Core.init()` in a command line test: the Core is not started, the operations of the fixture are
 * registered
 * @param this - the Core
 * @returns the Core
 */
export async function initWithFixtureOperations(this: Core): Promise<any> {
  registerFixtureOperations(this);
  return this;
}

import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import type { TestApplication } from "@webda/core/lib/test/objects.js";
import { AsyncAction, AsyncOperationAction, AsyncWebdaAction, getJobSignature } from "../src/asyncaction.model.js";
import { AsyncJobService, AsyncJobServiceParameters } from "../src/services/asyncjobservice.service.js";
import { EventService, EventServiceParameters } from "../src/services/asyncevents.service.js";
import { LocalRunner, LocalRunnerParameters } from "../src/services/localrunner.service.js";
import { ServiceRunner, ServiceRunnerParameters } from "../src/services/servicerunner.service.js";

let lastJobTime = 0;

/**
 * Headers a job runner sends with a request, signed with the secret of the job
 *
 * @param action - the job, or its identifier and secret
 * @param action.uuid - the identifier of the job
 * @param action.__secretKey - the secret of the job
 * @param body - the body of the request, an object is serialized as JSON
 * @param purpose - what the request does
 * @param time - the time of the request, a later one than the previous call by default
 * @returns the three job headers
 */
export function jobHeaders(
  action: { uuid: string; __secretKey: string },
  body?: any,
  purpose: string = "status",
  time?: string
): { "X-Job-Id": string; "X-Job-Time": string; "X-Job-Hash": string } {
  if (time === undefined) {
    lastJobTime = Math.max(Date.now(), lastJobTime + 1);
    time = lastJobTime.toString();
  }
  const content =
    body === undefined ? "" : typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  return {
    "X-Job-Id": action.uuid,
    "X-Job-Time": time,
    "X-Job-Hash": getJobSignature(action.__secretKey, action.uuid, purpose, time, content)
  };
}

/**
 * Base test registering the async models and services from sources
 */
export class AsyncTest extends WebdaApplicationTest {
  /**
   * Use the sources classes with the compiled metadata
   * @param app - the test application
   */
  async tweakApp(app: TestApplication) {
    await super.tweakApp(app);
    for (const [name, model] of <[string, any][]>[
      ["Webda/AsyncAction", AsyncAction],
      ["Webda/AsyncWebdaAction", AsyncWebdaAction],
      ["Webda/AsyncOperationAction", AsyncOperationAction]
    ]) {
      app.addModel(name, model, app.getModel(name).Metadata);
      model.registerSerializer(true, name);
    }
    for (const [name, service, parameters] of <[string, any, any][]>[
      ["Webda/AsyncJobService", AsyncJobService, AsyncJobServiceParameters],
      ["Webda/AsyncEvents", EventService, EventServiceParameters],
      ["Webda/LocalRunner", LocalRunner, LocalRunnerParameters],
      ["Webda/ServiceRunner", ServiceRunner, ServiceRunnerParameters]
    ]) {
      service.createConfiguration = (params: any = {}) => new parameters().load(params);
      app.addModda(name, service);
    }
  }
}

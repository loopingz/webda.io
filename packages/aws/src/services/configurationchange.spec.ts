import { suite, test } from "@webda/test";
import * as assert from "assert";
import { CloudWatchLogger, CloudWatchLoggerParameters } from "./cloudwatchlogger.service.js";
import { DynamoStore, DynamoStoreParameters } from "./dynamodb.service.js";
import { LambdaCaller, LambdaCallerParameters } from "./lambdacaller.service.js";
import { LambdaServer, LambdaServerParameters } from "./lambdaserver.service.js";
import SQSQueue, { SQSQueueParameters } from "./sqsqueue.service.js";

/**
 * @param type - a service
 * @param params - its parameters
 * @returns the parameters that a change of configuration does not apply
 */
const start = (type: any, params: any): string[] => new type("Test", params).getStartParameters();

@suite
class AWSConfigurationChangeTest {
  @test
  whatWaitsForTheNextStart() {
    assert.deepStrictEqual(start(CloudWatchLogger, new CloudWatchLoggerParameters()), [
      "credentials",
      "region",
      "endpoint",
      "logGroupName",
      "logStreamNamePrefix"
    ]);
    assert.deepStrictEqual(start(DynamoStore, new DynamoStoreParameters()), [
      "models",
      "strict",
      "credentials",
      "region",
      "endpoint"
    ]);
  }

  @test
  async whatFollowsTheConfiguration() {
    const key = async (client: any) => (await client.config.credentials()).accessKeyId;
    const credentials = (accessKeyId: string) => ({ credentials: { accessKeyId, secretAccessKey: "secret" } });

    const caller = new LambdaCaller("Caller", new LambdaCallerParameters().load(credentials("a")));
    caller.computeParameters();
    assert.strictEqual(await key(caller["client"]), "a");
    caller.getParameters().load(credentials("b"));
    caller.computeParameters();
    assert.strictEqual(await key(caller["client"]), "b");

    const queue = new SQSQueue("Queue", new SQSQueueParameters().load({ queue: "q", ...credentials("a") }));
    queue.computeParameters();
    assert.strictEqual(queue["sqs"], undefined, "created by the start");
    queue["sqs"] = <any>{};
    queue.getParameters().load(credentials("b"));
    queue.computeParameters();
    assert.strictEqual(await key(queue["sqs"]), "b");

    const server = new LambdaServer("Server", new LambdaServerParameters().load({}));
    server.computeParameters();
    assert.strictEqual(server["isProxyTrusted"]("10.1.1.1"), false);
    server.getParameters().load({ trustedProxies: ["10.0.0.0/8"] });
    server.computeParameters();
    assert.strictEqual(server["isProxyTrusted"]("10.1.1.1"), true);
  }
}

import {
  CloudWatchLogs,
  CreateLogStreamCommand,
  DescribeLogGroupsCommand,
  PutLogEventsCommand
} from "@aws-sdk/client-cloudwatch-logs";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { Lambda } from "@aws-sdk/client-lambda";
import { S3 } from "@aws-sdk/client-s3";
import { SecretsManager } from "@aws-sdk/client-secrets-manager";
import { SNSClient } from "@aws-sdk/client-sns";
import { SQS } from "@aws-sdk/client-sqs";
import { installConfigurationFactories, useCore } from "@webda/core";
import { changeParameters, getStartReads, WebdaApplicationTest } from "@webda/core/lib/test/index.js";
import { suite, test } from "@webda/test";
import * as assert from "assert";
import { mockClient } from "aws-sdk-client-mock";
import { vi } from "vitest";
import { CloudWatchLogger, CloudWatchLoggerParameters } from "./services/cloudwatchlogger.service.js";
import { DynamoStore, DynamoStoreParameters } from "./services/dynamodb.service.js";
import { LambdaCaller, LambdaCallerParameters } from "./services/lambdacaller.service.js";
import { LambdaServer, LambdaServerParameters } from "./services/lambdaserver.service.js";
import { S3Binary, S3BinaryParameters } from "./services/s3binary.service.js";
import AWSSecretsManager, { AWSSecretsManagerParameters } from "./services/secretsmanager.service.js";
import { SnsSmsSender, SnsSmsSenderParameters } from "./services/snssmssender.service.js";
import SQSQueue, { SQSQueueParameters } from "./services/sqsqueue.service.js";

/**
 * @param accessKeyId - the key
 * @returns the credentials parameter
 */
const credentials = (accessKeyId: string) => ({ credentials: { accessKeyId, secretAccessKey: "secret" } });

/**
 * @param client - an AWS client
 * @returns the key that it signs its requests with
 */
const key = async (client: any): Promise<string> => (await client.config.credentials()).accessKeyId;

@suite
class AwsParameterChangesTest extends WebdaApplicationTest {
  mocks = [CloudWatchLogs, DynamoDBClient, Lambda, S3, SecretsManager, SNSClient, SQS].map(type =>
    mockClient(<any>type)
  );

  getTestConfiguration() {
    return {
      version: 3,
      parameters: {},
      services: {
        Secrets: { type: "Webda/AWSSecretsManager", ...credentials("a") },
        Logger: { type: "Webda/CloudWatchLogger", logGroupName: "group", ...credentials("a") },
        Store: { type: "Webda/DynamoStore", table: "table", models: ["WebdaTest/Task"], ...credentials("a") },
        Caller: { type: "Webda/LambdaCaller", arn: "arn", ...credentials("a") },
        Server: { type: "Webda/LambdaServer" },
        Binary: {
          type: "Webda/S3Binary",
          bucket: "bucket",
          allowedEndpoints: ["http://localhost:9000"],
          ...credentials("a")
        },
        Queue: { type: "Webda/SQSQueue", queue: "queue", ...credentials("a") },
        Sms: { type: "Webda/SnsSmsSender", ...credentials("a") }
      }
    } as any;
  }

  async tweakApp(app: any) {
    await super.tweakApp(app);
    const moddas: [string, any, any][] = [
      ["Webda/AWSSecretsManager", AWSSecretsManager, AWSSecretsManagerParameters],
      ["Webda/CloudWatchLogger", CloudWatchLogger, CloudWatchLoggerParameters],
      ["Webda/DynamoStore", DynamoStore, DynamoStoreParameters],
      ["Webda/LambdaCaller", LambdaCaller, LambdaCallerParameters],
      ["Webda/LambdaServer", LambdaServer, LambdaServerParameters],
      ["Webda/S3Binary", S3Binary, S3BinaryParameters],
      ["Webda/SQSQueue", SQSQueue, SQSQueueParameters],
      ["Webda/SnsSmsSender", SnsSmsSender, SnsSmsSenderParameters]
    ];
    for (const [type, service, parameters] of moddas) {
      installConfigurationFactories(service, parameters);
      app.addModda(type, service);
    }
  }

  async beforeAll() {
    this.mocks[0].on(<any>DescribeLogGroupsCommand).resolves({ logGroups: [{ logGroupName: "group" }] });
    this.mocks[0].on(<any>CreateLogStreamCommand).resolves({});
    this.mocks[0].on(<any>PutLogEventsCommand).resolves({});
    await super.beforeAll();
  }

  async afterEach() {
    await changeParameters({});
  }

  async afterAll() {
    for (const mock of this.mocks) mock.restore();
    await super.afterAll();
  }

  /**
   * @param name - a service
   * @returns the service
   */
  service(name: string): any {
    return useCore().getServices()[name];
  }

  /**
   * What a service reads at its start without a `parameters.with()` callback: a change of it is applied with a
   * warning. A parameter that a service starts to read there has to be read in a callback, or to be listed here
   */
  @test
  whatIsOnlyReadAtTheStart() {
    assert.deepStrictEqual(getStartReads("Secrets"), []);
    assert.deepStrictEqual(getStartReads("Logger"), []);
    assert.deepStrictEqual(getStartReads("Store"), [
      "aggregationFallback",
      "globalIndexes",
      "maxGroups",
      "models",
      "scanPage",
      "strict",
      "table",
      "tables",
      "typeCheck"
    ]);
    assert.deepStrictEqual(getStartReads("Caller"), []);
    assert.deepStrictEqual(getStartReads("Server"), []);
    // The core registers the content storage of the bucket once
    assert.deepStrictEqual(getStartReads("Binary"), ["bucket", "contentStorage", "models"]);
    assert.deepStrictEqual(getStartReads("Queue"), []);
    assert.deepStrictEqual(getStartReads("Sms"), []);
  }

  @test
  async clientsAreCreatedAgain() {
    const clients: [string, string][] = [
      ["Secrets", "_client"],
      ["Logger", "_cloudwatch"],
      ["Store", "dynamodb"],
      ["Caller", "client"],
      ["Binary", "_s3"],
      ["Queue", "sqs"],
      ["Sms", "client"]
    ];
    for (const [name, property] of clients) {
      const former = this.service(name)[property];
      assert.strictEqual(await key(former), "a", name);
      const destroy = vi.spyOn(former, "destroy");
      assert.deepStrictEqual(await changeParameters({ [name]: credentials("b") }), [], name);
      assert.notStrictEqual(this.service(name)[property], former, name);
      assert.strictEqual(await key(this.service(name)[property]), "b", name);
      assert.strictEqual(destroy.mock.calls.length, 1, name);

      // Any option of the SDK can be a parameter of the service
      await changeParameters({ [name]: { ...credentials("b"), maxAttempts: 7 } });
      assert.strictEqual(await this.service(name)[property].config.maxAttempts(), 7, name);
    }
  }

  @test
  async storeRepositoriesUseTheNewClient() {
    const store = this.service("Store");
    const repository = store.getRepositories()[0];
    assert.strictEqual(repository.client, store._client);
    await changeParameters({ Store: { region: "eu-west-1" } });
    assert.strictEqual(await store.dynamodb.config.region(), "eu-west-1");
    assert.strictEqual(repository.client, store._client);
    assert.strictEqual(store.getRepositories()[0], repository);
  }

  @test
  async loggerOpensAnotherStream() {
    const logger = this.service("Logger");
    const { _logStreamName: stream } = logger;
    logger._bufferedLogs.push({ message: "before", timestamp: 1 });
    const sent = vi.spyOn(logger._cloudwatch, "putLogEvents").mockResolvedValue(<never>{});
    assert.deepStrictEqual(
      await changeParameters({ Logger: { logGroupName: "other", logStreamNamePrefix: "prefix-" } }),
      []
    );
    // The buffered logs went to the stream that was open when they were written
    assert.deepStrictEqual(
      sent.mock.calls.map(([params]: any) => [params.logGroupName, params.logStreamName]),
      [["group", stream]]
    );
    assert.strictEqual(logger._logGroupName, "other");
    assert.match(logger._logStreamName, /^prefix-/);
    assert.strictEqual(
      this.mocks[0].commandCalls(<any>CreateLogStreamCommand).at(-1).args[0].input["logGroupName"],
      "other"
    );

    // A stream that cannot be opened gives the logger its former parameters back, and a stream opened with them
    this.mocks[0].on(<any>CreateLogStreamCommand, { logGroupName: "refused" }).rejects(new Error("denied"));
    assert.match((await changeParameters({ Logger: { logGroupName: "refused" } })).join(), /denied/);
    assert.strictEqual(logger._logGroupName, "other");
    assert.ok(logger._cloudwatch);
  }

  @test
  async binaryFollowsItsParameters() {
    const binary = this.service("Binary");
    const content = binary.getContentClient("http://localhost:9000", undefined);
    const destroy = vi.spyOn(content, "destroy");
    await changeParameters({ Binary: { forcePathStyle: true, endpoint: "http://localhost:9001" } });
    assert.strictEqual(binary._s3.config.forcePathStyle, true);
    assert.strictEqual(destroy.mock.calls.length, 1);
    assert.notStrictEqual(binary.getContentClient("http://localhost:9000", undefined), content);

    const profiled = binary.getContentClient("http://localhost:9000", undefined);
    const profiles = { source: { accessKeyId: "source", secretAccessKey: "secret" } };
    await changeParameters({ Binary: { credentialProfiles: profiles } });
    assert.notStrictEqual(binary.getContentClient("http://localhost:9000", undefined), profiled);
    assert.strictEqual(await key(binary.getContentClient(undefined, "source")), "source");

    const timer = binary.sweepTimer;
    const cleared = vi.spyOn(globalThis, "clearInterval");
    try {
      assert.deepStrictEqual(await changeParameters({ Binary: { pendingTimeout: 60 } }), []);
      assert.notStrictEqual(binary.sweepTimer, timer);
      assert.ok(cleared.mock.calls.some(([id]) => id === timer));
    } finally {
      cleared.mockRestore();
    }
  }

  @test
  async serverFollowsItsProxies() {
    const server = this.service("Server");
    assert.strictEqual(server.isProxyTrusted("10.1.1.1"), false);
    assert.deepStrictEqual(await changeParameters({ Server: { trustedProxies: ["10.0.0.0/8"] } }), []);
    assert.strictEqual(server.isProxyTrusted("10.1.1.1"), true);
    assert.deepStrictEqual(await changeParameters({ Server: { allowedLaunchServices: [] } }), []);
  }
}

import { suite, test } from "@webda/test";
import * as assert from "assert";
import { getParameterChanges } from "@webda/core/lib/test/index.js";
import AWSSecretsManager from "./services/secretsmanager.service.js";
import { CloudWatchLogger } from "./services/cloudwatchlogger.service.js";
import { DynamoStore } from "./services/dynamodb.service.js";
import { LambdaCaller } from "./services/lambdacaller.service.js";
import { LambdaServer } from "./services/lambdaserver.service.js";
import { S3Binary } from "./services/s3binary.service.js";
import SQSQueue from "./services/sqsqueue.service.js";
import { SnsSmsSender } from "./services/snssmssender.service.js";

@suite
class AwsParameterChangesTest {
  /**
   * What keeps its value until the next start, and what is applied with a warning. The others follow a change of the
   * configuration: a new parameter goes there, or in getLiveParameters() once a test shows that it does
   */
  @test
  whatDoesNotFollowAChange() {
    const services: [string, any, string[], string[]][] = [
      ["Webda/AWSSecretsManager", AWSSecretsManager, [], []],
      [
        "Webda/CloudWatchLogger",
        CloudWatchLogger,
        ["credentials", "region", "endpoint", "logGroupName", "logStreamNamePrefix"],
        ["CloudFormation", "CloudFormationSkip", "kmsKeyId", "logLevel", "singlePush", "tags"]
      ],
      [
        "Webda/DynamoStore",
        DynamoStore,
        ["models", "strict", "credentials", "region", "endpoint"],
        [
          "CloudFormation",
          "CloudFormationSkip",
          "aggregationFallback",
          "globalIndexes",
          "maxGroups",
          "noCache",
          "scanPage",
          "table",
          "tables"
        ]
      ],
      ["Webda/LambdaCaller", LambdaCaller, [], []],
      ["Webda/LambdaServer", LambdaServer, [], ["allowedLaunchServices"]],
      [
        "Webda/S3Binary",
        S3Binary,
        [],
        ["CloudFormation", "CloudFormationSkip", "bucket", "contentStorage", "models", "pendingTimeout"]
      ],
      ["Webda/SQSQueue", SQSQueue, [], ["CloudFormation", "CloudFormationSkip", "maxConsumers"]],
      ["Webda/SnsSmsSender", SnsSmsSender, [], []]
    ];
    for (const [type, clazz, restart, warned] of services) {
      assert.deepStrictEqual(getParameterChanges(type, clazz), { restart, warned }, type);
    }
  }
}

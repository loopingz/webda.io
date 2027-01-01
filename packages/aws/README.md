# @webda/aws module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/aws)](https://www.npmjs.com/package/@webda/aws)

[![GitHub Discussions](https://img.shields.io/github/discussions/loopingz/webda.io)](https://github.com/loopingz/webda.io/discussions)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

<!-- webda-video:webda-aws -->

[![Webda AWS](https://i.ytimg.com/vi/Ch9tUM02EW4/hqdefault.jpg)](https://www.youtube.com/watch?v=Ch9tUM02EW4)
<!-- /webda-video -->

> AWS integration bundle for Webda — DynamoDB Store, S3 Binary, SQS Queue, CloudWatch Logger, Secrets Manager, Lambda server, Route53, and Lambda/CloudFormation deployers in one package.

## When to use it

- You are deploying a Webda application on AWS (Lambda or EC2/ECS) and need cloud-native backing services.
- You want to swap out `MemoryStore` / `MemoryQueue` / `FileBinary` with AWS-managed equivalents for production.
- You need to deploy your application as a Lambda function or manage infrastructure via CloudFormation.

## Install

```bash
pnpm add @webda/aws
```

## What's inside

### Runtime services

- `DynamoStore` — DynamoDB-backed Store for any Webda model ([source](https://github.com/loopingz/webda.io/tree/main/packages/aws/src/services/dynamodb.service.ts))
- `S3Binary` — S3-backed Binary service for file uploads and downloads ([source](https://github.com/loopingz/webda.io/tree/main/packages/aws/src/services/s3binary.service.ts))
- `SQSQueue` — SQS-backed Queue for durable task queuing ([source](https://github.com/loopingz/webda.io/tree/main/packages/aws/src/services/sqsqueue.service.ts))
- `CloudWatchLogger` — Streams application logs to CloudWatch Logs ([source](https://github.com/loopingz/webda.io/tree/main/packages/aws/src/services/cloudwatchlogger.service.ts))
- `AWSSecretsManager` — Resolves configuration parameters from AWS Secrets Manager ([source](https://github.com/loopingz/webda.io/tree/main/packages/aws/src/services/secretsmanager.service.ts))
- `AWSCommands` — `webda aws route53 export|import|sync` and `webda aws copyTable` commands, DNS helpers in `Route53Service` ([source](https://github.com/loopingz/webda.io/tree/main/packages/aws/src/services/awscommands.service.ts))
- `LambdaServer` — Adapts incoming Lambda events to Webda's HTTP context ([source](https://github.com/loopingz/webda.io/tree/main/packages/aws/src/services/lambdaserver.service.ts))
- `LambdaCaller` — Invokes other Lambda functions as service calls ([source](https://github.com/loopingz/webda.io/tree/main/packages/aws/src/services/lambdacaller.service.ts))

### Deployers (build-time)

- `CloudFormationDeployer` — Full infrastructure deployment via AWS CloudFormation ([source](https://github.com/loopingz/webda.io/tree/main/packages/aws/src/deployers/cloudformation.service.ts))
- `LambdaPackager` — Bundles the application for Lambda deployment ([source](https://github.com/loopingz/webda.io/tree/main/packages/aws/src/deployers/lambdapackager.service.ts)); the packaged handler is [`lambda-entrypoint`](https://github.com/loopingz/webda.io/tree/main/packages/aws/src/deployers/lambda-entrypoint.ts)

## Quick config example

```json
{
  "services": {
    "userStore": {
      "type": "Webda/DynamoStore",
      "models": ["MyApp/User"],
      "table": "my-app-users",
      "region": "us-east-1"
    },
    "uploadBucket": {
      "type": "Webda/S3Binary",
      "bucket": "my-app-uploads",
      "region": "us-east-1"
    },
    "taskQueue": {
      "type": "Webda/SQSQueue",
      "queue": "https://sqs.us-east-1.amazonaws.com/123456789/my-tasks"
    }
  }
}
```

## Queries of the `DynamoStore`

A query is a `Scan` of the table, which reads every item, unless its filter has an `=` on the key of the table or on
the hash key of a global index declared in `globalIndexes`:

```json
"taskStore": {
  "type": "Webda/DynamoStore",
  "table": "my-app-tasks",
  "globalIndexes": {
    "ByProject": { "key": "project" },
    "ByProjectAndDate": { "key": "project", "sort": "createdAt" }
  }
}
```

| Query                                                         | Request                                                          |
| ------------------------------------------------------------- | ---------------------------------------------------------------- |
| `project = 'p1'`                                              | `Query` on `ByProject`                                           |
| `project = 'p1' AND createdAt > '2026-01-01'`                 | `Query` on `ByProjectAndDate`, the range as key condition        |
| `project = 'p1' AND createdAt IS NOT NULL ORDER BY createdAt` | `Query` on `ByProjectAndDate`, sorted by DynamoDB                |
| `project = 'p1' ORDER BY createdAt`                           | `Query` on `ByProject`, every match read and sorted by the store |
| `status = 'open'`                                             | `Scan`                                                           |

DynamoDB keeps an item out of an index when it lacks one of its keys. An index with a `sort` key is therefore read only
by a query that also compares that attribute (any operator but `IS NULL`), which no item without it matches. Without
such a condition the query reads an index on the same hash key that has no sort key, and a `Scan` of the table when
there is none: declare the index without sort key for the queries on the hash key alone. An `ORDER BY` that DynamoDB
does not apply is sorted by the store, on every match.

An empty text and a `null` are not values of a key of an index: the attribute is not stored, and reads as missing. A
comparison of the sort key with an empty text (`seq > ''`) is not sent as a key condition, which DynamoDB refuses: the
index is read on its hash key and the comparison is applied to its items.

## Requests of the `LambdaServer`

| Parameter               | Default             | Description                                                                                                       |
| ----------------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `requestLimit`          | `"10M"`             | Largest body, once decoded from base64: a bigger one is answered 413                                              |
| `trustedProxies`        | `[]`                | Proxies in front of the gateway (addresses or CIDRs), trusted for the scheme and the address of the client        |
| `hostHeader`            | none                | Header the `trustedProxies` write the public host in                                                              |
| `schemeHeader`          | `X-Forwarded-Proto` | Header the `trustedProxies` write the scheme of the client in                                                     |
| `allowedLaunchServices` | none                | Services a `launch` event may call, see below                                                                     |
| `lambdaRequestHeader`   | none                | Response header that receives the id of the Lambda request                                                        |
| `waitForEmptyEventLoop` | `false`             | Value of `callbackWaitsForEmptyEventLoop`: wait for the pending timers and connections before the invocation ends |

It serves the requests of an API Gateway in the payload format 1.0 (always the one of a REST API) and of an Application
Load Balancer. A request in another format, such as the 2.0 of a function URL, is answered 501: set the payload format
version of the integration of an HTTP API to 1.0. An event that is not a request, a `launch` command or an event of a
known source fails the invocation.

The event `{ "command": "launch", "service": "Reports", "method": "rebuild", "args": [] }` calls a method of a service, without
user nor permission check. It is refused, and the invocation fails, unless `allowedLaunchServices` allows it:

```json
"LambdaServer": {
  "type": "Webda/LambdaServer",
  "allowedLaunchServices": ["Reports.rebuild"]
}
```

- `"Reports.rebuild"` allows one method. Prefer it.
- `"Reports"` allows **all the public methods** of the service, the ones it inherits included. For an `AsyncJobService`, that
  is any method of any service: `executeAsAsyncAction` calls the one it is given.
- `"unsafe-any-service"`, instead of the list, allows every public method of every service.

The log of the function has the value that allows a refused event, the caller does not receive it.

```json
{
  "services": {
    "JobsRunner": {
      "type": "Webda/LambdaCaller",
      "arn": "arn:aws:lambda:eu-west-1:123456789012:function:my-app-jobs",
      "actions": ["AsyncOperationAction", "AsyncWebdaAction"]
    }
  }
}
```

A `LambdaCaller` runs the jobs of an `AsyncJobService` with the event `Jobs.runAsyncOperationAction`, where `Jobs` is the
name of the service. The function only runs a job that exists, see
[Jobs run by another process](../async/README.md#jobs-run-by-another-process).

- `webda aws package` allows this method for the services that have a `LambdaCaller` in their `runners`, when the
  parameter is not set, and logs what it allows. With another packaging, set it yourself.
- **A function that runs the jobs of another application** has no `LambdaCaller`: neither the package nor the start can
  know it. Both log a warning when the function has an `AsyncJobService` and the parameter is not set. Set it to
  `["Jobs.runAsyncOperationAction"]`, or to `[]` if the function runs no job.
- A job that is refused is set to `ERROR` when the function can reach its store or its status hook. If it cannot, or does
  not have the service, the job stays `STARTING`: the `LambdaCaller` does not wait for the answer of the function. Set an alarm on the
  errors of the function, or a dead-letter queue. Lambda sends a failed event twice again by default: the job runs if it is
  allowed meanwhile.

A response that is not text is sent as base64. A REST API only decodes it for the types in its `binaryMediaTypes`:
the `CloudFormationDeployer` sets none, add them as `BinaryMediaTypes` in its `APIGateway`. Behind
a load balancer, turn on the multi-value headers of the target group: without them the cookies are not sent.

What a request is seen with (`getHttpContext()`, the absolute URLs, the `Secure` flag of the cookies) comes from the
platform:

- behind an API Gateway: `https`, the `domainName` and the `identity.sourceIp` of the `requestContext`;
- behind an Application Load Balancer: the scheme, port and client address it writes in the `X-Forwarded-*` headers, and
  the `Host` header. Use host conditions in the rules of the balancer: a rule without one accepts any host. A malformed
  host is answered 400.

The host is then the one of the gateway, not the one the browser shows, when a CloudFront distribution or another proxy
is in front of it: the links in the e-mails and the domain of the cookies differ from the public site. The simplest is to
give the gateway the public domain (a custom domain, and a distribution that forwards `Host`).

Otherwise a proxy listed in `trustedProxies` gives the scheme (`X-Forwarded-Proto`) and the address of the client
(`X-Forwarded-For`). `X-Forwarded-Host` and `X-Forwarded-Port` are not read, even from a trusted proxy: it may pass on
what its client sent. To give the public host, have the proxy write it in a header of its own on every request, and name
this header in `hostHeader`: with CloudFront, a custom header of the origin replaces the one of the viewer.

Without the public host, the pages of the site itself are another origin for the API: their requests that change something
are refused with 403. List the origin of the site in `website` or in `csrfOrigins`.

CloudFront removes the `X-Forwarded-Proto` of its viewer. The scheme the viewer used is in `CloudFront-Forwarded-Proto`,
only when the origin request policy of the distribution adds this header: name it in `schemeHeader` once it does. It is
not read otherwise, as the AWS documentation does not say what a distribution that does not add it does with one its
viewer sends. A site that only answers over `https` can write a custom header of the origin with the value `https`
instead, and name that one.

> The address ranges of CloudFront are shared by all its customers: anybody can put a distribution of their own in front
> of your gateway. Do not list them, nor set `hostHeader`, unless the gateway refuses the requests that do not come from
> your distribution, for example with a secret header the distribution adds and the gateway or its firewall checks.

## Secrets Manager as a configuration source

`Webda/AWSSecretsManager` reads the configuration of the application from a secret: a JSON document with the
`services` and `parameters` sections of a [configuration source](../../docs/pages/Concepts/Services/ConfigurationService.md).
Secrets Manager does not notify its changes: the secret is read again at each `checkInterval` of the configuration
service.

```json
{
  "services": {
    "AWSSecretsManager": {
      "type": "Webda/AWSSecretsManager",
      "region": "eu-west-1"
    },
    "Configuration": {
      "type": "Webda/ConfigurationService",
      "sources": ["AWSSecretsManager:my-app/production"],
      "checkInterval": "10m"
    }
  }
}
```

| Parameter      | Type    | Default                       | Required | Description                                                                          |
| -------------- | ------- | ----------------------------- | -------- | ------------------------------------------------------------------------------------ |
| `region`       | string  | `"us-east-1"`                 | No       | AWS region                                                                           |
| `endpoint`     | string  | —                             | No       | Custom endpoint (LocalStack)                                                         |
| `credentials`  | object  | the AWS environment variables | No       | Static credentials. Can be encrypted with `webda config encrypt`                     |
| `secretPrefix` | string  | —                             | No       | Optional secret name prefix to scope the generated IAM policy resource ARN           |
| `allowWrite`   | boolean | `false`                       | No       | Grant write actions (`CreateSecret`, `PutSecretValue`, `DeleteSecret`) in IAM policy |

The service also reads and writes secrets from your code: `get(id)`, `put(id, value)`, `create(id, values)` and
`delete(id)`, with JSON values.

## CloudWatchLogger

`Webda/CloudWatchLogger` sends the logs of the application to a stream of a CloudWatch Logs group. The group is created
when it does not exist, and each process writes to its own stream. The lines are sent at the end of each request and
when the service stops, with their secrets [redacted](../../docs/pages/Modules/core/Logging.md#redaction).

```json
{
  "services": {
    "CloudWatchLogger": {
      "type": "Webda/CloudWatchLogger",
      "logGroupName": "/my-app/production",
      "logLevel": "INFO"
    }
  }
}
```

<!-- webda-parameters: aws Webda/CloudWatchLogger -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `CloudFormation` | any | — | CloudFormation customization |
| `CloudFormationSkip` | boolean | — | Skip CloudFormation on deploy |
| `credentials` | object | — | Static credentials, default to the AWS environment variables |
| `endpoint` | string | — | Custom endpoint (localstack, minio, ...) |
| `kmsKeyId` | string | — | KMS key to use when creating the log group |
| `logGroupName` | string | required | logGroupName to send logStream to |
| `logLevel` | "ERROR" \| "WARN" \| "INFO" \| "DEBUG" \| "TRACE" | `"INFO"` | Minimum level of logs to send |
| `logStreamNamePrefix` | string | — | Prefix of the log stream name, a random uuid is appended |
| `region` | string | `"us-east-1"` | AWS region |
| `singlePush` | boolean | — | Send each log line as soon as it is produced |
| `tags` | any | — | Tags to add when creating the log group |

<!-- /webda-parameters -->

## Parameters of the store, the binary, the queue and the packager

`Webda/DynamoStore`:

<!-- webda-parameters: aws Webda/DynamoStore except=noCache -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `aggregationFallback` | "allow" \| "warn" \| "deny" | `"warn"` | What to do when an aggregation on this store cannot run natively and must stream every matching object through memory |
| `CloudFormation` | any | — | CloudFormation customization |
| `CloudFormationSkip` | boolean | — | Skip CloudFormation on deploy |
| `credentials` | object | — | Static credentials, default to the AWS environment variables |
| `endpoint` | string | — | Custom endpoint (localstack, minio, ...) |
| `globalIndexes` | object | `{}` | Additional global indexes |
| `groupReads` | boolean | `true` | Read with one request the links and references to the models of this store that are resolved in the same tick |
| `maxGroups` | number | `10000` | Maximum number of groups an aggregation may produce without LIMIT (or in memory) |
| `models` | string[] | `["Webda/RegistryEntry"]` | Models managed by this Store. |
| `region` | string | `"us-east-1"` | AWS region |
| `scanPage` | number | — | Number of items read per page when the table is emptied (`__clean`, used by tests) |
| `slowQueryLogLevel` | "ERROR" \| "WARN" \| "INFO" \| "DEBUG" \| "TRACE" | `"WARN"` | Log level used for slow queries |
| `slowQueryMaxLength` | number | `1024` | Maximum length of the query string written to logs / events (longer queries are truncated) |
| `slowQueryThreshold` | number | `30000` | Duration in ms above which a query is considered slow. Set to 0 to disable slow query detection. |
| `strict` | boolean | `false` | Allow to load object that does not have the type data |
| `table` | string | required | Table name |
| `tables` | object | `{}` | Per-model table name overrides, keyed by model identifier |
| `typeCheck` | object | — | Startup check of the stored types: one WARN listing the legacy, untyped and unknown types found |

<!-- /webda-parameters -->

`Webda/S3Binary`:

<!-- webda-parameters: aws Webda/S3Binary -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `allowedEndpoints` | string[] | — | Allowlist of endpoints selectable through `?endpoint=` in content URLs. URL-selected endpoints are rejected unless matched against this list. |
| `bucket` | string | required | Bucket to store the binaries in |
| `CloudFormation` | any | — | CloudFormation customization |
| `CloudFormationSkip` | boolean | — | Skip CloudFormation on deploy |
| `contentStorage` | object | — | Content storage |
| `credentialProfiles` | object | — | Named credentials selectable through `?credential=<name>` in content URLs. |
| `credentials` | object | — | Static credentials, default to the AWS environment variables |
| `endpoint` | string | — | Custom endpoint (localstack, minio, ...) |
| `forcePathStyle` | boolean | `false` | Use path style url (required by localstack/minio) |
| `maxBinaries` | number | `100` | Maximum number of binaries a collection attribute (`Binaries`) holds, when the attribute of the model does not declare its own with `@maxItems` |
| `maxFileSize` | string \| number | `"10 MB"` | Define the maximum filesize to accept as direct upload (in bytes, or a size string like `"10M"` / `"10 MB"`) Get the max file size in bytes |
| `maxUploadSize` | string \| number | `"100 MB"` | Maximum size accepted for a direct-to-bucket upload: the challenge must then announce a `size` within it Maximum size accepted for a direct-to-bucket upload (in bytes, or a size string like `"2 GB"`) |
| `models` | object | `{"*":["*"]}` | Define the map of models * indicates all models |
| `pendingTimeout` | number | `86400` | Seconds a direct upload stays pending before its marker (and its data, when unused) is swept |
| `prefix` | string | `""` | Prefix |
| `region` | string | `"us-east-1"` | AWS region |
| `urlExpiry` | number | `30` | Lifetime in seconds of the signed URLs |

<!-- /webda-parameters -->

`Webda/SQSQueue`:

<!-- webda-parameters: aws Webda/SQSQueue -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `CloudFormation` | any | — | Any additional CloudFormation parameters |
| `CloudFormationSkip` | boolean | `false` | Skip CloudFormation on deploy |
| `credentials` | object | — | Static credentials, default to the AWS environment variables |
| `endpoint` | string | — | Custom endpoint (localstack, minio, ...) |
| `idleDelayer` | object | `{"interval":50,"type":"exponential"}` | Delayer between two receives of the main consumer while the queue returns no message |
| `maxConsumers` | number | `10` | Max number of queue consumers Queue will auto increase to this max number if queue is loaded and it will decrease to just one consumer if no messages are available |
| `maxIdleDelay` | number | `250` | Maximum delay between two receives while the queue stays empty, in milliseconds |
| `MessageGroupId` | string | — | MessageGroupId to pass to send and receive |
| `queue` | string | `""` | Queue URL |
| `region` | string | `"us-east-1"` | AWS region |
| `WaitTimeSeconds` | number | `20` | Time to wait pending for an item |
| `workerDelayer` | object | — | Delayer between two failed attempts to process messages |
| `workerParallelism` | boolean | `true` | Define if worker should process multi message received in // |

<!-- /webda-parameters -->

`Webda/LambdaPackager`, the unit of a deployment that `webda aws package` runs:

<!-- webda-parameters: aws Webda/LambdaPackager -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `customAwsSdk` | boolean | `false` | The application includes its own aws-sdk v2 |
| `entrypoint` | string | — | File to add as `entrypoint.js` at the root of the package |
| `name` | string | — | Name of the unit |
| `package` | object | — | How to select the files of the application |
| `zipPath` | string | — | Path of the zip to create |

<!-- /webda-parameters -->

## CloudFormationDeployer parameters

The parameters of a `Webda/CloudFormationDeployer` unit of a deployment file. The objects (`Lambda`, `APIGateway`,
`Policy`, `Role`...) take the properties of the CloudFormation resource they create, with the ones described in the
[API reference](https://webda.io/typedoc/aws/).

<!-- webda-parameters: aws Webda/CloudFormationDeployer -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `accessKeyId` | string | — | AWS_ACCESS_KEY_ID to use |
| `APIGateway` | object | — | Create an API Gateway for the Lambda function |
| `APIGatewayBasePathMapping` | object | — | Base path mapping of the custom domain |
| `APIGatewayDeployment` | object | — | Properties of the API Gateway deployment |
| `APIGatewayDomain` | object | — | Custom domain of the API Gateway |
| `APIGatewayImportOpenApi` | string | — | Import Open API to APIGateway |
| `APIGatewayStage` | object | — | Properties of the API Gateway stage |
| `AssetsBucket` | string | — | AssetsBucket to copy Lambda package, CloudFormation template and OpenAPI definitions |
| `AssetsPrefix` | string | — | Prefix to use when copying to the AssetsBucket |
| `AWSAccountId` | string | — | AWS Account Id |
| `Certificates` | object | — | SSL certificates to create |
| `ChangeSetType` | "CREATE" \| "IMPORT" | — | CREATE is the default |
| `CustomResources` | any | — | Any additional CloudFormation resources |
| `Description` | string | — | Description of the stack and the OpenAPI https://github.com/loopingz/webda.io/issues/17 |
| `DomainName` | string | — | Default DomainName |
| `endpoints` | object | — | Endpoints to use by differents services Usefull to test with localstack or other AWS emulations |
| `Fargate` | object | — | Add the ECS tasks principal to the generated Role |
| `FileName` | string | — | Name of the template on the AssetsBucket |
| `Format` | "JSON" \| "YAML" | `"JSON"` | Format for CloudFormation template |
| `Image` | string | — | Container image of the application, built separately (`webda container build`) |
| `KeepPackage` | boolean | — | Keep locally the Lambda package after S3 uploads |
| `Lambda` | object | — | Deploy a Lambda package with your application |
| `LambdaPackager` | object | — | How to build the Lambda package |
| `name` | string | — | Name of the unit |
| `OpenAPIFileName` | string | — | Name of your OpenAPI inside the AssetsBucket |
| `OpenAPITitle` | string | — | Title for your OpenAPI definition https://github.com/loopingz/webda.io/issues/17 |
| `Policy` | object | — | Policy to create |
| `region` | string | — | AWS_REGION to use (defaults to the `AWS_DEFAULT_REGION` environment variable, then `us-east-1`) |
| `Resources` | any | — | Add the CloudFormation contributions of the application services (`CloudFormationContributor`) |
| `ResourcesToImport` | any[] | — | Resources to import in the template |
| `Role` | object | — | Role to create |
| `secretAccessKey` | string | — | AWS_SECRET_ACCESS_KEY to use |
| `sessionToken` | string | — | AWS_SESSION_TOKEN Token |
| `StackName` | string | — | Name of the CloudFormation stack (defaults to the unit name) |
| `StackOptions` | any | — | Options of the stack: Tags, NotificationARNs, ... |
| `Statics` | object[] | — | Deploy static website |
| `Tags` | object[] \| object | — | Default Tags to use with resources created by deployers |

<!-- /webda-parameters -->

## Commands

The `route53` and `copyTable` commands need no service in the configuration: the command line adds `Webda/AWSCommands`
when the module is installed. `aws package` is the command of a `Webda/LambdaPackager` unit of a
[deployment](../../docs/pages/Deployments/AWS.md).

| Command                                                   | Does                                                                                |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `webda -d <deployment> aws package`                       | Packages the application as a Lambda zip, with the configuration of the deployment  |
| `webda aws route53 export --domain <d> --file <f>`        | Writes the records of a hosted zone to a `.json` or `.yml` file                     |
| `webda aws route53 import --file <f>`                     | Creates or updates the records of an exported file                                  |
| `webda aws route53 sync --file <f> [--pretend]`           | Same, and removes the records that are not in the file; `--pretend` only lists them |
| `webda aws copyTable --sourceTable <a> --targetTable <b>` | Copies every item of a DynamoDB table into another one                              |

## Reference

- API reference: [webda.io/typedoc/aws](https://webda.io/typedoc/aws/)
- Source: [`packages/aws`](https://github.com/loopingz/webda.io/tree/main/packages/aws)
- Related: [`@webda/core`](../core) for Store, Queue, and Binary base classes; [`@webda/async`](../async) for job orchestration using SQSQueue.

<!-- README_FOOTER -->

## Sponsors

<!--
Support this project by becoming a sponsor. Your logo will show up here with a link to your website. [Become a sponsor](mailto:sponsor@webda.io)
-->

Arize AI is a machine learning observability and model monitoring platform. It helps you visualize, monitor, and explain your machine learning models. [Learn more](https://arize.com)

[<img src="https://webda.io/img/sponsors/arize.svg" width="200">](https://arize.com)

Loopingz is a software development company that provides consulting and development services. [Learn more](https://loopingz.com)

[<img src="https://webda.io/img/sponsors/loopingz.png" width="200">](https://loopingz.com)

Tellae is an innovative consulting firm specialized in cities transportation issues. We provide our clients, both public and private, with solutions to support your strategic and operational decisions. [Learn more](https://tellae.fr)

[<img src="https://webda.io/img/sponsors/tellae.svg" width="200">](https://tellae.fr)

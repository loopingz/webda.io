# @webda/aws module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/aws)](https://www.npmjs.com/package/@webda/aws)

[![Join the chat at https://gitter.im/loopingz/webda](https://badges.gitter.im/loopingz/webda.svg)](https://gitter.im/loopingz/webda?utm_source=badge&utm_medium=badge&utm_campaign=pr-badge&utm_content=badge)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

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

- `DynamoStore` — DynamoDB-backed Store for any Webda model ([source](./src/services/dynamodb.service.ts))
- `S3Binary` — S3-backed Binary service for file uploads and downloads ([source](./src/services/s3binary.service.ts))
- `SQSQueue` — SQS-backed Queue for durable task queuing ([source](./src/services/sqsqueue.service.ts))
- `CloudWatchLogger` — Streams application logs to CloudWatch Logs ([source](./src/services/cloudwatchlogger.service.ts))
- `AWSSecretsManager` — Resolves configuration parameters from AWS Secrets Manager ([source](./src/services/secretsmanager.service.ts))
- `AWSCommands` — `webda aws route53 export|import|sync` and `webda aws copyTable` commands, DNS helpers in `Route53Service` ([source](./src/services/awscommands.service.ts))
- `LambdaServer` — Adapts incoming Lambda events to Webda's HTTP context ([source](./src/services/lambdaserver.service.ts))
- `LambdaCaller` — Invokes other Lambda functions as service calls ([source](./src/services/lambdacaller.service.ts))

### Deployers (build-time)

- `CloudFormationDeployer` — Full infrastructure deployment via AWS CloudFormation ([source](./src/deployers/cloudformation.service.ts))
- `LambdaPackager` — Bundles the application for Lambda deployment ([source](./src/deployers/lambdapackager.service.ts)); the packaged handler is [`lambda-entrypoint`](./src/deployers/lambda-entrypoint.ts)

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

An empty text and a `null` are not values of a key of an index: the attribute is not stored, and reads as missing.

## Requests of the `LambdaServer`

| Parameter               | Default             | Description                                                                                                |
| ----------------------- | ------------------- | ---------------------------------------------------------------------------------------------------------- |
| `requestLimit`          | `"10M"`             | Largest body, once decoded from base64: a bigger one is answered 413                                       |
| `trustedProxies`        | `[]`                | Proxies in front of the gateway (addresses or CIDRs), trusted for the scheme and the address of the client |
| `hostHeader`            | none                | Header the `trustedProxies` write the public host in                                                       |
| `schemeHeader`          | `X-Forwarded-Proto` | Header the `trustedProxies` write the scheme of the client in                                              |
| `allowedLaunchServices` | none                | Services a `launch` event may call, see below                                                              |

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

A `LambdaCaller` runs the jobs of an `AsyncJobService` with the event `Jobs.runAsyncOperationAction`, where `Jobs` is the
name of the service. The function only runs a job that exists, see
[Jobs run by another process](../../docs/pages/Modules/async/README.md#jobs-run-by-another-process).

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

## Reference

- API reference: see the auto-generated typedoc at `docs/pages/Modules/aws/`.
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

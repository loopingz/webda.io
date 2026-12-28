---
sidebar_label: "@webda/aws"
---
# aws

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

## Requests of the `LambdaServer`

| Parameter        | Default | Description                                                                                              |
| ---------------- | ------- | -------------------------------------------------------------------------------------------------------- |
| `requestLimit`   | `"10M"` | Largest body, once decoded from base64: a bigger one is answered 413                                     |
| `trustedProxies` | `[]`    | Proxies in front of the gateway (addresses or CIDRs), whose `X-Forwarded-*` headers describe the request |

What a request is seen with (`getHttpContext()`, the absolute URLs, the `Secure` flag of the cookies) comes from the
platform:

- behind an API Gateway: `https`, the `domainName` and the `identity.sourceIp` of the `requestContext`;
- behind an Application Load Balancer: the scheme, port and client address it writes in the `X-Forwarded-*` headers, and
  the `Host` header. The balancer accepts any host by default: use host conditions in its rules.

The other `X-Forwarded-*` headers, and `CloudFront-Forwarded-Proto`, are ignored and the `X-Forwarded-*` ones are not
given to the application, unless the peer of the gateway is one of the `trustedProxies`. To use the headers of a
CloudFront distribution in front of a regional API or a load balancer, list its
[address ranges](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/LocationsOfEdgeServers.html).

## Reference

- API reference: see the auto-generated typedoc at `docs/pages/Modules/aws/`.
- Source: [`packages/aws`](https://github.com/loopingz/webda.io/tree/main/packages/aws)
- Related: [`@webda/core`](https://github.com/loopingz/webda.io/tree/main/packages/core) for Store, Queue, and Binary base classes; [`@webda/async`](https://github.com/loopingz/webda.io/tree/main/packages/async) for job orchestration using SQSQueue.

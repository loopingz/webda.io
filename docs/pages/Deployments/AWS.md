# AWS deployment

![image](http://webda.io/images/schemas/aws_deploy.png)

## Deployer

An AWS deployment is a unit of type `Webda/CloudFormationDeployer` in the deployment file (see the
[tutorial](../QuickStart/Tutorial.md) for a complete example and [`@webda/aws`](../Modules/aws/README.md) for its
parameters). It packages the application with `Webda/LambdaPackager`, uploads the package and the template to its
`AssetsBucket`, then creates or updates a CloudFormation stack.

## Deployment Policy

The identity that runs `webda deploy` needs:

- to write to the `AssetsBucket`, which the deployer creates when it does not exist (`s3:PutObject`,
  `s3:ListBucket`, and `s3:CreateBucket` with `s3:PutBucketTagging` for the creation);
- to create and execute change sets on the stack (`cloudformation:CreateChangeSet`, `DescribeChangeSet`,
  `ExecuteChangeSet`, `DeleteChangeSet`, `DescribeStacks`, `DescribeStackEvents`, `ListStackResources`, and
  `DeleteStack` for a stack whose creation failed);
- the rights CloudFormation uses on its behalf for the resources the template declares: the Lambda function, its IAM
  role and policy (`iam:PassRole` included), the API Gateway and its domain.

Scope them to the stack, the bucket and the resource names of the deployment instead of `"Resource": "*"`.

## Package

The package is a zip of the application files, its production dependencies and the deployed configuration. Use `package.ignores` (top-level entries) and `package.excludePatterns` (regular expressions on the file paths) to leave files out, and `package.modules.includes` / `package.modules.excludes` to adjust the dependencies. The files that hold keys are left out, see [Files left out of a package](./Deployments.md#files-left-out-of-a-package).

## Lambda

Once the package done, it will be upload as a Lambda function with the name specified, updating if it already exists.

## API Gateway

It map all the routes from your application, if a **website** parameter is found on the parameters of deployment then it will enable CORS for you for this URL

It also deploy the API as Stage named with the name of the deployment.

## CORS

CORS response headers are emitted only for the origins accepted by a CORS filter. The simplest is the `website` parameter (global `parameters.website` or the `Router` service), matched on the request `Origin` header:

```json
{
  "parameters": {
    "website": ["https://app.example.com", "http://localhost:5173", "https://*.preview.example.com"]
  }
}
```

Each entry is an exact origin (scheme, host and port), `https://*.example.com` accepts the subdomains (not `example.com` itself), an entry prefixed with `regex:` is a regular expression that must match the whole origin, and `"*"` accepts any origin without its credentials (see [CORS](../Security/CORS.md#the-website-parameter)). Services declaring the `cors-filter` capability, or filters given to `useRouter().registerCORSFilter()`, can accept more origins; without `website` and without any filter, no origin is accepted. For an accepted `Origin`, the Router answers with `Access-Control-Allow-Origin` (the origin is echoed, never `*`; `Origin: null` is never accepted), `Access-Control-Allow-Credentials: true` (not for an origin only accepted by `"*"` or by the origins of a Hawk key) and `Vary: Origin`; a preflight `OPTIONS` also gets `Access-Control-Allow-Methods`, `Access-Control-Allow-Headers` and `Access-Control-Max-Age: 3600`. Other origins receive no `Access-Control-*` header. A service needing more request headers (for example tracing headers) calls `useRouter().addCorsAllowedHeaders("traceparent")`.

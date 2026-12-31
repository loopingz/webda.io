# AWS deployment

![image](http://webda.io/images/schemas/aws_deploy.png)

## Deployment Policy

To be able to deploy the deployment user must have at least :

```javascript
{
	"Sid": "Stmt1438583420001",
	"Effect": "Allow",
	"Action": [
		"lambda:*",
		"iam:PassRole",
		"apigateway:*"
	],
	"Resource": [
		"*"
	]
}
```

This can be restrict more and should, need to update the documentation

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

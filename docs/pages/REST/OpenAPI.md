# OpenAPI Defintion

Webda takes care of the OpenAPI definition for you

You can generate the definition by typing

```bash
webda openapi
# With all the route even the non public
webda openapi --include-hidden
```

You can save it to a file by typing

```bash
webda openapi --output myapi.json
```

Webda complete the api definition as best as it can with the information it has.
But everytime you had a `Route` you can include your own additional configuration

```ts
import { Route, Service, type WebContext } from "@webda/core";

export class ScanService extends Service {
  @Route("/cloudprojects/{uuid}/scans/{environment}/report", "GET", {
    // My openapi additional information
    get: { summary: "Report of a scan", tags: ["scans"] }
  })
  async report(context: WebContext): Promise<void> {
    context.write({ status: "done" });
  }
}
```

The third argument is an `OpenAPIWebdaDefinition`: the path item of the route, with one entry by method.
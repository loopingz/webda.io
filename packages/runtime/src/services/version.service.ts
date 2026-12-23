import { OperationContext, Route, Service, ServiceParameters, useApplication } from "@webda/core";

/**
 * Version parameters
 */
export class VersionServiceParameters extends ServiceParameters {
  /**
   * To force version otherwise would read from package.json
   */
  version?: string;
  /**
   * URL
   * @default "/version"
   */
  url?: string;

  /**
   * Read the version from the application package.json when it is not set
   * @param params - raw configuration values
   * @returns this for chaining
   */
  load(params: any = {}): this {
    super.load(params);
    this.url ??= "/version";
    this.version ??= useApplication().getPackageDescription().version;
    return this;
  }
}

/**
 * Display the version of the app on a route
 * @WebdaModda VersionService
 */
export class VersionService<T extends VersionServiceParameters = VersionServiceParameters> extends Service<T> {
  /**
   * Serve the version of the app as plain text
   *
   * @param ctx - operation context to write the response to
   */
  @Route(".", ["GET"], {
    get: {
      summary: "Get the version of the application",
      responses: {
        200: {
          description: "Version of the application",
          content: {
            "text/plain": {
              schema: {
                type: "string"
              }
            }
          }
        }
      }
    }
  })
  version(ctx: OperationContext) {
    ctx.setHeader("Content-Type", "text/plain");
    ctx.write(this.parameters.version);
  }
}

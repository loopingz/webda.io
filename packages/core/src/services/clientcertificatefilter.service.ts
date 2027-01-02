import { SafeRegExp } from "@webda/utils";
import { Service } from "./service.js";
import { ServiceParameters } from "./serviceparameters.js";
import type { RequestFilter } from "../rest/irest.js";
import type { IWebContext } from "../contexts/icontext.js";
import { isWithinValidity } from "../contexts/clientcertificate.js";
import { useLog } from "../loggers/hooks.js";

/** ClientCertificateFilter parameters */
export class ClientCertificateFilterParameters extends ServiceParameters {
  /**
   * Regular expressions of the request paths (relative uri without query string) allowed with a verified client
   * certificate, undefined allows every path
   */
  paths?: string[];

  /**
   * Load operation
   * @param params - raw parameters
   * @returns this
   */
  load(params: any = {}): this {
    super.load(params);
    if (typeof params.paths === "string") {
      this.paths = [params.paths];
    }
    return this;
  }
}

/**
 * Request filter allowing the requests presenting a verified TLS client certificate (mTLS)
 *
 * Request filters are combined with OR: a request is allowed when any filter allows it. With this filter alone, only
 * the requests with a verified client certificate on `paths` are allowed.
 *
 * @WebdaModda
 */
export class ClientCertificateFilter<T extends ClientCertificateFilterParameters = ClientCertificateFilterParameters>
  extends Service<T>
  implements RequestFilter<IWebContext>
{
  /** Compiled `paths` */
  protected patterns?: SafeRegExp[];

  /**
   * Compile `paths`: a change with an invalid or unsupported expression is refused
   * @override
   */
  resolve(): this {
    super.resolve();
    this.parameters.with(({ paths }) => {
      this.patterns = paths?.map(p => new SafeRegExp(p, { partial: true }));
    });
    return this;
  }

  /**
   * Test a compiled path pattern safely, refusing the request when the pattern step budget is exceeded
   * @param pattern - compiled safe regular expression
   * @param path - request path without query string
   * @returns true when matched, false otherwise
   */
  protected matchesPattern(pattern: SafeRegExp, path: string): boolean {
    try {
      return pattern.test(path);
    } catch (err: any) {
      useLog("WARN", `ClientCertificateFilter path pattern '${pattern.source}' did not match: ${err.message}`);
      return false;
    }
  }

  /**
   * Allow the request when it presents a verified client certificate on an allowed path
   * @param context - the request context
   * @returns true when allowed
   */
  async checkRequest(context: IWebContext): Promise<boolean> {
    const http = context.getHttpContext();
    const cert = http?.getClientCertificate?.();
    // The dates again: the context of an open connection keeps its certificate
    if (!cert?.verified || !isWithinValidity(cert)) {
      return false;
    }
    const patterns = (this.patterns ??= this.parameters.paths?.map(p => new SafeRegExp(p, { partial: true })));
    if (!patterns) {
      return true;
    }
    const path = http.getRelativeUri().split("?")[0];
    return patterns.some(p => this.matchesPattern(p, path));
  }
}

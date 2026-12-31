import { Bean, IWebContext, OperationContext, SecretString, Service, ServiceParameters, WebdaError } from "@webda/core";
import {
  CaptchaProvider,
  CaptchaVerificationResult,
  CaptchaVerifyOptions,
  CloudflareTurnstileProvider,
  GoogleRecaptchaProvider,
  HCaptchaProvider,
  HttpCaptchaProvider
} from "./provider.js";

/**
 * Configuration parameters for {@link CaptchaService}
 */
export class CaptchaServiceParameters extends ServiceParameters {
  /**
   * Active CAPTCHA provider (`"google"`, `"cloudflare"`, `"hcaptcha"`, or a custom registered name)
   * @default "google"
   */
  provider: string = "google";
  /**
   * Server-side secret key for the configured provider
   *
   * Can be encrypted with `webda config encrypt`
   */
  secret?: string | SecretString;
  /**
   * Client-side site key (advertised in challenge responses and sent to providers like hCaptcha)
   */
  siteKey?: string;
  /**
   * Override verification URL (useful for custom providers, proxies, or testing)
   */
  verifyUrl?: string;
  /**
   * Request format for custom HTTP providers (`"form"` or `"json"`)
   */
  format?: "form" | "json";
  /**
   * Minimum score (0.0 - 1.0) the answer of the provider must carry, for a score provider such as Google reCAPTCHA
   * v3. When set, an answer without a score is refused (error code `missing-score`), so do not set it with a
   * provider that gives none (reCAPTCHA v2, hCaptcha without scores); it is refused at start with `cloudflare`,
   * whose answers never carry one.
   *
   * Not set: the `google` provider and a custom `verifyUrl` provider refuse an answer whose score is under 0.5, and
   * accept an answer without a score
   * @minimum 0
   * @maximum 1
   */
  minScore?: number;
  /**
   * Expected action name when validating action-bound tokens
   */
  expectedAction?: string;
  /**
   * Verification HTTP timeout in milliseconds
   * @default 5000
   */
  timeoutMs: number = 5000;
  /**
   * HTTP header checked for the CAPTCHA token
   * @default "x-captcha-token"
   */
  tokenHeader: string = "x-captcha-token";
  /**
   * JSON/form body field names checked for the CAPTCHA token
   * @default ["captchaToken", "g-recaptcha-response", "cf-turnstile-response", "h-captcha-response"]
   */
  tokenBodyFields: string[] = ["captchaToken", "g-recaptcha-response", "cf-turnstile-response", "h-captcha-response"];
  /**
   * Optional query parameter name checked for the CAPTCHA token
   */
  tokenQueryParam?: string;
  /**
   * Longest token sent to the provider, in characters. A longer one is refused without calling it
   * @default 10000
   */
  maxTokenLength: number = 10_000;
}

/**
 * Abstracted CAPTCHA verification service supporting Google reCAPTCHA, Cloudflare Turnstile,
 * hCaptcha, and custom providers.
 *
 * @WebdaModda
 */
@Bean
export class CaptchaService<T extends CaptchaServiceParameters = CaptchaServiceParameters> extends Service<T> {
  /** Registered providers indexed by name */
  protected providers: Map<string, CaptchaProvider> = new Map();
  /** Provider built from the parameters, if any */
  protected configured?: { name: string; provider: CaptchaProvider };

  /** @override */
  static createConfiguration(params: any): CaptchaServiceParameters {
    return new CaptchaServiceParameters().load(params);
  }

  /**
   * Build the provider of the configuration
   * @returns this
   */
  resolve(): this {
    super.resolve();
    this.parameters.with(params => this.useConfiguredProvider(params));
    return this;
  }

  /**
   * Build the provider of the configuration, in place of the former one
   * @param params - the parameters
   */
  protected useConfiguredProvider(params: T): void {
    const provider = this.createConfiguredProvider(params);
    const former = this.configured;
    const name = params.provider;
    this.configured = provider && { name, provider };
    const replaced = former !== undefined && this.providers.get(former.name) !== former.provider;
    if (former && !replaced) {
      this.providers.delete(former.name);
    }
    // The application registered its own in place of the former one: it stays
    if (provider && !(replaced && former.name === name)) {
      this.registerProvider(name, provider);
    }
  }

  /**
   * Create the provider configured in parameters when `secret` (or custom `verifyUrl`) is present
   * @param params - the parameters
   * @returns the provider, undefined when the parameters do not define one
   */
  protected createConfiguredProvider(params: T = this.parameters): CaptchaProvider | undefined {
    const { provider, siteKey, verifyUrl, format, minScore, timeoutMs } = params;
    if (!params.secret) {
      return undefined;
    }
    const secret = SecretString.from(params.secret, `${this.getName()}.secret`);
    switch (provider) {
      case "google":
        return new GoogleRecaptchaProvider(secret, { verifyUrl, defaultMinScore: minScore, timeoutMs });
      case "cloudflare":
        if (minScore !== undefined) {
          // Every answer would be refused for its missing score
          throw new Error(`${this.getName()}: minScore cannot be used with the cloudflare provider, it gives no score`);
        }
        return new CloudflareTurnstileProvider(secret, { verifyUrl, timeoutMs });
      case "hcaptcha":
        return new HCaptchaProvider(secret, { siteKey, verifyUrl, timeoutMs });
      default:
        return verifyUrl
          ? new HttpCaptchaProvider({
              name: provider,
              verifyUrl,
              secret,
              siteKey,
              format,
              defaultMinScore: minScore ?? 0.5,
              timeoutMs
            })
          : undefined;
    }
  }

  /**
   * Register or replace a CAPTCHA provider implementation
   * @param name - provider identifier
   * @param provider - provider instance
   * @returns this
   */
  registerProvider(name: string, provider: CaptchaProvider): this {
    this.providers.set(name, provider);
    return this;
  }

  /**
   * Retrieve a registered CAPTCHA provider
   * @param name - provider name (defaults to `this.parameters.provider`)
   * @returns the provider instance
   */
  getProvider(name: string = this.parameters.provider): CaptchaProvider {
    const provider = this.providers.get(name);
    if (!provider) {
      throw new WebdaError.HttpError(`CAPTCHA provider "${name}" is not configured or registered`, 500);
    }
    return provider;
  }

  /**
   * Check whether a provider is configured and ready
   * @param name - provider name (defaults to `this.parameters.provider`)
   * @returns true if registered
   */
  hasProvider(name: string = this.parameters.provider): boolean {
    return this.providers.has(name);
  }

  /**
   * Extract a CAPTCHA token from the incoming context (header, operation input, body, or query parameter)
   * @param context - request or operation context
   * @param input - optional operation input payload (for non-HTTP transports such as gRPC, MCP, GraphQL, CLI)
   * @returns the token, undefined if absent. A field that is not a string is returned as it is when there is no other
   * token: {@link isTokenAcceptable} refuses it
   */
  async extractToken(context: OperationContext | IWebContext, input?: Record<string, unknown>): Promise<unknown> {
    let invalid: unknown;
    if (input && typeof input === "object") {
      for (const field of this.parameters.tokenBodyFields) {
        const value = input[field];
        if (typeof value !== "string") {
          invalid ??= value;
        } else if (value.trim()) {
          return value.trim();
        }
      }
    }
    const http = (context as IWebContext).getHttpContext?.();
    if (!http) {
      return invalid ?? undefined;
    }
    const headerToken = http.getUniqueHeader(this.parameters.tokenHeader);
    if (headerToken) {
      return headerToken.trim();
    }
    if (this.parameters.tokenQueryParam) {
      const queryPart = http.getRelativeUri().split("?")[1];
      if (queryPart) {
        const qToken = new URLSearchParams(queryPart).get(this.parameters.tokenQueryParam);
        if (qToken?.trim()) {
          return qToken.trim();
        }
      }
    }
    try {
      const raw = await http.getRawBodyAsString();
      if (raw) {
        const contentType = http.getUniqueHeader("content-type", "").toLowerCase();
        if (contentType.includes("application/x-www-form-urlencoded")) {
          const params = new URLSearchParams(raw);
          for (const field of this.parameters.tokenBodyFields) {
            const value = params.get(field);
            if (value?.trim()) {
              return value.trim();
            }
          }
        } else {
          const body = JSON.parse(raw) as Record<string, unknown>;
          if (body && typeof body === "object") {
            for (const field of this.parameters.tokenBodyFields) {
              const value = body[field];
              if (typeof value !== "string") {
                invalid ??= value;
              } else if (value.trim()) {
                return value.trim();
              }
            }
          }
        }
      }
    } catch {
      // Ignore body parse errors on GET/malformed payloads
    }
    return invalid ?? undefined;
  }

  /**
   * Whether a token can be sent to the provider
   * @param token - token of the caller
   * @returns false when it is not a string, or is longer than `maxTokenLength`
   */
  isTokenAcceptable(token: unknown): token is string {
    return typeof token === "string" && token.length <= this.parameters.maxTokenLength;
  }

  /**
   * Verify a CAPTCHA token using the configured (or specified) provider
   * @param token - client response token
   * @param options - verification options
   * @param providerName - optional provider override
   * @returns verification result
   */
  async verify(
    token: string,
    options: CaptchaVerifyOptions = {},
    providerName?: string
  ): Promise<CaptchaVerificationResult> {
    const provider = this.getProvider(providerName);
    const { minScore, expectedAction } = this.parameters;
    // A configured `minScore` requires a score: it is only given to the provider when it is set
    return provider.verify(token, { ...(minScore !== undefined && { minScore }), expectedAction, ...options });
  }

  /**
   * Extract and verify a CAPTCHA token from a request or operation context
   * @param context - request or operation context
   * @param options - verification options
   * @param providerName - optional provider override
   * @param input - optional operation input payload
   * @returns verification result
   */
  async verifyContext(
    context: OperationContext | IWebContext,
    options: CaptchaVerifyOptions = {},
    providerName?: string,
    input?: Record<string, unknown>
  ): Promise<CaptchaVerificationResult> {
    const token = await this.extractToken(context, input);
    const remoteIp = (context as IWebContext).getHttpContext?.()?.getClientIp?.();
    if (token === undefined || !this.isTokenAcceptable(token)) {
      return {
        success: false,
        provider: providerName ?? this.parameters.provider,
        errorCodes: [token === undefined ? "missing-input-response" : "invalid-input-response"]
      };
    }
    return this.verify(token, { remoteIp, ...options }, providerName);
  }

  /**
   * Assert that the context carries a valid CAPTCHA token, throwing `Forbidden` otherwise
   * @param context - request or operation context
   * @param options - verification options
   * @param providerName - optional provider override
   * @param input - optional operation input payload
   * @returns verification result when valid
   */
  async assertValid(
    context: OperationContext | IWebContext,
    options: CaptchaVerifyOptions = {},
    providerName?: string,
    input?: Record<string, unknown>
  ): Promise<CaptchaVerificationResult> {
    const result = await this.verifyContext(context, options, providerName, input);
    if (!result.success) {
      throw new WebdaError.Forbidden(
        `CAPTCHA verification failed (${result.provider}${result.errorCodes?.length ? `: ${result.errorCodes.join(", ")}` : ""})`
      );
    }
    return result;
  }
}

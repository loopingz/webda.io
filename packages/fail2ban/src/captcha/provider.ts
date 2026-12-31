import { WebdaError } from "@webda/core";

/**
 * Result returned by a CAPTCHA provider verification
 */
export interface CaptchaVerificationResult {
  /** Whether the token passed verification */
  success: boolean;
  /** Provider name that performed verification */
  provider: string;
  /** Confidence score (0.0 - 1.0) for score-based providers like reCAPTCHA v3 */
  score?: number;
  /** Action name reported by the provider */
  action?: string;
  /** Hostname where the challenge was solved */
  hostname?: string;
  /** Challenge timestamp ISO string */
  challengeTs?: string;
  /** Provider-specific error codes */
  errorCodes?: string[];
  /** Raw provider response payload */
  raw?: Record<string, unknown>;
}

/**
 * Whether a refusal says nothing about the token: the provider was unreachable, overloaded or failing
 *
 * Another `4xx` is a verdict: a caller can cause it with a malformed token
 * @param result - verification result
 * @returns true when the provider did not judge the token
 */
export function isCaptchaUnavailable(result: CaptchaVerificationResult): boolean {
  return (
    !result.success &&
    Boolean(result.errorCodes?.some(code => /^(timeout|network-error|internal-error|http-(429|5\d\d))$/.test(code)))
  );
}

/**
 * Options passed to {@link CaptchaProvider.verify}
 */
export interface CaptchaVerifyOptions {
  /** Client IP address */
  remoteIp?: string;
  /** Expected action name (reCAPTCHA v3 / Turnstile) */
  expectedAction?: string;
  /**
   * Minimum score (0.0 - 1.0) the answer of the provider must carry: an answer without a score is refused with the
   * error code `missing-score`. Leave it out for a provider that gives no score
   */
  minScore?: number;
}

/**
 * Common interface for CAPTCHA verification providers (Google reCAPTCHA, Cloudflare Turnstile, hCaptcha, custom, etc.)
 */
export interface CaptchaProvider {
  /** Provider identifier (e.g. `"google"`, `"cloudflare"`, `"hcaptcha"`) */
  readonly name: string;

  /**
   * Verify a client-submitted CAPTCHA token
   * @param token - client response token
   * @param options - verification options
   * @returns verification result
   */
  verify(token: string, options?: CaptchaVerifyOptions): Promise<CaptchaVerificationResult>;
}

/**
 * Configuration for HTTP-based CAPTCHA verification providers
 */
export interface HttpCaptchaProviderConfig {
  /** Provider name */
  name: string;
  /** Verification endpoint URL */
  verifyUrl: string;
  /** Server-side secret key */
  secret: string;
  /** Optional site key (used by some providers like hCaptcha) */
  siteKey?: string;
  /** Request timeout in milliseconds (default 5000) */
  timeoutMs?: number;
  /** Payload format: `"form"` (application/x-www-form-urlencoded) or `"json"` */
  format?: "form" | "json";
  /**
   * Minimum score of an answer that carries a `score`, when the verification asks for none: an answer without a
   * score is accepted (use the `minScore` of the verification to require one)
   */
  defaultMinScore?: number;
  /** Custom fetch implementation (defaults to global `fetch`) */
  fetchFn?: typeof fetch;
}

/**
 * Base HTTP CAPTCHA provider supporting form-encoded and JSON siteverify endpoints
 */
export class HttpCaptchaProvider implements CaptchaProvider {
  /** Provider identifier */
  readonly name: string;
  /** Provider configuration */
  protected readonly config: HttpCaptchaProviderConfig;

  /**
   * Create a new HTTP CAPTCHA provider
   * @param config - provider configuration
   */
  constructor(config: HttpCaptchaProviderConfig) {
    if (!config.secret) {
      throw new WebdaError.HttpError(`CAPTCHA provider "${config.name}" requires a secret`, 500);
    }
    this.name = config.name;
    this.config = config;
  }

  /**
   * Build the request body fields sent to the verification endpoint
   * @param token - client token
   * @param options - verification options
   * @returns key-value payload
   */
  protected buildPayload(token: string, options?: CaptchaVerifyOptions): Record<string, string> {
    const payload: Record<string, string> = {
      secret: this.config.secret,
      response: token
    };
    if (options?.remoteIp) {
      payload.remoteip = options.remoteIp;
    }
    if (this.config.siteKey) {
      payload.sitekey = this.config.siteKey;
    }
    return payload;
  }

  /**
   * Normalize the provider JSON response into a {@link CaptchaVerificationResult}
   * @param data - raw JSON response
   * @param options - verification options
   * @returns normalized verification result
   */
  protected normalizeResponse(
    data: Record<string, unknown>,
    options?: CaptchaVerifyOptions
  ): CaptchaVerificationResult {
    let success = Boolean(data.success);
    // Anything but a finite number is no score: `NaN` would pass every threshold
    const score = typeof data.score === "number" && Number.isFinite(data.score) ? data.score : undefined;
    const action = typeof data.action === "string" ? data.action : undefined;
    let errorCodes = Array.isArray(data["error-codes"]) ? (data["error-codes"] as string[]) : undefined;

    const minScore = options?.minScore ?? this.config.defaultMinScore;
    if (success && score === undefined && options?.minScore !== undefined) {
      // A required score that is absent is not a passed one
      success = false;
      errorCodes = [...(errorCodes ?? []), "missing-score"];
    } else if (success && score !== undefined && minScore !== undefined && score < minScore) {
      success = false;
    }
    if (success && options?.expectedAction && action !== options.expectedAction) {
      success = false;
    }

    return {
      success,
      provider: this.name,
      score,
      action,
      hostname: typeof data.hostname === "string" ? data.hostname : undefined,
      challengeTs: typeof data.challenge_ts === "string" ? data.challenge_ts : undefined,
      errorCodes,
      raw: data
    };
  }

  /**
   * Verify a CAPTCHA token against the configured HTTP endpoint
   * @param token - client response token
   * @param options - verification options
   * @returns verification result
   */
  async verify(token: string, options?: CaptchaVerifyOptions): Promise<CaptchaVerificationResult> {
    if (!token) {
      return {
        success: false,
        provider: this.name,
        errorCodes: ["missing-input-response"]
      };
    }

    const fetchFn = this.config.fetchFn ?? fetch;
    const payload = this.buildPayload(token, options);
    const timeoutMs = this.config.timeoutMs ?? 5000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const isJson = this.config.format === "json";
      const response = await fetchFn(this.config.verifyUrl, {
        method: "POST",
        headers: {
          "content-type": isJson ? "application/json" : "application/x-www-form-urlencoded"
        },
        body: isJson ? JSON.stringify(payload) : new URLSearchParams(payload).toString(),
        signal: controller.signal
      });
      if (!response.ok) {
        return {
          success: false,
          provider: this.name,
          errorCodes: [`http-${response.status}`]
        };
      }
      const data = (await response.json()) as Record<string, unknown>;
      return this.normalizeResponse(data, options);
    } catch (err) {
      return {
        success: false,
        provider: this.name,
        errorCodes: [err instanceof Error && err.name === "AbortError" ? "timeout" : "network-error"]
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Google reCAPTCHA (v2 and v3) verification provider
 */
export class GoogleRecaptchaProvider extends HttpCaptchaProvider {
  /** Default Google reCAPTCHA siteverify endpoint */
  static readonly DEFAULT_VERIFY_URL = "https://www.google.com/recaptcha/api/siteverify";

  /**
   * Create a Google reCAPTCHA provider
   * @param secret - reCAPTCHA secret key
   * @param options - optional overrides (verifyUrl, defaultMinScore, timeoutMs, fetchFn)
   */
  constructor(secret: string, options: Omit<Partial<HttpCaptchaProviderConfig>, "name" | "secret"> = {}) {
    super({
      name: "google",
      verifyUrl: options.verifyUrl ?? GoogleRecaptchaProvider.DEFAULT_VERIFY_URL,
      secret,
      format: "form",
      defaultMinScore: options.defaultMinScore ?? 0.5,
      timeoutMs: options.timeoutMs,
      fetchFn: options.fetchFn
    });
  }
}

/**
 * Cloudflare Turnstile verification provider
 */
export class CloudflareTurnstileProvider extends HttpCaptchaProvider {
  /** Default Cloudflare Turnstile siteverify endpoint */
  static readonly DEFAULT_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

  /**
   * Create a Cloudflare Turnstile provider
   * @param secret - Turnstile secret key
   * @param options - optional overrides (verifyUrl, timeoutMs, fetchFn)
   */
  constructor(secret: string, options: Omit<Partial<HttpCaptchaProviderConfig>, "name" | "secret"> = {}) {
    super({
      name: "cloudflare",
      verifyUrl: options.verifyUrl ?? CloudflareTurnstileProvider.DEFAULT_VERIFY_URL,
      secret,
      format: "json",
      timeoutMs: options.timeoutMs,
      fetchFn: options.fetchFn
    });
  }
}

/**
 * hCaptcha verification provider
 */
export class HCaptchaProvider extends HttpCaptchaProvider {
  /** Default hCaptcha siteverify endpoint */
  static readonly DEFAULT_VERIFY_URL = "https://api.hcaptcha.com/siteverify";

  /**
   * Create an hCaptcha provider
   * @param secret - hCaptcha secret key
   * @param options - optional overrides (siteKey, verifyUrl, timeoutMs, fetchFn)
   */
  constructor(secret: string, options: Omit<Partial<HttpCaptchaProviderConfig>, "name" | "secret"> = {}) {
    super({
      name: "hcaptcha",
      verifyUrl: options.verifyUrl ?? HCaptchaProvider.DEFAULT_VERIFY_URL,
      secret,
      siteKey: options.siteKey,
      format: "form",
      timeoutMs: options.timeoutMs,
      fetchFn: options.fetchFn
    });
  }
}

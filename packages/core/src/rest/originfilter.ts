import { IWebContext } from "../contexts/icontext.js";
import { SafeRegExp } from "@webda/utils";
import { CORSFilter } from "./irest.js";
import { useLog } from "../loggers/hooks.js";

/** Longest `Origin` header compared: a host name has at most 253 characters */
const MAX_ORIGIN_LENGTH = 512;

/**
 * An allowed origin, parsed from the configuration
 */
interface AllowedOrigin {
  /**
   * Protocol
   */
  protocol: string;
  /** Lowercase hostname, without the `*.` prefix for a wildcard */
  hostname: string;
  /**
   * Port
   */
  port: string;
  /** Match the subdomains of hostname (never hostname itself) */
  wildcard: boolean;
}

/**
 * Whether a pattern ends by repeating any character (`.*`, `.+`, `[^/]*`), closing groups and the end anchor apart
 * @param source - the pattern
 * @returns true when what follows the written domain is free
 */
function endsWithWildcard(source: string): boolean {
  let end = source.endsWith("$") ? source.length - 1 : source.length;
  while (source[end - 1] === ")") end--;
  if (source[end - 1] === "?") end--;
  if (source[end - 1] !== "*" && source[end - 1] !== "+") return false;
  const repeated = source.substring(0, end - 1);
  if (repeated.endsWith(".")) return true;
  const negated = repeated.lastIndexOf("[^");
  return negated !== -1 && repeated.indexOf("]", negated + 2) === repeated.length - 1;
}

/**
 * CORS filter on the request `Origin` header
 *
 * Each entry is an origin compared exactly (scheme, host, port; host case-insensitively): `https://ui.example.com`,
 * `http://localhost:5173`. A `*.` host prefix matches the subdomains only (`https://*.example.com` accepts
 * `https://a.example.com`, not `https://example.com`), and `"*"` accepts any origin, without the credentials of the
 * browser ({@link allowCredentials}). An entry prefixed with `regex:` is a regular expression that must match the
 * whole origin, as browsers write it (lowercase host, no default port). It is evaluated in a time proportional to the
 * origin ({@link SafeRegExp}): it has no backreference, lookahead, lookbehind nor word boundary.
 * The opaque `null` origin is never accepted.
 *
 * @category CoreFeatures
 */
export class CorsOriginFilter implements CORSFilter<IWebContext> {
  /** Accept any well-formed origin */
  protected any: boolean = false;
  /**
   * Origins
   */
  protected origins: AllowedOrigin[] = [];
  /**
   * Patterns of the `regex:` entries
   */
  protected patterns: SafeRegExp[] = [];

  /**
   * Whether the origins of the filter may send the cookies and the client certificate of the browser: not when it
   * accepts any origin
   * @returns false for a filter with `"*"`
   */
  get allowCredentials(): boolean {
    return !this.any;
  }

  /**
   * Create a new CorsOriginFilter instance
   * @param origins - allowed origins, or `"*"`
   */
  constructor(origins: string | string[]) {
    for (const entry of Array.isArray(origins) ? origins : [origins]) {
      if (entry === "*") {
        this.any = true;
        continue;
      }
      if (typeof entry === "string" && entry.startsWith("regex:")) {
        const source = entry.substring("regex:".length);
        try {
          this.patterns.push(new SafeRegExp(source, { maxLength: MAX_ORIGIN_LENGTH }));
        } catch (err: any) {
          useLog(
            "WARN",
            `Ignoring invalid CORS origin '${entry}': not a regular expression that can be evaluated, ${err.message}`
          );
          continue;
        }
        // `.*\.example\.com` accepts http://, that anyone on the network can answer for
        if (!/^\^?(?:\((?:\?:)?)?https?(?:\?|\|https?\))?:\/\//.test(source)) {
          useLog(
            "WARN",
            `CORS origin '${entry}' does not start with its scheme: it may accept the http:// origins, ` +
              "start it with https://"
          );
        }
        // `https://example\.com.*` accepts https://example.com.evil.test
        if (endsWithWildcard(source)) {
          useLog(
            "WARN",
            `CORS origin '${entry}' ends with a wildcard: it accepts any domain that starts like yours, ` +
              "end it with your domain and its port"
          );
        }
        continue;
      }
      const wildcard = /^[a-z][a-z0-9+.-]*:\/\/\*\./i.test(entry);
      const url = CorsOriginFilter.parse(wildcard ? entry.replace("://*.", "://") : entry);
      if (!url) {
        useLog(
          "WARN",
          `Ignoring invalid CORS origin '${entry}': write the origin of the pages with its scheme and without path, ` +
            "such as https://ui.example.com" +
            // Webda 3 read every entry of `csrfOrigins` as a regular expression
            (/[\\^$()|[\]+?]|\.\*/.test(entry)
              ? ", or prefix a regular expression with 'regex:', such as regex:https://.*\\.example\\.com"
              : "")
        );
        continue;
      }
      this.origins.push({ protocol: url.protocol, hostname: url.hostname, port: url.port, wildcard });
    }
  }

  /**
   * Parse an origin: scheme, host and optional port only
   * @param origin - the origin
   * @returns the URL, undefined when it is not a bare origin
   */
  protected static parse(origin: string): URL | undefined {
    let url: URL;
    try {
      url = new URL(origin);
    } catch {
      return undefined;
    }
    if (url.origin === "null") return undefined;
    // A bare origin serializes back to itself (no path, query or credentials), the default port being optional
    const given = origin.toLowerCase();
    const canonical = url.origin.toLowerCase();
    const defaultPort = { "https:": "443", "http:": "80" }[url.protocol];
    return given === canonical || (defaultPort && given === `${canonical}:${defaultPort}`) ? url : undefined;
  }

  /**
   * Test a pattern on an origin. A test that is given up, for a pattern that costs too much on this origin, does not
   * match
   * @param pattern - the pattern
   * @param origin - the origin
   * @returns true when the pattern matches the whole origin
   */
  protected test(pattern: SafeRegExp, origin: string): boolean {
    try {
      return pattern.test(origin);
    } catch (err: any) {
      useLog("WARN", `CORS origin 'regex:${pattern.source}' did not match: ${err.message}`);
      return false;
    }
  }

  /**
   * Return true if the origin is allowed
   * @param origin - the request `Origin` header
   * @returns true if the origin is allowed
   */
  matches(origin: string | undefined): boolean {
    if (!origin || origin === "null" || origin.length > MAX_ORIGIN_LENGTH) return false;
    const url = CorsOriginFilter.parse(origin);
    if (!url) return false;
    if (this.any || this.patterns.some(pattern => this.test(pattern, url.origin))) return true;
    return this.origins.some(allowed => {
      if (allowed.protocol !== url.protocol || allowed.port !== url.port) return false;
      return allowed.wildcard ? url.hostname.endsWith(`.${allowed.hostname}`) : url.hostname === allowed.hostname;
    });
  }

  /**
   * Check request
   * @param context - the execution context
   * @returns true if the request `Origin` header is allowed
   */
  async checkRequest(context: IWebContext): Promise<boolean> {
    return this.matches(context.getHttpContext().getUniqueHeader("origin"));
  }
}

import { timingSafeEqual } from "node:crypto";
import { type HttpMethodType, Session, type WebContext, WebdaError } from "@webda/core";
import { OAuthError } from "../errors.js";
import { type GrantIdentity } from "../models.model.js";

/** Name of the pending request cookie */
export const PENDING_COOKIE = "webda_oauth_pending";
/** Maximum length of the `state` parameter */
export const MAX_STATE = 256;
/** Maximum length of the `scope` parameter */
export const MAX_SCOPE = 1024;
/** Maximum length of the `hostname` parameter */
export const MAX_HOSTNAME = 64;
/** Device authorization grant type (RFC 8628) */
export const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
/** PKCE code_verifier: 43 to 128 unreserved characters (RFC 7636 §4.1) */
export const PKCE_VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;
/** Maximum size of a token request body */
export const MAX_TOKEN_BODY = 64 * 1024;
/** Headers of every token endpoint response (RFC 6749 §5.1) */
export const TOKEN_HEADERS = { "Content-Type": "application/json", "Cache-Control": "no-store", Pragma: "no-cache" };
/** Maximum number of records deleted per query by a sweep pass */
export const SWEEP_BATCH = 100;
/** Attempts at drawing a free user code */
export const USER_CODE_ATTEMPTS = 5;
/** Window of the device lookup rate limit (ms) */
export const LOOKUP_WINDOW = 10 * 60 * 1000;
/** Failed device lookups allowed per browser session in the window */
export const LOOKUP_SESSION_FAILURES = 5;
/** Failed device lookups allowed per client IP in the window */
export const LOOKUP_IP_FAILURES = 20;
/** Device authorization requests allowed per client IP in the window: each one stores a device code */
export const DEVICE_AUTHORIZATION_IP_LIMIT = 20;
/** Query parameters of the authorization endpoint */
export const AUTHORIZE_PARAMS = [
  "response_type",
  "client_id",
  "redirect_uri",
  "code_challenge",
  "code_challenge_method",
  "state",
  "scope",
  "prompt",
  "max_age",
  "hostname",
  "resource"
];

/** Browser operations served on routes below `url`: method, path, operation */
export const BROWSER_OPERATIONS: [HttpMethodType, string, string][] = [
  ["GET", "/consent/request", "OAuth.Consent.Get"],
  ["POST", "/consent/decide", "OAuth.Consent.Decide"],
  ["POST", "/device/lookup", "OAuth.Device.Lookup"]
];

/** Live refresh family of a connected app */
export interface ConnectedSession {
  /** Refresh family */
  family: string;
  /** Client the family was issued to */
  clientId: string;
  /** Display name, e.g. "Webda CLI on remi-mbp" */
  name?: string;
  /** Granted scope */
  scope?: string;
  /** Creation, ms since epoch, when known */
  createdAt?: number;
  /** Last refresh, ms since epoch */
  lastUsedAt?: number;
}

/** Host shown for unverified clients redirecting to the machine of the user */
export const LOCAL_APPLICATION = "local application";
/** Hosts of a server reached on the machine it runs on */
export const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

/** Remembered consent of the user for a client */
export interface RememberedGrant {
  /**
   * Client ID
   */
  clientId: string;
  /**
   * Scope
   */
  scope: string;
  /**
   * Created at
   */
  createdAt: number;
  /**
   * Last used at
   */
  lastUsedAt: number;
  /**
   * Expires at
   */
  expiresAt: number;
}

/** Consent request shown to the user */
export interface ConsentRequest {
  /** Authorization code or device flow */
  flow: "code" | "device";
  /** Requesting client */
  client: {
    /** client_id */
    id: string;
    /** Name, chosen by the client unless it is `verified` */
    name: string;
    /** Logo URL, chosen by the client unless it is `verified` */
    logo?: string;
    /** Home page, chosen by the client unless it is `verified` */
    uri?: string;
    /**
     * Metadata document client: the host that publishes it, and the one it redirects to when it differs. Registered
     * client: the host it redirects to, "local application" for the machine of the user
     */
    host?: string;
    /** Listed in the configuration of the server: nobody checked the others */
    verified: boolean;
    /** Described by a document at the address of its id */
    published: boolean;
  };
  /** Signed-in user */
  user: { id: string; name?: string };
  /**
   * Name the requesting device gave itself: chosen by the caller and never verified, to show as a claim only
   */
  hostname?: string;
  /**
   * Device flow: what the server knows of the device authorization request. The client cannot be authenticated in
   * this flow, so the code is the only link between the request and the device in front of the user
   */
  device?: {
    /** Code the device displays, `XXXX-XXXX` */
    userCode: string;
    /** Address the request came from, as seen by the server */
    requestedFrom?: string;
    /** Time of the request (ms since epoch) */
    requestedAt?: number;
  };
  /**
   * Protected resources (absolute URIs) the tokens may be issued for: the one they are bound to first, then the others
   * the family may mint tokens for; empty for the application audience only
   */
  resources: string[];
  /** Requested operations the user can call, by first segment */
  operations: {
    group: string;
    ids: {
      id: string;
      summary?: string;
      /** Named exactly by the request, or granted by a remembered consent: never an operation of a wildcard */
      preselected: boolean;
      alreadyAllowed?: boolean;
      /** Wildcard of the request (`Task.*`) the operation comes from, absent when the request names it exactly */
      wildcard?: string;
    }[];
  }[];
  /** A refresh token is requested */
  offlineAccess: boolean;
  /** The decision can be remembered */
  rememberable: boolean;
  /** CSRF token to send back with the decision */
  csrf: string;
}

/** Successful token endpoint response (RFC 6749 §5.1) */
export interface TokenResponse {
  /**
   * Access token
   */
  access_token: string;
  /**
   * Token type
   */
  token_type: "Bearer";
  /** Access token lifetime (s) */
  expires_in: number;
  /** Granted scope */
  scope: string;
  /** Only when `offline_access` is granted */
  refresh_token?: string;
}

/**
 * Return the error for an authorization code that cannot be exchanged: one description for every cause
 * @returns the error for an authorization code that cannot be exchanged: one description for every cause
 */
export function invalidCode(): OAuthError {
  return new OAuthError("invalid_grant", "Invalid authorization code");
}

/**
 * Return true when equal, compared in constant time
 * @param a - received secret
 * @param b - expected secret
 * @returns true when equal, compared in constant time
 */
export function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Check whether resource URI
 * @param value - configured resource
 * @returns true when it is an absolute http(s) URI without fragment (RFC 8707 §2)
 */
export function isResourceUri(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.hash && !value.includes("#");
  } catch {
    return false;
  }
}

/**
 * Configure with query
 * @param url - base URL, possibly with a query
 * @param params - parameters to append, undefined values are skipped
 * @returns the URL with the parameters
 */
export function withQuery(url: string, params: Record<string, string | undefined>): string {
  const query = new URLSearchParams(
    Object.entries(params).filter((e): e is [string, string] => e[1] !== undefined)
  ).toString();
  return query ? `${url}${url.includes("?") ? "&" : "?"}${query}` : url;
}

/**
 * The public origin of a server, for the URLs it gives to its clients: the configured one. Without one, the origin
 * of a request to a loopback host is accepted (development), and any other request is refused: its `Host` header is
 * chosen by the caller
 * @param ctx - web context of the request
 * @param configured - configured public URL
 * @param missing - message of the refusal
 * @returns the origin, without trailing slash
 * @throws ServiceUnavailable when nothing is configured and the request is not for a loopback host
 */
export function trustedOrigin(ctx: WebContext, configured: string | undefined, missing: string): string {
  if (configured) return configured.replace(/\/$/, "");
  const origin = ctx.getHttpContext().getAbsoluteUrl("/");
  // A malformed Host header does not parse
  if (!LOOPBACK_HOSTS.includes(URL.parse(origin)?.hostname ?? "")) throw new WebdaError.ServiceUnavailable(missing);
  return origin.replace(/\/$/, "");
}

/** Shown to the browser when the server has no public URL for the address of the request */
export const NOT_CONFIGURED = "This server is not configured for this address. Contact its administrator.";

/**
 * Return the identity carried by the issued tokens
 * @param session - logged-in session
 * @returns the identity carried by the issued tokens
 */
export function identityOf(session: Session): GrantIdentity {
  return {
    userId: session.userId!,
    identId: session.identUsed!,
    provider: session.provider,
    amr: session.amr ?? [],
    ...(session.mfaAt !== undefined ? { mfaAt: session.mfaAt } : {}),
    ...(session.authAt !== undefined ? { authAt: session.authAt } : {}),
    ...(session.hadUser ? { hadUser: true } : {}),
    ...(session.mfaVerifications && Object.keys(session.mfaVerifications).length > 0
      ? { mfaVerifications: session.mfaVerifications }
      : {}),
    mfa: session.mfa ?? "none",
    consentedAt: Date.now()
  };
}

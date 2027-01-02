import { formatScope, type ReadOnly, useContext, type WebContext, WebdaError } from "@webda/core";
import { countAttempts, recordAttempt } from "../attempts.js";
import { formatUserCode, generateUserCode, normalizeUserCode, randomToken, sha256 } from "../devicecode.js";
import { OAuthError } from "../errors.js";
import { OAuthDeviceCode } from "../models.model.js";
import { consentHtml, deviceHtml, resultHtml } from "../pages.js";
import { type PendingRequest, PENDING_TTL, writePending } from "../pending.js";
import {
  DEVICE_AUTHORIZATION_IP_LIMIT,
  LOOKUP_IP_FAILURES,
  LOOKUP_SESSION_FAILURES,
  LOOKUP_WINDOW,
  PENDING_COOKIE,
  TOKEN_HEADERS,
  USER_CODE_ATTEMPTS
} from "./types.js";

/**
 * Device authorization endpoint (RFC 8628 §3.1, §3.2): `client_id`, `scope?`, `hostname?`. Every response, errors
 * included, is JSON and never cached.
 *
 * Rate limited: 20 requests per client IP in 10 minutes, then `429` with `{"error": "slow_down"}`
 * @param ctx - web context
 */
export async function deviceAuthorization(this: any, ctx: WebContext): Promise<void> {
  let status = 200;
  let payload: Record<string, string | number>;
  try {
    // Unauthenticated and storing a device code: rate limited per client IP
    const key = this.addressKey(ctx);
    const now = Date.now();
    if (countAttempts(this.deviceRequests, key, now, LOOKUP_WINDOW) >= DEVICE_AUTHORIZATION_IP_LIMIT) {
      throw new OAuthError("slow_down", "Too many device authorization requests", 429);
    }
    recordAttempt(this.deviceRequests, [key], now);
    const body = await this.tokenBody(ctx);
    const client = await this.deviceClient(body.client_id);
    if (!client) throw new OAuthError("unauthorized_client", "The client may not use the device authorization grant");
    const scope = this.requestedScope(client, body.scope);
    // Bound to no resource; the client configuration may allow others
    const { resources } = this.resolveResources(ctx, client, []);
    const secret = randomToken(32);
    const ttl = this.parameters.deviceCodeTtl;
    const userCode = await this.createDeviceCode({
      secretHash: sha256(secret),
      clientId: client.id,
      requestedScope: formatScope(scope),
      status: "pending",
      hostname: this.cleanHostname(body.hostname),
      requestIp: ctx.getHttpContext()?.getClientIp(),
      createdAt: now,
      resources,
      expiresAt: Date.now() + ttl * 1000,
      interval: this.parameters.devicePollInterval
    });
    const formatted = formatUserCode(userCode);
    payload = {
      device_code: `${userCode}.${secret}`,
      user_code: formatted,
      // No verification_uri_complete: the user types the code read on the device, a link never carries it
      verification_uri: this.pageUrl(ctx, "device"),
      expires_in: ttl,
      interval: this.parameters.devicePollInterval
    };
  } catch (err) {
    const oauth = this.toOAuthError(err);
    status = oauth.getResponseCode();
    payload = oauth.toJSON();
  }
  ctx.writeHead(status, TOKEN_HEADERS);
  ctx.write(JSON.stringify(payload));
}

/**
 * Return a random user code
 * @returns a random user code
 */
export function newUserCode(this: any): string {
  return generateUserCode();
}

/**
 * Store a device code under a free user code: a drawn code already taken is drawn again, a bounded number of times
 * @param data - the device code but its user code
 * @returns the user code
 */
export async function createDeviceCode(this: any, data: Omit<Partial<OAuthDeviceCode>, "userCode">): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    const userCode = this.newUserCode();
    try {
      await OAuthDeviceCode.create({ ...data, userCode } as any);
      return userCode;
    } catch (err) {
      // The create failed on an existing record: draw again
      if (attempt >= USER_CODE_ATTEMPTS || !(await OAuthDeviceCode.ref(userCode).exists())) throw err;
    }
  }
}

/**
 * Bind a device code typed by the user to the browser: the pending request then goes through the consent page, which
 * is never skipped for the device flow.
 *
 * Rate limited on failures: 5 per browser session and 20 per client IP in 10 minutes. Every failure (malformed,
 * unknown, expired or already decided code) is the same `404`
 * @param userCode - code displayed by the device, case, spaces and dashes ignored
 * @returns the consent page
 */
export async function deviceLookup(this: any, userCode: string): Promise<{ redirect: string }> {
  const ctx = useContext<WebContext>();
  const session = ctx.getSession();
  // A bearer (scoped) session cannot consent: consent comes from a browser session
  if (!session?.isLogged() || session.scopes !== undefined) throw new WebdaError.Unauthorized("Login required");
  const keys = [`session:${session.uuid ?? `user:${session.userId}`}`, this.addressKey(ctx)];
  const now = Date.now();
  if (
    this.countLookupFailures(keys[0], now) >= LOOKUP_SESSION_FAILURES ||
    this.countLookupFailures(keys[1], now) >= LOOKUP_IP_FAILURES
  ) {
    throw new WebdaError.TooManyRequests("Too many attempts");
  }
  // Counted before the lookup, so concurrent attempts are all counted; withdrawn on success
  this.recordLookupFailure(keys, now);
  const code = normalizeUserCode(userCode);
  let device: ReadOnly<OAuthDeviceCode> | undefined;
  if (code) {
    const ref = OAuthDeviceCode.ref(code);
    device = (await ref.exists()) ? await ref.get() : undefined;
  }
  if (!device || device.status !== "pending" || !(device.expiresAt > Date.now())) {
    throw new WebdaError.NotFound("Unknown or expired code");
  }
  this.withdrawLookupFailure(keys, now);
  const pending: PendingRequest = {
    flow: "device",
    clientId: device.clientId,
    scope: device.requestedScope,
    hostname: device.hostname,
    resources: device.resources ?? undefined,
    userCode: device.userCode,
    userId: session.userId,
    csrf: randomToken(24),
    expires: Math.min(Date.now() + PENDING_TTL * 1000, device.expiresAt)
  };
  if (!(await writePending(ctx, PENDING_COOKIE, this.pendingPath(ctx), pending))) {
    throw new WebdaError.BadRequest("Authorization request is too large");
  }
  return { redirect: this.pageUrl(ctx, "consent") };
}

/**
 * Count lookup failures
 * @param key - rate limit key
 * @param now - current time
 * @returns failed lookups of the key in the window
 */
export function countLookupFailures(this: any, key: string, now: number): number {
  return countAttempts(this.lookupFailures, key, now, LOOKUP_WINDOW);
}

/**
 * Record lookup failure
 * @param keys - rate limit keys
 * @param now - time of the failure
 */
export function recordLookupFailure(this: any, keys: string[], now: number): void {
  recordAttempt(this.lookupFailures, keys, now);
}

/**
 * Perform withdraw lookup failure
 * @param keys - rate limit keys
 * @param time - time of the failure recorded for the attempt
 */
export function withdrawLookupFailure(this: any, keys: string[], time: number): void {
  for (const key of keys) {
    const times = this.lookupFailures.get(key);
    const index = times?.lastIndexOf(time) ?? -1;
    if (index >= 0) times!.splice(index, 1);
  }
}

/**
 * Forget the failed lookups out of the window
 * @param now - current time
 */
export function pruneLookupFailures(this: any, now: number): void {
  for (const attempts of [this.lookupFailures, this.deviceRequests]) {
    for (const key of [...attempts.keys()]) countAttempts(attempts, key, now, LOOKUP_WINDOW);
  }
  const window = this.parameters.registrationRateWindow * 1000;
  for (const key of [...this.registrationRequests.keys()]) {
    countAttempts(this.registrationRequests, key, now, window);
  }
  this.clients.prune(now);
}

/**
 * Built-in consent page: renders OAuth.Consent.Get, sends OAuth.Consent.Decide
 * @param ctx - web context
 */
export async function consentPage(this: any, ctx: WebContext): Promise<void> {
  if (!this.checkAddress(ctx)) return;
  const login = this.loginLocation(this.pageUrl(ctx, "consent"), true);
  this.writePage(ctx, 200, (nonce: string) => consentHtml(this.pendingPath(ctx), nonce, login));
}

/**
 * Built-in device code entry page: sends OAuth.Device.Lookup, which needs a signed-in browser. A signed-out browser
 * goes to the configured login page first, which brings it back here. The code is always typed by the user: the
 * page takes none from its URL
 * @param ctx - web context
 * @returns once the response is written
 */
export async function devicePage(this: any, ctx: WebContext): Promise<void> {
  if (!this.checkAddress(ctx)) return;
  const session = ctx.getSession();
  if (!session?.isLogged() || session.scopes !== undefined) {
    const back = `${this.issuer(ctx)}${this.parameters.url}/device`;
    return this.redirect(ctx, this.loginLocation(back));
  }
  this.writePage(ctx, 200, (nonce: string) => deviceHtml(this.pendingPath(ctx), nonce));
}

/**
 * Built-in result page
 * @param ctx - web context
 */
export async function resultPage(this: any, ctx: WebContext): Promise<void> {
  const status = this.queryParameter(ctx, "status") ?? "error";
  this.writePage(ctx, 200, () => resultHtml(status, this.queryParameter(ctx, "error")));
}

import {
  callOperation,
  canCallOperation,
  collapse,
  expand,
  formatScope,
  intersect,
  listOperations,
  OFFLINE_ACCESS,
  operationGlobs,
  parseScope,
  ReauthenticationRequired,
  type Scope,
  scopeMatches,
  union,
  useContext,
  type WebContext,
  WebdaError
} from "@webda/core";
import { formatUserCode, randomToken, sha256 } from "../devicecode.js";
import { type GrantIdentity, OAuthCode, OAuthDeviceCode, OAuthGrant } from "../models.model.js";
import { errorHtml, MAX_ECHO, newNonce, pageHeaders } from "../pages.js";
import { type OAuthClient } from "../parameters.js";
import { type PendingRequest, readPending, writePending } from "../pending.js";
import {
  type ConsentRequest,
  identityOf,
  LOCAL_APPLICATION,
  NOT_CONFIGURED,
  PENDING_COOKIE,
  sameSecret,
  withQuery
} from "./types.js";

/**
 * Pending consent request of the browser
 * @returns the request to display
 */
export async function consentGet(this: any): Promise<ConsentRequest> {
  const ctx = useContext<WebContext>();
  const pending = await this.requirePending(ctx);
  const client = await this.clients.getForPending(pending.clientId, this.addressKey(ctx));
  if (!client) throw new WebdaError.BadRequest("Unknown client");
  const requested = parseScope(pending.scope);
  const ops = listOperations();
  const remote = this.isRemoteResource(ctx, pending.resource);
  const callable = remote ? this.remoteEntries(requested) : await this.callableOperations(ctx, requested);
  const userId = ctx.getSession().userId!;
  // Consent is never skipped for the device flow, the remembered scope only pre-selects in the code flow; it is
  // never used for a remote resource
  const remembered = pending.flow === "code" && !remote ? await this.rememberedScope(userId, client.id) : undefined;
  // The decision adds to the remembered grant (step-up): its operations outside the request are carried into the
  // token too, so they are listed as well, bounded by what the client may still be granted
  let carried: string[] = [];
  if (remembered) {
    let kept = remembered.filter((s: string) => s !== OFFLINE_ACCESS);
    if (client.allowedScopes !== undefined) kept = intersect(kept, parseScope(client.allowedScopes));
    carried = (await this.callableOperations(ctx, kept)).filter((id: string) => !callable.includes(id));
  }
  const groups = new Map<string, ConsentRequest["operations"][number]>();
  for (const id of [...callable, ...carried]) {
    const group = id.split(".")[0];
    if (!groups.has(group)) groups.set(group, { group, ids: [] });
    // An entry of a remote resource may be a wildcard itself
    const named = requested.includes(id) && !id.includes("*");
    groups.get(group)!.ids.push({
      id,
      summary: ops[id]?.summary,
      // An operation only reached through a wildcard is left to the user
      preselected: remembered ? scopeMatches(remembered, id) : named,
      wildcard: named ? undefined : requested.find(s => s === id || (s.includes("*") && scopeMatches([s], id))),
      // Comes from the remembered grant: the decision cannot withdraw it
      alreadyAllowed: remembered && scopeMatches(remembered, id) ? true : undefined
    });
  }
  return {
    flow: pending.flow,
    client: {
      id: client.id,
      name: client.name,
      logo: client.logo,
      uri: client.client_uri,
      host: client.registered ? this.redirectHost(pending.redirectUri) : this.metadataHost(client, pending.redirectUri),
      verified: this.isConfigured(client),
      published: client.metadataDocument === true
    },
    user: { id: userId },
    hostname: pending.hostname,
    device: pending.flow === "device" ? await this.deviceFacts(pending.userCode!) : undefined,
    resources: this.grantResources(pending),
    operations: [...groups.values()],
    offlineAccess: requested.includes(OFFLINE_ACCESS),
    rememberable: pending.flow === "code" && !remote && this.parameters.rememberConsent,
    csrf: pending.csrf
  };
}

/**
 * What the server recorded of a device authorization request
 * @param userCode - user code of the pending request
 * @returns the code as the device displays it, the address and the time of the request
 */
export async function deviceFacts(this: any, userCode: string): Promise<ConsentRequest["device"]> {
  const device = await OAuthDeviceCode.ref(userCode).getOrNull();
  return {
    userCode: formatUserCode(userCode),
    requestedFrom: device?.requestIp ?? undefined,
    requestedAt: device?.createdAt ?? undefined
  };
}

/**
 * Return the host publishing a metadata document client, undefined for the others
 * @param client - requesting client
 * @param redirectUri - redirect URI of the pending request
 * @returns the host publishing a metadata document client, undefined for the others
 */
export function metadataHost(this: any, client: OAuthClient, redirectUri?: string): string | undefined {
  if (!client.metadataDocument) return undefined;
  const docHost = new URL(client.id).host;
  const redirHost = this.redirectHost(redirectUri);
  return redirHost && redirHost !== docHost && redirHost !== "local application"
    ? `${docHost} (redirects to ${redirHost})`
    : docHost;
}

/**
 * Return where an unverified client redirects: its host, or "local application" for loopback and private-use
 * @param redirectUri - redirect URI of the pending request
 * @returns where an unverified client redirects: its host, or "local application" for loopback and private-use
 * scheme redirects
 */
export function redirectHost(this: any, redirectUri: string | undefined): string | undefined {
  if (!redirectUri) return undefined;
  try {
    const url = new URL(redirectUri);
    if (url.protocol !== "http:" && url.protocol !== "https:") return LOCAL_APPLICATION;
    if (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
      return LOCAL_APPLICATION;
    }
    return url.host;
  } catch {
    return undefined;
  }
}

/**
 * Record the user's decision on the pending request
 * @param allow - grant or deny
 * @param operations - selected operation ids
 * @param csrf - token from OAuth.Consent.Get
 * @param remember - remember the consent for this client
 * @returns where the browser goes next
 */
export async function consentDecide(
  this: any,
  allow: boolean,
  operations: string[],
  csrf: string,
  remember?: boolean
): Promise<{ redirect: string }> {
  const ctx = useContext<WebContext>();
  const pending = await this.requirePending(ctx);
  if (typeof csrf !== "string" || !sameSecret(csrf, pending.csrf)) {
    throw new WebdaError.Forbidden("Invalid CSRF token");
  }
  if (allow !== true) {
    await this.clearPending(ctx);
    if (pending.flow === "device") {
      await this.denyDevice(pending);
      return { redirect: withQuery(this.pageUrl(ctx, "result"), { status: "error", error: "access_denied" }) };
    }
    const iss = this.issuer(ctx);
    return { redirect: withQuery(pending.redirectUri!, { error: "access_denied", state: pending.state, iss }) };
  }
  const requested = parseScope(pending.scope);
  const remote = this.isRemoteResource(ctx, pending.resource);
  const callable = remote ? this.remoteEntries(requested) : await this.callableOperations(ctx, requested);
  // Only operation ids both requested and callable by the user: never a glob; the grant is these plus the
  // still-valid remembered grant (code flow), narrowed to what the client may still be granted. For a remote
  // resource, only requested entries
  const selected = (Array.isArray(operations) ? operations : []).filter(
    (id): id is string => typeof id === "string" && callable.includes(id)
  );
  // A requested glob is kept only when every delegable operation it matches is selected, callable or not: a glob
  // covering operations the user never saw (a later role) would silently widen the grant
  let granted = remote ? [...new Set(selected)] : collapse(selected, requested, this.delegableOperations());
  const client = await this.clients.getForPending(pending.clientId, this.addressKey(ctx));
  if (!client) throw new WebdaError.BadRequest("Unknown client");
  const identity = identityOf(ctx.getSession());
  // Step-up: the still-valid remembered grant is kept, whether or not the new decision is remembered.
  // offline_access is never carried over: a refresh token is issued only when this request asked for it
  if (pending.flow === "code" && !remote) {
    const earlier = await this.rememberedScope(identity.userId, pending.clientId);
    if (earlier) {
      granted = union(
        earlier.filter((s: string) => s !== OFFLINE_ACCESS),
        granted
      );
    }
  }
  // After the union: an administrator narrowing the client also narrows what was remembered
  if (client.allowedScopes !== undefined) granted = intersect(granted, parseScope(client.allowedScopes));
  if (!operationGlobs(granted).length) throw new WebdaError.BadRequest("Select at least one operation");
  if (requested.includes(OFFLINE_ACCESS)) granted.push(OFFLINE_ACCESS);
  await this.clearPending(ctx);
  if (pending.flow === "device") {
    await this.approveDevice(pending, identity, granted);
    return { redirect: withQuery(this.pageUrl(ctx, "result"), { status: "success", client: pending.clientId }) };
  }
  if (remember === true && !remote && this.parameters.rememberConsent) {
    await this.remember(identity.userId, pending.clientId, granted);
  }
  return { redirect: await this.codeRedirect(ctx, pending, identity, granted) };
}

/**
 * The pending request of a browser session, bound to its user
 * @param ctx - web context
 * @returns the pending request
 * @throws Unauthorized without a browser (cookie) session logged in
 * @throws ReauthenticationRequired when the request asked for a more recent login
 * @throws BadRequest without a pending request
 * @throws Forbidden when the request belongs to another user
 */
export async function requirePending(this: any, ctx: WebContext): Promise<PendingRequest> {
  const session = ctx.getSession();
  if (!this.isBrowserSession(session)) throw new WebdaError.Unauthorized("Login required");
  const pending = await readPending(ctx, PENDING_COOKIE);
  if (!pending) throw new WebdaError.BadRequest("No pending authorization request");
  // Before the request is bound to the user: another one may log in
  if (!this.isLoginRecent(session, pending)) throw new ReauthenticationRequired();
  if (pending.userId === undefined) {
    // Started before the login: bind it to the user who reviews it
    pending.userId = session.userId;
    if (!(await writePending(ctx, PENDING_COOKIE, this.pendingPath(ctx), pending))) {
      throw new WebdaError.BadRequest("Authorization request is too large");
    }
  } else if (pending.userId !== session.userId) {
    throw new WebdaError.Forbidden("The authorization request belongs to another user");
  }
  return pending;
}

/**
 * Clear pending
 * @param ctx - web context
 */
export async function clearPending(this: any, ctx: WebContext): Promise<void> {
  await writePending(ctx, PENDING_COOKIE, this.pendingPath(ctx), undefined);
}

/**
 * Return the requested operations the user can call, in registration order
 * @param ctx - web context of the user
 * @param requested - requested scope
 * @returns the requested operations the user can call, in registration order
 */
export async function callableOperations(this: any, ctx: WebContext, requested: Scope): Promise<string[]> {
  const callable: string[] = [];
  for (const id of expand(requested, this.delegableOperations())) {
    if (await canCallOperation(ctx, id)) callable.push(id);
  }
  return callable;
}

/**
 * Remember the consent of a user for a client, adding to the previous one when still valid
 * @param userId - user
 * @param clientId - client
 * @param scope - granted scope
 */
export async function remember(this: any, userId: string, clientId: string, scope: Scope): Promise<void> {
  const uuid = `${userId}:${clientId}`;
  const now = Date.now();
  const update = {
    scope: formatScope(scope),
    lastUsedAt: now,
    expiresAt: now + this.parameters.rememberConsentTtl * 1000
  };
  const ref = OAuthGrant.ref(uuid);
  if (await ref.exists()) {
    const existing = await ref.get();
    if (existing.expiresAt > now) update.scope = formatScope(union(parseScope(existing.scope), scope));
    await ref.patch(update);
  } else {
    await OAuthGrant.create({ uuid, userId, clientId, createdAt: now, ...update } as any);
  }
}

/**
 * Return the client redirect carrying a new authorization code
 * @param ctx - web context
 * @param pending - approved request
 * @param identity - identity of the user
 * @param scope - granted scope
 * @returns the client redirect carrying a new authorization code
 */
export async function codeRedirect(
  this: any,
  ctx: WebContext,
  pending: PendingRequest,
  identity: GrantIdentity,
  scope: Scope
): Promise<string> {
  const code = await this.issueCode(pending, identity, scope);
  return withQuery(pending.redirectUri!, { code, state: pending.state, iss: this.issuer(ctx) });
}

/**
 * Issue an authorization code for an approved request and redirect to the client
 * @param ctx - web context
 * @param pending - pending request
 * @param scope - granted scope
 */
export async function approveCode(this: any, ctx: WebContext, pending: PendingRequest, scope: Scope): Promise<void> {
  this.redirect(ctx, await this.codeRedirect(ctx, pending, identityOf(ctx.getSession()), scope));
}

/**
 * Create an authorization code, stored hashed
 * @param pending - pending request
 * @param identity - identity of the user
 * @param scope - granted scope
 * @returns the code
 */
export async function issueCode(
  this: any,
  pending: PendingRequest,
  identity: GrantIdentity,
  scope: Scope
): Promise<string> {
  const code = randomToken(32);
  await OAuthCode.create({
    hash: sha256(code),
    clientId: pending.clientId,
    redirectUri: pending.redirectUri!,
    codeChallenge: pending.codeChallenge!,
    scope: formatScope(scope),
    identity,
    name: await this.familyName(pending),
    resource: pending.resource,
    resources: pending.resources,
    expiresAt: Date.now() + this.parameters.codeTtl * 1000
  } as any);
  return code;
}

/**
 * Return display name of the refresh family, e.g. "Webda CLI on remi-mbp"
 * @param pending - approved request
 * @returns display name of the refresh family, e.g. "Webda CLI on remi-mbp"
 */
export async function familyName(this: any, pending: PendingRequest): Promise<string> {
  const client = await this.clients.getForPending(pending.clientId);
  const name = client?.name ?? pending.clientId;
  return pending.hostname ? `${name} on ${pending.hostname}` : name;
}

/**
 * Approve a pending device authorization: compare-and-set of its status from `pending`, so a code is decided once
 * @param pending - pending request
 * @param identity - identity of the user
 * @param scope - granted scope
 * @throws BadRequest when the device code is gone, expired or already decided
 */
export async function approveDevice(
  this: any,
  pending: PendingRequest,
  identity: GrantIdentity,
  scope: Scope
): Promise<void> {
  const decided = await this.decideDevice(pending, {
    status: "approved",
    identity,
    grantedScope: formatScope(scope),
    name: await this.familyName(pending)
  });
  if (!decided) throw new WebdaError.BadRequest("The device authorization is no longer pending");
}

/**
 * Deny a pending device authorization; a device code gone, expired or already decided is left as it is
 * @param pending - pending request
 */
export async function denyDevice(this: any, pending: PendingRequest): Promise<void> {
  await this.decideDevice(pending, { status: "denied" });
}

/**
 * Return false when the device code is gone, expired, of another client or no longer pending
 * @param pending - pending device request
 * @param update - decision
 * @returns false when the device code is gone, expired, of another client or no longer pending
 */
export async function decideDevice(
  this: any,
  pending: PendingRequest,
  update: Partial<OAuthDeviceCode>
): Promise<boolean> {
  const ref = OAuthDeviceCode.ref(pending.userCode!);
  if (!(await ref.exists())) return false;
  const stored = await ref.get();
  if (stored.clientId !== pending.clientId || !(stored.expiresAt > Date.now())) return false;
  try {
    await ref.patch(update as any, "status" as any, "pending");
    return true;
  } catch (err) {
    if (!this.isConditionFailure(err) && (await ref.exists())) throw err;
    return false;
  }
}

/**
 * Redirect without caching
 * @param ctx - web context
 * @param url - target
 */
export function redirect(this: any, ctx: WebContext, url: string): void {
  ctx.setHeader("Cache-Control", "no-store");
  ctx.redirect(url);
}

/**
 * Redirect to a validated URI with extra query parameters, keeping its own
 * @param ctx - web context
 * @param uri - validated redirect URI
 * @param params - parameters, undefined values are skipped
 */
export function redirectWith(
  this: any,
  ctx: WebContext,
  uri: string,
  params: Record<string, string | undefined>
): void {
  const query = new URLSearchParams(
    Object.entries(params).filter((e): e is [string, string] => e[1] !== undefined)
  ).toString();
  this.redirect(ctx, query ? `${uri}${uri.includes("?") ? "&" : "?"}${query}` : uri);
}

/**
 * Check that the server has a public URL for the address of a page request; otherwise render a page telling the
 * user, and log the reason for the administrator
 * @param ctx - web context
 * @returns false when the response is written
 */
export function checkAddress(this: any, ctx: WebContext): boolean {
  try {
    this.issuer(ctx);
    return true;
  } catch (err) {
    this.log("WARN", (err as Error).message);
    this.errorPage(ctx, 503, NOT_CONFIGURED);
    return false;
  }
}

/**
 * Render an error to the browser, without redirecting
 * @param ctx - web context
 * @param status - HTTP status
 * @param message - message, never derived from the request
 */
export function errorPage(this: any, ctx: WebContext, status: number, message: string): void {
  this.writePage(ctx, status, () => errorHtml(message));
}

/**
 * Write a built-in page: not cached, not framed, only its nonce-bound script runs
 * @param ctx - web context
 * @param status - HTTP status
 * @param render - render the page with the nonce of its script
 */
export function writePage(this: any, ctx: WebContext, status: number, render: (nonce: string) => string): void {
  const nonce = newNonce();
  ctx.writeHead(status, pageHeaders(nonce));
  ctx.write(render(nonce));
}

/**
 * Serve a browser operation on its route: called through core, so input validation and the operation authorizers
 * apply as on any transport
 * @param ctx - web context
 * @param operationId - operation
 */
export async function browserOperation(this: any, ctx: WebContext, operationId: string): Promise<void> {
  await callOperation(ctx, operationId);
}

/**
 * Query parameter
 * @param ctx - web context
 * @param name - query parameter
 * @returns its value, capped, undefined when absent or not a string
 */
export function queryParameter(this: any, ctx: WebContext, name: string): string | undefined {
  const value = ctx.parameter(name);
  return typeof value === "string" ? value.slice(0, MAX_ECHO) : undefined;
}

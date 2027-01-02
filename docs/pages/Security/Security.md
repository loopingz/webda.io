---
sidebar_position: 10
---

# Security

Webda v4 is **hardened by default** across transport, authentication, authorization, data serialization, and
deployment. Start with the [Production Hardening Checklist](./ProductionHardening.md) before going live. This page
gives the rules that apply everywhere; each topic has its dedicated guide below.

## Input sanitization

HTML tags are stripped from every string of the request body when it is read from the context. It prevents
[Stored XSS](https://portswigger.net/web-security/cross-site-scripting/stored):

```typescript fragment
const input = await ctx.getInput();
```

`getRequestBody()` is an alias kept for compatibility: it is asynchronous too. An operation input schema relaxes the
rule for one attribute with `x-webda-sanitize` (`none`, `html` or `markdown`), and server code reads the body as
received with `getInput({ raw: true })`.

## Permissions

A model is reachable by a client only through operations, and every transport (REST, GraphQL, gRPC, MCP, offline
sync) asks the same checks: the `canAct` of the model, its permission query for lists, and `@Restrict`. A model
without `canAct` is refused everywhere. The execution context carries the caller: `useContext().getCurrentUserId()`.

These checks protect what clients do. Code that loads or saves a model directly (`Model.ref(key).get()`, `save()`,
a link that is followed) is not checked: a service that serves an object it loaded itself asks the permission
itself.

## Attributes that never leave the server

There is no global mode for this: each attribute says what it is, see [Models](../Concepts/Models/Models.md).

- `@serverOnly`: left out of what clients receive (`toDTO()`), removed from what they send, and refused in the
  filters, the ordering and the field lists of their queries.
- `@readOnly`: removed from what clients send.
- `@critical` ([critical attributes](../Concepts/Models/Models.md#critical-attributes)), for credentials and key
  material: also left out of the JSON form of the model, of a spread and of the logs.

The name of an attribute protects nothing: a `_` or `__` prefix is a naming habit, not a rule.

Both tags also apply below an attribute, in the properties of an object it holds
(`profile: { name: string; /** @readOnly */ verifiedAt?: Date }`). An update or a patch replaces an attribute by the
value a client sends, which never has these properties: the server copies them from the stored object first, on REST,
GraphQL, gRPC and MCP alike, so a client can neither set nor erase them. Objects are followed at any depth, and the
entries of a record by their key.

An item of a list is the stored item at the same place, and with the same `uuid` (or `id`) when the items declare
one: it keeps what the stored item holds. A new item has nothing to keep. A stored item that holds one of these
values must be written again at its place: a list that removes it, moves it or puts another item there is refused
with a `400`, as the value would be erased without the client knowing it exists. So a client can edit and append to
such a list, and remove the items the server wrote nothing in; removing or reordering the others is for an operation
of yours, whose code writes the model and is not concerned. The items of a list of lists are not matched: such a
list is refused as soon as it holds one of these values.

The attributes a `ModelsMapped` relation fills are copies the [Mapper](../Concepts/Models/Models.md) maintains: they
are removed from what clients send, on a create as on an update.

## Abuse protection & CAPTCHA

Use [@webda/fail2ban](../Modules/fail2ban/README.md) to detect brute-force or scanning activity across transports, apply IP/user bans, and require CAPTCHA challenges (Google reCAPTCHA, Cloudflare Turnstile, hCaptcha, or custom providers) via `CaptchaService`.

## Security Guides

| Topic | Guide |
| --- | --- |
| **Production Checklist** | [Production Hardening Checklist](./ProductionHardening.md) — required settings and multi-replica shared stores |
| **Operations** | [Running in production](../Deployments/Production.md) — starting the server, limits, health, graceful stop, logs and metrics |
| **Authentication & MFA** | [Authentication](./Authentication.md) — email/password, OAuth providers, TOTP/SMS MFA, account linking |
| **Session Cookies** | [Cookie Configuration](./CookieConfiguration.md) — signed/encrypted cookies, `SameSite`, lifetimes, revocation |
| **CORS & CSRF** | [CORS](./CORS.md) — origin allowlists, preflight, and CSRF protection |
| **HTTP Server & Proxies** | [HTTP Server Security](./HttpServer.md) — `trustedProxies`, timeouts, `maxConnections`, HSTS/security headers |
| **mTLS** | [Client Certificates](./ClientCertificate.md) — mutual TLS and reverse-proxy client certificate forwarding |
| **Secrets & Keys** | [Configuration Secrets](./ConfigurationSecrets.md) — `webda config encrypt`, `SecretString`, KMS key wrapping |
| **API Signatures** | [Hawk Authentication](./Hawk.md) — HMAC request/response signing and distributed nonce replay protection |
| **Workload Identity** | [OIDC Verification](./OIDC.md) — trusting external OIDC issuers and cross-application JWT verification |
| **Delegated Authorization** | [OAuth 2.1 Server](../Modules/oauth/README.md) — PKCE, operation-scoped consent, device flow, token rotation |
| **Policy Authorization** | [IAM Policies](../Modules/iam/README.md) — AWS-IAM-style Allow/Deny policies with conditions |
| **Abuse Protection** | [Fail2Ban & CAPTCHA](../Modules/fail2ban/README.md) — IP/user rate-limiting, bans, Turnstile/hCaptcha/reCAPTCHA |

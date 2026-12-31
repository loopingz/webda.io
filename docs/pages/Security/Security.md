---
sidebar_position: 10
---

# Security

Webda includes some basic protection. This page gives the rules that apply everywhere; each topic has its page:

- [Authentication](./Authentication.md): sessions, password and OAuth providers, second factor
- [CORS](./CORS.md) and the [HTTP server](./HttpServer.md): accepted origins, request limits, timeouts
- [Cookies](./CookieConfiguration.md), [client certificates](./ClientCertificate.md), [Hawk](./Hawk.md) and
  [OIDC](./OIDC.md)
- [Configuration secrets](./ConfigurationSecrets.md): encrypted values, never `${...}` placeholders
- [Running in production](../Deployments/Production.md): the checklist of what to set before a deployment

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
entries of a record by their key. The items of a list have no identity: a list a client writes replaces the stored
one, with what its items held, so do not keep server-side values in the items of a list a client can write.

The attributes a `ModelsMapped` relation fills are copies the [Mapper](../Concepts/Models/Models.md) maintains: they
are removed from what clients send, on a create as on an update.

## Abuse protection & CAPTCHA

Use [@webda/fail2ban](../Modules/fail2ban/README.md) to detect brute-force or scanning activity across transports, apply IP/user bans, and require CAPTCHA challenges (Google reCAPTCHA, Cloudflare Turnstile, hCaptcha, or custom providers) via `CaptchaService`.

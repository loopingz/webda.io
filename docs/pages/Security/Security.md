---
sidebar_position: 10
---

# Security

Webda includes some basic protection

HTML tags are stripped by default when reading request from context.
It prevents [Stored XSS](https://portswigger.net/web-security/cross-site-scripting/stored)

```javascript
ctx.getRequestBody();
```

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

## Abuse protection & CAPTCHA

Use [@webda/fail2ban](../Modules/fail2ban/README.md) to detect brute-force or scanning activity across transports, apply IP/user bans, and require CAPTCHA challenges (Google reCAPTCHA, Cloudflare Turnstile, hCaptcha, or custom providers) via `CaptchaService`.

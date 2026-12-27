---
sidebar_label: "@webda/fail2ban"
---
# fail2ban

Fail2Ban abuse detection, IP/user rate-limiting and banning, and abstracted CAPTCHA validation for Webda.

## Features

- **Fail2BanService (`Webda/Fail2BanService`)**:
  - Registers an `OperationAuthorizer` and listens to `Webda.OperationSuccess`, `Webda.OperationFailure`, and `Webda.Result` (for HTTP 404 scanning) across REST, GraphQL, gRPC, MCP, WebSocket, and CLI.
  - Analyzes API abuse **per IP**, **per user**, **per IP+user**, or **per custom key** (`setKeyExtractor`).
  - Supports operation-level rules (`operations`, `errorCodes`, `statusCodes`, `countAllRequests`) and path-level rules (`paths`, `methods`, `statusCodes`).
  - Extensible via `registerAnalyzer(analyzer)` or subclassing.
  - IPv4 exact & CIDR allowlists (`allowIps`), user allowlists (`allowUsers`), `ignoreOperations`, and `ignorePaths`.
  - Pluggable storage (`Fail2BanStorage`), defaulting to `@webda/cache` (`CacheFail2BanStorage`).
  - CLI commands: `webda fail2ban status`, `webda fail2ban ban`, `webda fail2ban unban`.
  - A banned caller is refused before the input of the operation is read, unless a CAPTCHA can lift the ban: the token may be in the input, which is then validated first. A rule with `countAllRequests` counts a call once, whatever refuses it (permission, MFA, authorizer, `canAct`) or if it runs, but neither a call with an invalid input nor one stopped by a ban. The strike is recorded before the refusal is answered; a refusal waits at most one second for a slow storage.

- **CaptchaService (`Webda/CaptchaService`)**:
  - Built-in providers for **Google reCAPTCHA** (v2/v3 with `minScore` & `expectedAction`), **Cloudflare Turnstile**, and **hCaptcha**.
  - Supports custom HTTP endpoints (`verifyUrl`) or programmatic `registerProvider(name, provider)`.
  - Extracts tokens from `x-captcha-token` header, request body (`captchaToken`, `g-recaptcha-response`, `cf-turnstile-response`, `h-captcha-response`), or query parameter.
  - Integrates with `Fail2BanService` for `action: "captcha"` challenges and `requireCaptchaPaths`.

## Configuration Example (`webda.config.jsonc`)

```jsonc
{
  "services": {
    "CaptchaService": {
      "type": "Webda/CaptchaService",
      "provider": "cloudflare", // "google" | "cloudflare" | "hcaptcha" | custom
      "secret": "${secrets.CAPTCHA_SECRET}",
      "siteKey": "0x4AAAAAAA..."
    },
    "Fail2Ban": {
      "type": "Webda/Fail2BanService",
      "allowIps": ["127.0.0.1", "10.0.0.0/8"],
      "requireCaptchaPaths": ["^/auth/register$"],
      "rules": [
        {
          "id": "auth-bruteforce",
          "scope": "ip",
          "match": { "methods": ["POST"], "paths": ["^/auth/"], "statusCodes": [401, 403] },
          "maxAttempts": 5,
          "windowMs": 60000,
          "banDurationMs": 900000,
          "action": "captcha"
        }
      ]
    }
  }
}
```

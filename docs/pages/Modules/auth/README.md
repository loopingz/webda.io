---
sidebar_label: "@webda/auth"
---

# auth

Authentication for Webda: login providers, account linking, access/refresh tokens, email + password with verification
and recovery, and v3 data compatibility.

## Install

```bash
pnpm add @webda/auth
```

## Minimal configuration

```jsonc
{
  "services": {
    "Authentication": { "type": "Webda/Authentication" },
    "emailAuth": {
      "type": "Webda/EmailPasswordProvider",
      "mailer": "Mailer",
      "baseUrl": "https://api.example.com",
      // Required: the application does not start without them. Pages of your front end, which the emailed
      // links and the failed logins land on
      "redirects": {
        "failure": "https://app.example.com/login",
        "recover": "https://app.example.com/reset-password",
        "verified": "https://app.example.com/verified",
        "register": "https://app.example.com/register"
      }
    },
    "db": {
      "type": "MemoryStore",
      "models": ["Webda/User", "Webda/Ident", "Webda/RefreshToken", "Webda/LoginAttempts"]
    }
  }
}
```

## Documentation

- [Authentication](https://github.com/loopingz/webda.io/tree/main/docs/pages/Security/Authentication.md)
- [v3 to v4 migration](https://github.com/loopingz/webda.io/tree/main/docs/pages/Migration/Authentication-v3-to-v4.md)

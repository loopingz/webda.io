---
sidebar_position: 1
---

# Production Hardening Checklist

The security settings to verify before an application takes real traffic. Each item names the parameter, its default
and the value to set.

[Running in production](../Deployments/Production.md) is the operational side of this page: the command to start with,
the secrets of the configuration and the keys at rest, `website` and `trustedProxies`, the upload limits, Fail2Ban,
leader election, probes, logs and metrics. Nothing of it is repeated here: go through both pages.

Some protections need no setting: a model without `canAct()` is refused on every transport, the `@serverOnly` and
`@critical` attributes never leave the server, the session cookie is `HttpOnly` and signed, and a request sent by another
site that can change something is refused. The settings below are the
ones whose default is the permissive value, or that only you can choose.

## 1. Hardened defaults & multi-instance settings

Webda 4 ships hardened by default for fresh deployments. Verify that any temporary Webda 3 migration flags are off and
that multi-instance settings are configured:

| Parameter | Default | Production guidance |
| --- | --- | --- |
| `CryptoService.legacyTokens` | `false`: tokens and HMACs from earlier versions are refused | Keep `false` (enable temporarily only while v3 tokens are still in flight) |
| `CryptoService.legacyEncryption` | `false`: unbound ciphertexts from earlier versions are refused | Keep `false` (enable temporarily only until `webda crypto reencrypt` completes) |
| `Authentication.compatibility.v3` | `{ "v3": false }`: only v4 identity and password layouts are used | Keep `{ "v3": false }` (enable temporarily only while `webda auth migrate` runs) |
| `ContainerDeployer.user` | `"1000:1000"`: built OCI images run as non-root (`node`) | Keep `"1000:1000"` or another non-root UID/GID; set `""` only if the base image user is explicitly required |
| `Hawk.nonceModel` | not set: each instance remembers in memory the nonces it saw | `"Webda/HawkNonce"` with more than one instance, see [Replayed requests](./Hawk.md#replayed-requests) |

Run `webda crypto reencrypt` at least once per rotation period (`autoRotate`, 30 days), so that a retired key leaves no
value that only it can read. See [Upgrade and rollback](../Concepts/Services/CryptoService.md#upgrade-and-rollback)
and the [migration of the authentication data](../Migration/Authentication-v3-to-v4.md).

The generated Kubernetes manifests do not depend on `ContainerDeployer.user`: the CronJobs of
`webda kubernetes cronExport` and the Knative Services run as user `1000`, refuse `root`, drop every Linux capability,
disallow privilege escalation and use the `RuntimeDefault` seccomp profile.

## 2. Permissions & Data Exposure

- **Every model a client can reach defines `canAct()` and `getPermissionQuery()`**: without `canAct()` the answer is
  `403` on every transport (REST, GraphQL, gRPC, MCP, offline sync). Never leave a starter `return true` in production.
- **Mark private attributes explicitly**: `@serverOnly` for internal fields, `@readOnly` for the fields the server
  manages, and `@critical` for credentials and keys (excluded from JSON, spreads and logs). Do not rely on the `_` and
  `__` prefixes of Webda 3.
- **Check the caller in your own `@Operation` and `@Route` methods**: use `@Restrict` or test
  `useContext().getCurrentUserId()`. Calls made by your code (`Model.ref(key).get()`, `save()`) do not go through
  `canAct()`.

## 3. HTTP Transport

- **Keep connection & body limits enabled**: `HttpServer` defaults to `maxConnections: 1000`, `requestLimit: "10M"`,
  `connectionTimeout: 300000`, and `maxRequestsPerSocket: 10000`. Tune `maxConnections` for your instance size (set `0`
  only if an upstream proxy strictly bounds concurrency; see [HttpServer](./HttpServer.md)).
- **Serve over TLS**: over HTTPS, directly or behind a proxy of `trustedProxies`, `HttpServer` adds
  `Strict-Transport-Security` to `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN` and
  `Referrer-Policy`, which it always sends. See [Response headers](./HttpServer.md#response-headers).

## 4. Authentication, Sessions & Passwords

- **Set the public addresses**: `EmailPasswordProvider.baseUrl` is required to send any mail, and `OAuthServer.issuer`
  to answer a request that is not for a loopback host. A link is never built from the `Host` header of a request.
- **Keep scrypt password hashing**: `Password` hashes with scrypt (`cost: 15, parallelization: 3`) off the event loop
  and enforces a 1,024-byte ceiling to prevent KDF DoS: a longer password is refused when set and never matches,
  without a hash being computed.
- **Enforce MFA for privileged accounts**: add the `Webda/MFA` behavior (TOTP or SMS) to the user model. Adding an
  identity or an address to an account, or abandoning it, asks for a login younger than
  `Authentication.reauthMaxAge` (`300` seconds). See [Authentication](./Authentication.md) and
  [Cookies](./CookieConfiguration.md).

## 5. Shared state of several instances

A `MemoryStore` holds these models for one instance only. With more than one, map them to a store that every instance
reaches (PostgreSQL, MongoDB, DynamoDB, Firestore, Cosmos DB or Valkey):

| Component | Models | Why it must be shared |
| --- | --- | --- |
| Keys | `Webda/RegistryEntry` (the `Registry`) | Every instance signs and encrypts with the same keys, unless they are mounted with `keysFile`. |
| Sessions & revocation | `Webda/RefreshToken`, `Webda/RevokedAccess` | A logout or a password change ends the sessions on every instance. |
| Login throttling | `Webda/LoginAttempts` | The failed logins of an account or of an address are counted once, not by each instance. |
| OAuth 2.1 | `Webda/OAuthCode`, `Webda/OAuthDeviceCode`, `Webda/OAuthGrant`, `Webda/OAuthRegisteredClient` | A code, a consent or a registered client is known to the instance that answers `/token`. |
| Hawk | `Webda/ApiKey`, `Webda/HawkNonce` | A signed request is accepted once by all the instances within `timestampSkewSec` (60 seconds on each side). |

The bans and the counters of Fail2Ban are shared with `banStorage: "store"`, see
[Running in production](../Deployments/Production.md#abuse-protection).

## 6. Delegated Auth & Service-to-Service

- **OAuth 2.1 (`@webda/oauth`)**: `clientMetadataHosts` is empty by default, which accepts a Client ID Metadata
  Document from any public host: list the hosts of your clients, or set `clientMetadataDocuments: false` if they use
  none. The device flow is off until the built-in `webda-cli` client is listed in `clients`: list it only when a
  command line or a headless client needs it.
- **OIDC workload identity (`@webda/oidc`)**: every trusted issuer needs its `claims`, the conditions on its tokens:
  `"claims": {}` accepts every subject that the issuer signs. A `jwks_uri` must be `https://`; `http://` is accepted
  for a loopback host (`localhost`, `127.0.0.1`, `[::1]`) only when the configured `issuer` is itself loopback
  `http://`. See [Security](./OIDC.md#security).
- **Hawk (`@webda/hawk`)**: set `origins` on a key used from a browser, and leave it out of the others: a page gets a
  CORS answer only from a key that names its origin, and a key without `origins` is bound to no origin. See
  [Origins and cookies](./Hawk.md#origins-and-cookies).
- **CAPTCHA (`@webda/fail2ban`)**: configure a CAPTCHA provider (Cloudflare Turnstile, hCaptcha or reCAPTCHA) and
  name the public login and registration operations in `requireCaptchaOperations` or `requireCaptchaPaths`.

## 7. Cloud Storage

- **Storage endpoint allowlists**: When using S3 (`@webda/aws`) or GCS (`@webda/gcp`) with custom endpoints
  (MinIO, R2, custom domains), configure `allowedEndpoints` explicitly — a content URL can only select, with
  `?endpoint=`, an endpoint listed there (by default the service's own `endpoint` only), to prevent SSRF and
  credential leakage.
- **End-to-end encrypted fields**: for data the server itself must never read, use
  [Sealed Fields](../Concepts/Models/SealedFields.md) (`@webda/sealed-client`).

## Security Guides Index

- [Security Overview](./Security.md)
- [Authentication](./Authentication.md)
- [CORS](./CORS.md)
- [Client Certificates (mTLS)](./ClientCertificate.md)
- [HTTP Server Hardening](./HttpServer.md)
- [Configuration Secrets](./ConfigurationSecrets.md)
- [Cookie Configuration](./CookieConfiguration.md)
- [Hawk Authentication](./Hawk.md)
- [OIDC Workload Identity](./OIDC.md)
- [OAuth 2.1 Server](../Modules/oauth/README.md)
- [IAM Policies](../Modules/iam/README.md)
- [Fail2Ban & CAPTCHA](../Modules/fail2ban/README.md)
- [Sealed Fields (E2E Encryption)](../Concepts/Models/SealedFields.md)

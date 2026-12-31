---
sidebar_position: 1
---

# Production Hardening Checklist

Webda v4 ships **hardened by default**: models deny all client access unless `canAct()` permits it, `@serverOnly` and
`@critical` fields are stripped from responses and client queries, cookies are `HttpOnly` + `SameSite` + signed, CSRF
and `Origin` checks protect state-changing calls, `CryptoService` refuses legacy v3 formats, `Authentication` disables
v3 data compatibility, `HttpServer` caps concurrent connections, and OCI images run as non-root (`1000:1000`).

Before deploying to production — especially across **multiple replicas** — verify every item in this checklist.

## 1. Permissions & Data Exposure

- **Every client-exposed model defines `canAct()` and `getPermissionQuery()`**: Models without `canAct()` return `403`
  on every transport (REST, GraphQL, gRPC, MCP, offline sync). Never leave a starter `return true` in production.
- **Mark private attributes explicitly**: Use `@serverOnly` for internal fields, `@readOnly` for server-managed fields,
  and `@critical` for credentials/keys (excluded from JSON, spreads, and logs). Do not rely on `_` or `__` prefixes.
- **Require authentication on custom `@Operation` / `@Route` endpoints**: Use `@Restrict` or check
  `ctx.getCurrentUserId()` explicitly. Remember that direct code calls (`Model.ref(key).get()`, `save()`) bypass
  `canAct()`.
- **Disable OpenAPI/GraphQL introspection if your API is private**: Keep `exposeOpenAPI: false` (default) on internal
  REST services and turn off GraphQL introspection when schemas should not be public.

## 2. HTTP Transport, Reverse Proxies & CORS

- **Configure `trustedProxies` accurately**: Behind Traefik, nginx, Envoy, ALB, or Cloud Run, list the exact proxy IPs
  or CIDRs in `HttpServer.trustedProxies`. Without it, `X-Forwarded-For` / `X-Forwarded-Proto` are ignored, so rate
  limits, Fail2Ban, secure cookies, and `Origin` checks see the proxy's address instead of the client's.
- **Configure `website` (or explicit `CORSFilter`s)**: Never use `website: ["*"]` with credentialed requests. Set exact
  origins (`https://app.example.com`).
- **Keep connection & body limits enabled**: `HttpServer` defaults to `maxConnections: 1000`, `requestLimit: "10mb"`,
  `connectionTimeout: 300000`, and `maxRequestsPerSocket: 10000`. Tune `maxConnections` for your instance size (set `0`
  only if an upstream proxy strictly bounds concurrency).
- **Use `healthPath` for readiness only**: Point Kubernetes/Cloud Run readiness probes at `healthPath` (with
  `healthDetails: false` unless unreachable from the internet) and liveness probes at a TCP socket.
- **Terminate TLS with HTTP/2 and HSTS**: `HttpServer` automatically sends `Strict-Transport-Security`,
  `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, and `Referrer-Policy` over HTTPS. See
  [HTTP Server Security](./HttpServer.md).

## 3. Secrets & Key Management (`CryptoService`)

- **Encrypt all configuration secrets**: Run `webda config encrypt` and verify in CI with `webda config encrypt --check`.
  Never commit plaintext secrets or use the `local` encrypter outside local dev. See
  [Configuration Secrets](./ConfigurationSecrets.md).
- **Wrap runtime keys outside the store**: Set `CryptoService.keysEncrypter` (AWS KMS / Secrets Manager, GCP KMS, Azure
  Key Vault, or `pki`) or `WEBDA_KEYS_SECRET`, or mount an external `keysFile` (Kubernetes Secret).
- **Keep legacy v3 crypto modes off**: `legacyTokens` and `legacyEncryption` default to `false` in v4. Enable them only
  during an active v3-to-v4 migration, run `webda crypto reencrypt`, then turn both back to `false`.
- **Schedule key rotation & re-encryption**: Run `webda crypto reencrypt` regularly (at least once per `autoRotate`
  period) so retired keys can be cleaned up without stranding encrypted fields.

## 4. Authentication, Sessions & Passwords

- **Keep `Authentication.compatibility.v3` disabled (`false`)** unless actively migrating v3 records; disable it right
  after `webda auth migrate` completes.
- **Set explicit public URLs**: Configure `EmailPasswordProvider.baseUrl`, `OAuthServer.issuer`, and OAuth provider
  `redirect_uri` explicitly. Webda refuses to construct security-sensitive links from request `Host` headers.
- **Keep scrypt password hashing**: `Password` hashes with scrypt (`cost: 15, parallelization: 3`) off the event loop
  and enforces a 1,024-byte ceiling to prevent KDF DoS.
- **Enforce MFA for privileged operations**: Use `Webda/MFA` (`totp` / `sms`) and `reauthMaxAge` (default `300` s) for
  sensitive account actions. See [Authentication](./Authentication.md) and
  [Cookie Configuration](./CookieConfiguration.md).

## 5. Multi-Replica Shared State (Critical for Horizontal Scaling)

In-memory defaults work for single-instance development, **never for multi-replica production**. Map these models to a
shared store (PostgreSQL, MongoDB, DynamoDB, Firestore, Cosmos DB, or Valkey):

| Component | Models / Setting | Why it must be shared |
| --- | --- | --- |
| Keys & config | `Registry` (`Webda/Registry`) | All replicas must share signing/encryption keys (or mount a shared `keysFile`). |
| Sessions & revocation | `Webda/RefreshToken`, `Webda/RevokedAccess` | Logout and password changes must invalidate sessions across every replica immediately. |
| Brute-force counters | `Webda/LoginAttempts` | Per-account and per-IP login throttling is bypassed if counted only in local memory. |
| OAuth 2.1 | `Webda/OAuthCode`, `Webda/OAuthDeviceCode`, `Webda/OAuthGrant` | Authorization codes and consent state must be visible to whichever replica handles `/token`. |
| Hawk replay protection | `Hawk.nonceModel: "Webda/HawkNonce"` | Prevents signed requests from being replayed against a second replica within `timestampSkewSec`. |
| Abuse protection | `Fail2BanService.banStorage: "store"` (`Webda/Fail2BanEntry`, `Webda/Fail2BanCounter`) | Ensures bans and strike counters apply cluster-wide. |

## 6. Delegated Auth, Service-to-Service & Abuse Protection

- **OAuth 2.1 (`@webda/oauth`)**: Set `issuer`, restrict `clientMetadataHosts` if you do not need open Client ID
  Metadata Documents, and keep `deviceFlow` disabled unless CLI/headless clients need it.
- **OIDC Workload Identity (`@webda/oidc`)**: Pin `audience` and `claims` per trusted issuer. Loopback `http://`
  `jwks_uri` endpoints are rejected for `https://` issuers to block discovery SSRF.
- **Hawk (`@webda/hawk`)**: Always set `nonceModel` in multi-replica deployments and configure explicit `origins` on
  any API key used from a browser (keys with empty `origins` are refused CORS by default).
- **IAM (`@webda/iam`)**: Follow least privilege with explicit `Deny` overrides for sensitive operations.
- **Fail2Ban & CAPTCHA (`@webda/fail2ban`)**: Enable `Fail2BanService` with `banStorage: "store"` and a CAPTCHA
  provider (Cloudflare Turnstile, hCaptcha, or reCAPTCHA) on public login/registration endpoints.

## 7. Cloud Storage, Databases & Containers

- **Storage endpoint allowlists**: When using S3 (`@webda/aws`) or GCS (`@webda/gcp`) with custom endpoints
  (MinIO, R2, custom domains), configure `allowedEndpoints` explicitly — Webda refuses untrusted endpoint URLs by
  default to prevent SSRF and credential leakage.
- **Least-privilege cloud IAM**: Generated AWS policies grant only the exact actions needed (`GetSecretValue`/
  `DescribeSecret` for Secrets Manager, `CreateLogGroup`/`CreateLogStream`/`PutLogEvents` scoped to the function's log
  group, and S3 public-access blocks + AES-256 encryption). Never attach wildcard `*` policies.
- **Non-root containers**: `@webda/oci` defaults to `user: "1000:1000"`, and Kubernetes CronJob/Knative manifests drop
  Linux capabilities, disallow privilege escalation, and use `RuntimeDefault` seccomp.
- **End-to-end encrypted fields**: For data the server itself should never read, use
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

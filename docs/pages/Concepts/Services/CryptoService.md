# CryptoService

This provides basic encryption and decryption services.

## Keys

The CryptoService keeps a set of keys per key id: an asymmetric key pair (JWT `RS*`/`PS*`/`ES*`, JWKS) and a symmetric
key (`encrypt`/`decrypt`, `hmac`, JWT `HS*`). The `current` key encrypts and signs, the other keys still decrypt and
verify the data and tokens they produced.

The symmetric key is never used directly: each use has its own key derived from it (HKDF-SHA256), so what one use
produces means nothing to another. `hmac()` cannot produce the signature of a token, and a token signed for one
purpose is not accepted for another, see [Tokens](#tokens).

By default the keys are stored in the Registry: `autoCreate` creates the first set, and the service replaces the
current key when it is old, see [Rotation](#rotation).

`autoCreate` defaults to `true`, also when you declare the `CryptoService` yourself (for its JWKS `url` or its
`jwt.algorithm` for example): a first deployment on an empty Registry creates its keys. When several instances start
together, the store accepts the keys of one and the others load them (a `FileStore` only protects the instances of
one process: start a single one first). Set `"autoCreate": false` to
manage the keys yourself; signing and encrypting then fail with `No keys` until the Registry holds a set.

### Keys at rest

Whoever reads the Registry entry `keys` in clear can sign any session or token and decrypt any `EncryptedField`. In
production, keep the keys out of the database or wrap them:

| Setup                                 | What the database holds                                               |
| ------------------------------------- | --------------------------------------------------------------------- |
| `keysFile` (below)                    | nothing: the keys are a mounted secret                                |
| `keysEncrypter: "<encrypter>"`        | the private and symmetric keys wrapped by a configuration encrypter   |
| `WEBDA_KEYS_SECRET` environment value | the private and symmetric keys wrapped with AES-256-GCM               |
| none of them                          | the keys in clear: a warning is logged at start outside of debug mode |

`keysEncrypter` names a registered [configuration encrypter](../../Security/ConfigurationSecrets.md#encrypters):
`pki`, `gcp`, or your own for another key management service. `WEBDA_KEYS_SECRET` must hold 32 characters at least,
for example `openssl rand -base64 32`, and be given to every instance. Keys already stored in clear are still read,
and wrapped at the next start of an instance that has a wrapper; a wrapped key is bound to its id. An instance that
cannot unwrap the keys does not start.

### Keys file

When the Registry lives in the same database as the data the keys protect, a database dump contains both the
ciphertext and the keys. Read the keys from a file instead, typically a mounted Kubernetes secret:

```json
{
  "services": {
    "CryptoService": {
      "type": "Webda/CryptoService",
      "keysFile": "/etc/webda/crypto/keys.json"
    }
  }
}
```

A relative path is resolved against the application path. The file has the shape of the Registry entry:

```json
{
  "current": "k2",
  "key_k1": {
    "publicKey": "-----BEGIN PUBLIC KEY-----...",
    "privateKey": "-----BEGIN PRIVATE KEY-----...",
    "symetric": "<base64>"
  },
  "key_k2": { "publicKey": "...", "privateKey": "...", "symetric": "..." }
}
```

With `keysFile`:

- the Registry is never read nor written and `autoCreate` is ignored
- the service never writes the file by itself: it logs a warning when the current key is older than `autoRotate`
- a missing or invalid file fails the service initialization
- the file is checked for changes (modification time, size, inode) before each encryption, signature or key lookup,
  and reloaded when it changed: a secret update is picked up without restart. A broken update is logged and the
  previous keys are kept
- `webda crypto rotate` (`rotate()`) adds a key to the file and switches `current` to it, where the file can be
  written: run it where the secret is managed, then publish the file. You can also add a `key_<id>` by hand and
  switch `current`. Keep the previous keys as long as data encrypted or tokens signed with them must stay valid;
  removing a key makes them unreadable
- a key only has an age when it has a `created` field (seconds since the epoch), which `webda crypto generate-keys`
  and `webda crypto rotate` write. A key without it never ends its lifespan: remove it from the file yourself

Generate a file with the default algorithms (RSA 2048 bits, 256 bits symmetric key), then store it as a secret:

```bash
webda crypto generate-keys --out keys.json
kubectl create secret generic webda-crypto-keys --from-file=keys.json=keys.json
rm keys.json
```

The command never overwrites an existing file and writes it readable by its owner only.

## Rotation

| Parameter                   | Default | Meaning                                                                                  |
| --------------------------- | ------- | ---------------------------------------------------------------------------------------- |
| `autoRotate`                | `30`    | Days a key signs and encrypts before a new one replaces it. `0` never rotates            |
| `keyActiveLifespan`         | unset   | Same in hours, takes precedence over `autoRotate` when set                               |
| `keyLifespan`               | `720`   | Hours a key still verifies and decrypts **after it was replaced**. `0` keeps it for ever |
| `keysRefresh`               | `60`    | Seconds between two reads of the stored keys by an instance                              |
| `retireWithoutReencryption` | `false` | Remove a key at the end of its lifespan even if its data was not reported re-encrypted   |

With the defaults and no configuration, a key signs for 30 days, then verifies and decrypts for 30 more days, and is
never removed from the Registry before `webda crypto reencrypt` reported that nothing is encrypted with it anymore.

**Rotation.** Before it signs, encrypts or verifies, and once per `keysRefresh` at most, an instance reads the keys of
the Registry; if the current key is older than `autoRotate` it creates a new one. No cron and no leader are needed, so
it also works for an application that only runs on demand. An instance that only serves the JWKS reads them too, when
it serves it. The Registry takes the new key only if its current key is
still the one the instance read: when several instances (or several cold starts) rotate at the same time, one key
wins and the others load it. If the Registry cannot be reached, the instance logs a warning, keeps signing and verifying with the
keys it has, and tries again at the next read: every delay given in `keysRefresh` below holds while the Registry
answers.

A new key encrypts and signs `HS*` tokens at once. The `RS*`/`PS*`/`ES*` tokens are verified by others, with the JWKS:
the new key is published at once, and the previous one keeps signing until each instance had the time to read the new
key (`keysRefresh`) and each cached JWKS expired (its `max-age`, 10 minutes by default).

The other instances learn the new key at their next read, or earlier from the first token signed with it: a token
with an unknown key id makes an instance read the Registry, only when that id can be a key created since its last
read (a key id is its creation time), and once per 5 seconds at most whatever the number of such tokens. The valid
tokens received during that read wait for it. Clocks can
differ by up to one hour between instances for this; beyond, the key is learnt at the next periodic read.

**End of the lifespan.** `keyLifespan` hours after a key was replaced, it verifies no token and no HMAC and is not
published in the JWKS anymore. Everything it signed stops working: `keyLifespan` must be longer than the longest
lifetime of your tokens and sessions (the session cookie lasts 7 days by default).

What it **encrypted** is different: an `EncryptedField`, or any value your application stored after `encrypt()`, must
stay readable. So the key stays in the Registry, for `decrypt()` only, until the data was encrypted again with a
newer key:

- a value is encrypted with the current key every time it is written, and when it is read with another key (see
  [Encrypted fields](../../Security/Authentication.md#encrypted-fields))
- `webda crypto reencrypt` reads the records of every model, at any depth, and does it for the values nobody reads
  (`--dry-run` only counts). It is safe to run again and while the application runs
- at its next read of the keys, an instance removes from the Registry the keys past their lifespan that are older
  than that record. A key that is past its lifespan and not covered is kept, with a warning

Both replace a value only if the store still holds the one that was read, in one atomic operation (see
[Replacing one stored string](../Stores/Repositories.md#replacing-one-stored-string)): a newer value is never
overwritten, a deleted one does not come back, and the rest of the record is not written. Where the store cannot do it,
a read changes nothing and the command reports the value.

A read can therefore write to the store:

- it writes as the system, without the permissions of the user who reads, and without event nor `@updatedAt`: expect
  these writes in the audit log of your database
- with a read-only replica or account the write fails: the value is still returned, and only the command, run with an
  account that can write, encrypts it again

The command reads the stores until a pass finds nothing left to change, `keysRefresh` seconds apart for the requests
that read a record before it was changed. It then records with the keys that their data is encrypted again, which
allows the removal of the older ones, only if **every** record was read, and every value found was understood and uses
the current key. Anything else is counted in `failed` and listed in `failures` (model, key of the record, path and
reason, never the value), the command exits with `1` and the older keys are kept. That includes the stored rows whose
type is not a model of the application anymore, in the stores with a raw access (see `webda migrate`). The report also
gives the number of values per key id, as `keys`.

A request that holds a record longer than that and then saves it all writes back the value it read, encrypted with
the previous key. That key is still there during the lifespan, and the next run finds the value: prefer
`webda crypto reencrypt` and the normal end of the lifespan to `rotate --retire` when nothing leaked.

With a `keysFile`, the running instances learn a new key when the file is published: run `webda crypto rotate`,
publish the file, wait until every instance has it, run `webda crypto reencrypt` with that file, then
`webda crypto retire --all` and publish the file again. Do not use `rotate --retire` there.

Schedule `webda crypto reencrypt` once per rotation period (monthly with the defaults). It only knows the
`EncryptedField` values of the stores: if your application stores the result of `encrypt()` elsewhere, re-encrypt it
yourself (`needsReencryption(value)` tells when) before the key ends its lifespan. An application that encrypts
nothing at rest can set `retireWithoutReencryption: true` and skip the command.

**After a leak.** Replace the key and remove the previous ones now:

```bash
webda crypto rotate --retire
```

It creates a new current key, waits `keysRefresh` seconds for the other instances to encrypt with it, encrypts the
stores again (another pass follows `keysRefresh` seconds later), then removes every previous key from the storage. The tokens, sessions and HMACs signed with the
removed keys stop working at once: users log in again. The other instances drop the removed keys at their next read,
`keysRefresh` seconds later at most; restart them to make it immediate. A service that cached the JWKS accepts the
tokens of a removed key until its copy expires. If a value cannot be re-encrypted the
previous keys are kept and the command fails; `webda crypto rotate --retire --force` removes them without waiting
and without re-encrypting: it first logs how many stored values become unreadable, for ever.

`webda crypto rotate` alone only replaces the current key. `webda crypto retire` removes the keys past their
lifespan (`--all`: every key but the current one), and refuses the keys whose data was not reported re-encrypted
unless `--force` is given (it logs the number of values that become unreadable). It fails, and removes nothing, when
the stored keys cannot be read.

## Tokens

`jwtSign(data, options)` and `jwtVerify(token, options)` sign and verify with the keys of the service. A token is
verified as it is signed:

- **algorithm**: `jwtVerify` only accepts the algorithm of its options, by default `jwt.algorithm` of the service
  (`HS256`). A token signed with `{ algorithm: "RS256" }` is verified with `{ algorithm: "RS256" }`
- **audience and issuer**: the ones of the options, by default `jwt.audience` and `jwt.issuer` of the service, are
  required. A token that carries an audience is refused by a verification that asks for none
- **purpose**: `{ purpose: "<name>" }` signs a token for one use, and only a verification asking the same purpose
  accepts it. A token without purpose is refused where one is asked. The framework uses it for the session cookie
  (bound to the cookie name) and for the download and upload links of binaries; its other tokens (access tokens,
  emailed links, MFA proofs, trace tokens) are bound by their audience

```typescript
const token = await useCrypto().jwtSign({ order: "42" }, { purpose: "order-link", expiresIn: 600 });
const { order } = await useCrypto().jwtVerify(token, { purpose: "order-link" });
```

With a symmetric algorithm the purpose selects the signing key; with an asymmetric one it is the `pur` claim, which
the data cannot set. `hmac(data)` and `hmacVerify(data, mac)` use another derived key.

## Encryption

`encrypt(data, context?)` returns `v2.<key id>.<value>`: the JSON of the data encrypted with AES-256-GCM (random
nonce, key derived from the current symmetric key). `decrypt(value, context?)` fails for an altered value, an unknown
key or another context. Give a context to bind a stored value to its place, as `EncryptedField` does with the model,
the key of the record and the attribute: copied elsewhere, the value does not decrypt.

### Formats of the previous versions

Tokens signed with the symmetric key itself (`kid` starting with `S`), HMACs computed with it, asymmetric tokens
without `pur` claim and values encrypted with AES-CTR inside a token are still accepted, **only for the keys created
before the upgrade**. Those keys are replaced within `autoRotate` days and end their lifespan `keyLifespan` hours
later: the compatibility ends by itself, with the defaults 60 days after the upgrade. Keys of a `keysFile` written by
hand have no such end: generate new ones with `webda crypto rotate`. `legacyTokens: false` refuses those formats
now. Encrypted values in the previous format are encrypted again when they are read and by `webda crypto reencrypt`.

## Configuration encryption

CryptoService also holds the encrypters used for the configuration secrets (`CryptoService.registerEncrypter`) and the
`webda config encrypt` command (`--check` to only check that the secrets are encrypted). See [Configuration Secrets](../../Security/ConfigurationSecrets.md).

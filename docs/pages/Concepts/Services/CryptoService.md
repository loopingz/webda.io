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

`keysEncrypter` names a registered [configuration encrypter](../../Security/ConfigurationSecrets.md#encrypters) that
holds a secret outside of the store: `pki`, `gcp`, or your own for another key management service. `self`, `local` and
`none` are refused. `WEBDA_KEYS_SECRET` must hold 32 characters at least, for example `openssl rand -base64 32`, and be
given to every instance. With an empty or short value, or keys that cannot be unwrapped, the application does not start.

**Losing the wrapping secret (or the key of the encrypter) loses the keys, so every session and every encrypted value,
for ever.** Keep a copy of it outside of the application, away from the backups of the database.

A wrapped key holds its id, its creation time and its format, and its public key must be the one of its private key: an
altered key is not trusted, and neither is a key stored in clear once a wrapper is configured. See
[Keys that are not trusted](#keys-that-are-not-trusted). With `pki`, anyone who has the public key can wrap a key: it hides the
keys from who reads the database, it does not stop who can write in it. Use `WEBDA_KEYS_SECRET` or a key management
service for that.

A service checks each key it reads, from the Registry or from a file, wrapped or not: the symmetric key must be the
base64 of 16 bytes at least, the public and private keys must be a pair, and the id of a key that signs and encrypts is
made of letters, digits, `-` and `_`.

#### Wrap the existing keys

An application that already has keys in clear needs one explicit step:

1. back up the `keys` entry of the Registry;
2. stop every instance: an instance without the secret cannot read the wrapped keys;
3. configure `keysEncrypter` or `WEBDA_KEYS_SECRET` for every instance;
4. start **one** instance with `WEBDA_KEYS_MIGRATION=true` (or `keysMigration: true`). It reads each wrapped key back
   before it replaces the clear one, logs `Keys wrapped in the registry: <ids>`, and does not start if it cannot. Check
   that the ids are the ones of your backup;
5. remove `WEBDA_KEYS_MIGRATION`, restart that instance and start the others;
6. the clear keys are still in the backups of the database: when they matter, follow with `webda crypto rotate --retire`.

The same step changes one `keysEncrypter` for another: both must be able to decrypt during step 4.

The migration accepts the keys its first start finds, and records their digests in the `keys` entry, wrapped as the
keys are. While it stays on, each start logs a warning, a key added or changed later is not trusted, and a recorded key
that comes back with a backup is accepted. The record lives in the Registry: who can replace the whole `keys` entry can
make the next start look like the first one, so turn the migration off as soon as the keys are wrapped.

An instance without the wrapper never adds a key to wrapped ones: it logs a warning and leaves the rotation to the others.

#### Keys that are not trusted

A key of the Registry that is in clear next to wrapped ones, altered, or unusable is **ignored**. It never disables the
others: running and starting instances sign and encrypt with the newest trusted key, even when `current` names the
ignored one. An instance only refuses to start when no stored key is trusted.

An ignored key stays in the Registry as it is: it is never removed, wrapped nor overwritten. A value encrypted with it
cannot be read meanwhile, with an error that names the key, and `webda crypto reencrypt` counts it as a failure, so no
older key is removed on its account. An `ERROR` is logged at start, then once per `keysRefresh` at most, with the reason
and what to do.

The usual cause is an instance of the previous version, without the wrapper, that called `rotate()` after the migration:

1. stop that instance;
2. check that it was running when the key was created: the message gives the date, which is also the id of the key. If no
   instance of yours could have created it, somebody else wrote in the Registry: do not accept the key, and look for how;
3. start **one** instance once with the `WEBDA_KEYS_MIGRATION=<id>` of the message (several ids are separated by commas).
   It wraps the key, and the other instances read its values at their next read of the keys;
4. remove the variable, and run `webda crypto reencrypt`.

A key ignored because it cannot be unwrapped needs the secret that wrapped it, in `WEBDA_KEYS_SECRET_PREVIOUS`.

A `keysFile` is used as a whole or not at all: it is yours, not the store's.

#### Change `WEBDA_KEYS_SECRET`

`WEBDA_KEYS_SECRET_PREVIOUS` holds a second secret that only unwraps. No interruption is needed:

1. deploy every instance with `WEBDA_KEYS_SECRET=<old>` and `WEBDA_KEYS_SECRET_PREVIOUS=<new>`: they all read both;
2. deploy every instance with `WEBDA_KEYS_SECRET=<new>` and `WEBDA_KEYS_SECRET_PREVIOUS=<old>`: they wrap the keys again
   with the new secret at start. Once no instance of step 1 is left, restart one instance, in case one of them
   restarted meanwhile and wrapped the keys with the old secret;
3. deploy every instance without `WEBDA_KEYS_SECRET_PREVIOUS`. An instance that does not start with
   `Cannot unwrap key` tells that step 2 is not complete: go back to it, nothing is lost;
4. destroy the old secret. If it leaked with a copy of the database, also run `webda crypto rotate --retire`: the keys
   themselves are known.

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
  previous keys are kept, to sign, verify and decrypt; the service stops encrypting two `keysRefresh` later (2 minutes by
  default), as the update may remove the key it would use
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
wins and the others load it. If the Registry cannot be reached, or its keys cannot be read, the instance logs a warning, keeps signing,
verifying and decrypting with the keys it has, and tries again every quarter of `keysRefresh`.

It only keeps **encrypting** for two `keysRefresh` after its last successful read (2 minutes by default, 10 seconds at
least): `encrypt()` then fails with `Cannot encrypt: the stored keys could not be read`, until a read succeeds. The key it
has may have been removed meanwhile, and nobody could read the value. The error is a `ServiceUnavailable` (503). The
commands below wait twice that delay before they remove a key.

This only concerns the data you keep. Sessions, tokens, HMACs, continuation tokens and the cookies of a login in progress
go on during the whole outage. A login goes on too, without storing the
[tokens of the provider](../../Security/Authentication.md): the next login stores them. For a value of
your own that lives for minutes and is not stored, say so: `encrypt(data, context, { shortLived: true })`.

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
lifetime of your tokens and sessions (the session cookie lasts 7 days by default; a `cookie.maxAge` above 30 days needs a
longer `keyLifespan`).

What it **encrypted** is different: an `EncryptedField`, or any value your application stored after `encrypt()`, must
stay readable. So the key stays in the Registry, for `decrypt()` only, until the data was encrypted again with a
newer key:

- a value is encrypted with the current key every time it is written, and when it is read with another key (see
  [Encrypted fields](../../Security/Authentication.md#encrypted-fields)). A read changes the key and nothing else: a value
  in the [previous format](#formats-of-the-previous-versions), bound to a former name of its model or not bound to its
  record keeps its stored form until it is written or the command runs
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

Before it starts, the command tells the instances through the Registry that the older keys are being replaced, once for
each new key, and waits four times `keysRefresh` (4 minutes by default). An instance that does not accept the new key, as
it was not given its secret, then stops encrypting stored data instead of using a key that can be removed. The same
happens on every instance when the stored current key is damaged after the command ran: `webda crypto rotate` creates
a new current key, and encryption works again at once.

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

It creates a new current key, waits for the other instances to encrypt with it or to stop encrypting (four times
`keysRefresh`, 4 minutes by default), encrypts the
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
import { useCrypto } from "@webda/core";

const token = await useCrypto().jwtSign({ order: "42" }, { purpose: "order-link", expiresIn: 600 });
const { order } = await useCrypto().jwtVerify(token, { purpose: "order-link" });
```

With a symmetric algorithm the purpose selects the signing key; with an asymmetric one, or with a configured
`jwt.secretOrPublicKey`, it is the `pur` claim, empty without purpose, which the data cannot set. `hmac(data)` and `hmacVerify(data, mac)` use another derived key.

## Encryption

`encrypt(data, context?)` returns `v2.<key id>.<value>`: the JSON of the data encrypted with AES-256-GCM (random
nonce, key derived from the current symmetric key). By default the value is one you store, see
[Rotation](#rotation) for `{ shortLived: true }`. `decrypt(value, context?)` fails for an altered value, an unknown
key or another context. Give a context to bind a stored value to its place, as `EncryptedField` does with the model,
the key of the record and the attribute: copied elsewhere, the value does not decrypt.

One key can encrypt about 2^32 values safely: far more than an application writes in 30 days, but nothing bounds it with
`autoRotate: 0`. Rotate the key yourself then.

What a value of an `EncryptedField` is bound to survives these changes only:

| Change                                       | What to do                                                                             |
| -------------------------------------------- | -------------------------------------------------------------------------------------- |
| the model is renamed                         | declare its former name with `@WebdaAlias`, keep it until `webda crypto reencrypt` ran |
| the model is replaced by one that extends it | nothing                                                                                |
| the primary key of a record changes          | read the value from the former record, `set()` it on the new one, for a copy too       |
| the attribute is renamed                     | read the value from the former attribute, `set()` it on the new one                    |
| the record gets its key when it is saved     | nothing: bound to the model and attribute, then to its record by the command           |

Reading never binds a value to the new name of a model: you can go back to the version that uses the former name and
read what was not written since. `webda crypto reencrypt` does bind it: run it once you will not go back. If you must go
back after that, declare the new name as a `@WebdaAlias` of the former one.

Otherwise `get()` fails with an error that says so, and `webda crypto reencrypt` lists the value: nothing is removed.

A field that is not an attribute of a model, nested in an object or in a behavior of your own, is bound to nothing
unless you say where it is. `webda crypto reencrypt` keeps it so:

```typescript
import { behaviorParent, EncryptedField } from "@webda/core";

class Connection {
  secret = new EncryptedField<string>().bind(() => ({
    instance: behaviorParent(this)!.instance, // the model
    path: `${behaviorParent(this)!.attribute}.secret` // the path of the field in the record
  }));
}
```

When the stored data of the behavior only becomes fields on first use, add a method `bindEncryptedFields()` that creates
and binds them all: the command calls it. Call `bind()` before the first `set()` and `get()`, with the path the field has in the stored record. The values already
stored are bound when they are set again or by the command.

### Formats of the previous versions

Tokens signed with the symmetric key itself (`kid` starting with `S`), HMACs computed with it and asymmetric tokens
without `pur` claim are still accepted, **only for the keys created before the upgrade**. The first instance that starts
replaces the current key at once, whatever `autoRotate`, and the previous one ends its lifespan `keyLifespan` hours later:
the compatibility ends by itself, 30 days after the upgrade with the defaults. `legacyTokens: false` refuses those formats
now.

Values encrypted with AES-CTR inside a token are data: they stay readable with **every stored key**, since an instance of
the previous version that still runs, or runs again after a rollback, encrypts with the keys this version created. Such a
value is bound to no record, so a warning is logged once per model that holds some. They are encrypted again when they are
written and by `webda crypto reencrypt`, not when they are read. Once no instance of the previous version runs and the
command exits with `0`, set `legacyEncryption: false`: that format is then refused.

For the tokens and HMACs, it never ends by itself, and needs `legacyTokens: false` once the previous sessions are over,
with:

- `keyLifespan: 0`;
- a key of a `keysFile` without `created`: rotate it with `webda crypto rotate`, then remove it;
- a configured `jwt.secretOrPublicKey`, which has no lifespan: a token without `pur` claim is accepted for any purpose.

A key id with other characters than letters, digits, `-` and `_` (a `2026.01` chosen for a `keysFile`) still reads what it
produced but cannot stay the current one: rotate before the upgrade.

### Upgrade and rollback

**Stop every instance of the previous version before you start the new one**, a rolling deployment does not work: an instance
of the previous version refuses the sessions of the new one, cannot decrypt the values it writes, and cannot use wrapped
keys. The new version reads everything the previous one wrote. For the other steps, see
[Upgrade in order](../../Migration/Migration.md#upgrade-in-order).

1. back up the `keys` entry of the Registry (or the `keysFile`) and the encrypted data, together;
2. stop every instance of the previous version;
3. start the new version. Wrap the keys in a second time, see [above](#wrap-the-existing-keys);
4. once you will not go back, run `webda crypto reencrypt` and check that it exits with `0`, then set
   `legacyEncryption: false`.

Do not remove a key (`webda crypto retire`, `webda crypto rotate --retire`) while an instance of the previous version runs:
it never reads the keys again by itself, and would keep encrypting with the removed one.

To go back, stop every instance, then:

- keys not wrapped: start the previous version on the `keys` entry as it is. It reads the values that were not written nor
  re-encrypted since the upgrade, and the new version reads all of them when you upgrade again;
- keys wrapped: **copy the current `keys` entry and keep it**, as it holds the only copy of the keys created since the
  backup, then replace the entry with the backup. To upgrade again, stop the previous version, put the attributes of the
  copy back over the entry (`current` included), and start once with `WEBDA_KEYS_MIGRATION=true`. If the previous version
  created keys, they are [ignored](#keys-that-are-not-trusted) until you name them.

The sessions opened since the upgrade are lost, and the previous version cannot read the encrypted values written since:
restore the backup of the data if it must, and decide before you open the application to its users.

## Parameters

Every parameter of the `CryptoService`; the sections above describe them.

<!-- webda-parameters: core Webda/CryptoService -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `asymetricOptions` | object | — | Options for asymetric generation |
| `asymetricType` | "rsa" \| "dsa" \| "ec" \| "ed25519" \| "ed448" \| "x25519" \| "x448" \| "dh" | `"rsa"` | Type of asymetric key |
| `autoCreate` | boolean | `true` | Create first set of key if does not exist |
| `autoRotate` | number | `30` | Number of days a key signs and encrypts before a new one replaces it, `0` to never rotate |
| `jwt` | object | — | Default JWT options |
| `keyActiveLifespan` | number | — | Number of hours a key signs and encrypts before a new one replaces it |
| `keyLifespan` | number | `720` | Number of hours a key still verifies and decrypts after another key replaced it |
| `keysEncrypter` | string | — | Name of the configuration encrypter that wraps the private and symmetric keys stored in the registry |
| `keysFile` | string | — | JSON file holding the keys, typically a mounted Kubernetes secret, instead of the registry |
| `keysMigration` | string \| boolean | — | Accept the keys stored in clear, or wrapped by another encrypter, and wrap them at start |
| `keysRefresh` | number | `60` | Number of seconds between two reads of the stored keys, to learn the rotations of the other instances |
| `legacyEncryption` | boolean | `false` | Decrypt the values in the format of the previous versions, which are bound to no record |
| `legacyTokens` | boolean | `false` | Accept the tokens and HMACs in the format of the previous versions, for the keys created by them |
| `retireWithoutReencryption` | boolean | `false` | Remove a key past `keyLifespan` even if `webda crypto reencrypt` did not report that the data encrypted with it was re-encrypted |
| `symetricCipher` | string | `"aes-256-ctr"` | Cipher of the values encrypted by the previous versions, only used to read them |
| `symetricKeyLength` | number | `256` | Symetric key length |
| `url` | string | — | To expose JWKS |

<!-- /webda-parameters -->

## Configuration encryption

CryptoService also holds the encrypters used for the configuration secrets (`CryptoService.registerEncrypter`) and the
`webda config encrypt` command (`--check` to only check that the secrets are encrypted). See [Configuration Secrets](../../Security/ConfigurationSecrets.md).

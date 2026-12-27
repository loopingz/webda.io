# CryptoService

This provides basic encryption and decryption services.

## Keys

The CryptoService keeps a set of keys per key id: an asymmetric key pair (JWT `RS*`/`PS*`/`ES*`, JWKS) and a symmetric
key (`encrypt`/`decrypt`, `hmac`, JWT `HS*`). The `current` key encrypts and signs, the other keys still decrypt and
verify the data and tokens they produced.

By default the keys are stored in the Registry: `autoCreate` creates the first set, and the service replaces the
current key when it is old, see [Rotation](#rotation).

`autoCreate` defaults to `true`, also when you declare the `CryptoService` yourself (for its JWKS `url` or its
`jwt.algorithm` for example): a first deployment on an empty Registry creates its keys. Set `"autoCreate": false` to
manage the keys yourself; signing and encrypting then fail with `No keys` until the Registry holds a set.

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
it also works for an application that only runs on demand. The Registry takes the new key only if its current key is
still the one the instance read: when several instances (or several cold starts) rotate at the same time, one key
wins and the others load it. If the Registry cannot be reached, the instance keeps signing and verifying with the
keys it has, and tries again at the next read.

The other instances learn the new key at their next read, or earlier from the first token signed with it: a token
with an unknown key id makes an instance read the Registry, only when that id can be a key created since its last
read (a key id is its creation time), and once per 5 seconds at most whatever the number of such tokens. Clocks can
differ by up to one hour between instances for this; beyond, the key is learnt at the next periodic read.

**End of the lifespan.** `keyLifespan` hours after a key was replaced, it verifies no token and no HMAC and is not
published in the JWKS anymore. Everything it signed stops working: `keyLifespan` must be longer than the longest
lifetime of your tokens and sessions (the session cookie lasts 7 days by default).

What it **encrypted** is different: an `EncryptedField`, or any value your application stored after `encrypt()`, must
stay readable. So the key stays in the Registry, for `decrypt()` only, until the data was encrypted again with a
newer key:

- a value is encrypted with the current key every time it is written, and when it is read with another key (see
  [Encrypted fields](../../Security/Authentication.md#encrypted-fields))
- `webda crypto reencrypt` reads the records of every model that holds a behavior and does it for the values nobody
  reads (`--dry-run` only counts, `--all` reads every model). When every value it found uses the current key, it
  records it with the keys. It is safe to run again and while the application runs
- at its next read of the keys, an instance removes from the Registry the keys past their lifespan that are older
  than that record. A key that is past its lifespan and not covered is kept, with a warning

Schedule `webda crypto reencrypt` once per rotation period (monthly with the defaults). It only knows the
`EncryptedField` values of the stores: if your application stores the result of `encrypt()` elsewhere, re-encrypt it
yourself (`needsReencryption(value)` tells when) before the key ends its lifespan. An application that encrypts
nothing at rest can set `retireWithoutReencryption: true` and skip the command.

**After a leak.** Replace the key and remove the previous ones now:

```bash
webda crypto rotate --retire
```

It creates a new current key, waits `keysRefresh` seconds for the other instances to encrypt with it, encrypts the
stores again, then removes every previous key from the storage. The tokens, sessions and HMACs signed with the
removed keys stop working at once: users log in again. The other instances drop the removed keys at their next read,
`keysRefresh` seconds later at most; restart them to make it immediate. If a value cannot be re-encrypted the
previous keys are kept and the command fails; `webda crypto rotate --retire --force` removes them without waiting
and without re-encrypting, whatever becomes unreadable.

`webda crypto rotate` alone only replaces the current key. `webda crypto retire` removes the keys past their
lifespan (`--all`: every key but the current one), and refuses the keys whose data was not reported re-encrypted
unless `--force` is given.

## Configuration encryption

CryptoService also holds the encrypters used for the configuration secrets (`CryptoService.registerEncrypter`) and the
`webda config encrypt` command (`--check` to only check that the secrets are encrypted). See [Configuration Secrets](../../Security/ConfigurationSecrets.md).

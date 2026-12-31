# @webda/sealed-client module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/sealed-client)](https://www.npmjs.com/package/@webda/sealed-client)

[![Join the chat at https://gitter.im/loopingz/webda](https://badges.gitter.im/loopingz/webda.svg)](https://gitter.im/loopingz/webda?utm_source=badge&utm_medium=badge&utm_campaign=pr-badge&utm_content=badge)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

> Client side of sealed (end-to-end encrypted) fields: the `KeyVault` holds the user keyring on a device and opens the
> `SealedField` values the server wrote with the user public key. Isomorphic (WebCrypto only): browsers, React Native,
> Electron, Node 22+ and Bun. It imports `@webda/core/lib/sealed/index.js` only, never the server code.

## Install

```bash
pnpm add @webda/sealed-client
```

## Server side

The client calls the `User.Keys.*` operations (`/users/{uuid}/keys.*`). They exist once the application has its own user model: a model that extends the `User` of `@webda/core`, served by a store and named by the `userModel` parameter of the `Authentication` service. With the default `Webda/User` these routes answer `404`. See [Sealed fields](../../docs/pages/Concepts/Models/SealedFields.md).

## Usage

```typescript fragment
import { IndexedDBStorage, KeyVault, restKeysApi } from "@webda/sealed-client";

const vault = new KeyVault({
  userId,
  api: restKeysApi(fetch, userId, { baseUrl: "https://example.com/api" }),
  storage: new IndexedDBStorage()
});

// First device: key pair, keyring, password escrow (+ optional recovery code), device blob, pin
const { recoveryCode } = await vault.enroll({
  password,
  device: { kind: "passcode", passcode },
  deviceName: "Laptop",
  recovery: true
});

// Next sessions on this device
await vault.unlock({ kind: "passcode", passcode }); // or { kind: "platform", key: aesKwKey } (WebAuthn PRF, OS keystore)
const note = (await (await fetch(`/api/notes/${uuid}`)).json()) as { content: SealedEnvelope };
const content = await vault.open(note.content, { modelType: "MyApp/Note", uuid, field: "content" });

// Seal on the client and store the envelope: the server never sees the value (PUT <model>/{uuid}/<field>.set)
const envelope = await vault.seal({ title, body }, { modelType: "MyApp/Note", uuid, field: "content" });
await fetch(`/api/notes/${uuid}/content.set`, {
  method: "PUT",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ envelope })
});

// A new device, through an escrow (fresh login required by the server)
await vault.unlockWithEscrow({ password }, { device: { kind: "passcode", passcode }, deviceName: "Phone" });

// Change the password escrow together with the login password (unlocked, or locked with { oldPassword }):
// `Auth.Password.Change` of @webda/auth takes the escrow of the new password and stores both at once
// declared elsewhere: request
await request("POST", "/auth/password/change", {
  current: password,
  next: newPassword,
  escrow: await vault.createPasswordEscrow(newPassword)
});
// A host whose password change does not take the escrow replaces it alone (User.Keys.SetEscrow)
await vault.changePassword(newPassword); // re-wraps the keyring key, every device keeps working
const code = await vault.setRecoveryCode(); // show once
await vault.rotate(); // new active key, older values stay readable
// A device was lost or revoked: also replace the keyring key and rebuild the escrows
const { recoveryCode: newCode } = await vault.rotate({
  newKeyringKey: { device: { kind: "passcode", passcode }, password, recovery: true }
});

// The keys are lost (no device, password escrow and recovery code forgotten): start over, old values stay unreadable
const passcodeKek = { kind: "passcode", passcode } as const;
const { recoveryCode: resetCode } = await vault.reset({
  password,
  recovery: true,
  device: passcodeKek,
  deviceName: "Phone"
});
// On another device, cut off by the reset (its unlock fails with KeyringPinError): show both fingerprints, let the
// user compare the served one with the device that did the reset, then trust the new key explicitly and add the
// device again with the new escrow. Never call forgetPin automatically: a served fingerprint the user does not
// recognise is a substituted key
console.log(await otherVault.pinnedFingerprint(), await otherVault.servedFingerprint());
await otherVault.forgetPin();
await otherVault.unlockWithEscrow({ recoveryCode: resetCode! }, { device: passcodeKek, deviceName: "Laptop" });

await vault.removeRecoveryCode(); // refused (409) when it is the last escrow and no device is registered
vault.lock();
```

## Tests

The vault is unit tested here against an in-memory server. The end-to-end test with the real `User.Keys.*` operations,
the sample-app `Note` and the REST transport lives in `@webda/core` (`packages/core/src/models/sealed.e2e.spec.ts`): it
imports the sources of this package (`../../../sealed-client/src/index.js`), so changes to the exports or to the
`KeysApi` interface must keep it compiling and passing.

## Security notes

- The device blob (keyring key wrapped by the device KEK, and the encrypted keyring) stays in the `DeviceStorage`; it
  is never sent. A passcode KEK is Argon2id (64 MiB, t=3) with a per-device salt.
- The fingerprint of the active public key is pinned per user (`webda-sealed:pin:<userId>`). A different served key is
  refused (`KeyringPinError`) unless this device rotated it, or verified the rotation with `unlockWithEscrow`: the new
  keyring must hold the pinned private key.
- `seal` only seals to the pinned key. Private keys stay in memory, non-extractable, until `lock()`. `open` only uses
  private keys of a keyring authenticated against the pinned key, each checked against its served public key.
- While unlocked, the keyring key is held in memory as an extractable `CryptoKey` (it must be re-wrapped for new
  devices, escrows and rotations); script running in the page can export it, as it could call `open`.
- A plain `rotate()` keeps the keyring key: a lost or revoked device that kept its blob can still open the keyring if
  it obtains it. `rotate({ newKeyringKey })` replaces the keyring key and the escrows: use it after losing or revoking
  a device. Unlocking a device revoked on the server deletes its local blob (`DeviceRevokedError`).
- `unlock` refreshes a stale local keyring (rotated on another device) with `User.Keys.GetKeyring`: it must open with
  the keyring key of this device and hold the pinned private key. When the keyring key was replaced, unlock with an
  escrow. While unlocked, `changePassword` and `setRecoveryCode` refuse to write (`KeyringPinError`) once the keyring
  changed on another device: unlock again.
- `reset` is the explicit way out when the keys are lost; it re-pins the device running it. Other devices keep their
  pin and refuse the new key until the user calls `forgetPin` on them, after comparing `servedFingerprint()` with the
  device that did the reset (`pinnedFingerprint()` is the key they still trust).
- Every escrow records the active key id it was made for (`kid`): `User.Keys.SetEscrow`, `Setup`, `Rotate` and the
  password change of `@webda/auth` refuse (412) an escrow made for another key than the active one, so a device that
  missed a rotation with a new keyring key cannot store an escrow of a keyring key that opens nothing.
- The password escrow does not follow the login password by itself: the host calls `changePassword` together with the
  login password change.
- When the device registration fails at enrollment (e.g. the session is no longer fresh), the keys and the device blob
  are kept and the next unlock registers the device.

<!-- README_FOOTER -->

## Sponsors

<!--
Support this project by becoming a sponsor. Your logo will show up here with a link to your website. [Become a sponsor](mailto:sponsor@webda.io)
-->

Arize AI is a machine learning observability and model monitoring platform. It helps you visualize, monitor, and explain your machine learning models. [Learn more](https://arize.com)

[<img src="https://webda.io/img/sponsors/arize.svg" width="200">](https://arize.com)

Loopingz is a software development company that provides consulting and development services. [Learn more](https://loopingz.com)

[<img src="https://webda.io/img/sponsors/loopingz.png" width="200">](https://loopingz.com)

Tellae is an innovative consulting firm specialized in cities transportation issues. We provide our clients, both public and private, with solutions to support your strategic and operational decisions. [Learn more](https://tellae.fr)

[<img src="https://webda.io/img/sponsors/tellae.svg" width="200">](https://tellae.fr)

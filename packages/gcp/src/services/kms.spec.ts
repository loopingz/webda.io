import { KeyManagementServiceClient } from "@google-cloud/kms";
import { WebdaApplicationTest } from "@webda/core/lib/test";
import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import { gcpEncrypter, GCPKMSService, KMSServiceParameters } from "./kms.service.js";

@suite
class KMSTest extends WebdaApplicationTest {
  async afterEach() {
    vi.restoreAllMocks();
  }

  @test
  async params() {
    process.env.WEBDA_GCP_KMS_KEY = "projects/env/locations/l/keyRings/r/cryptoKeys/k";
    try {
      assert.strictEqual(new KMSServiceParameters().load().defaultKey, process.env.WEBDA_GCP_KMS_KEY);
      assert.strictEqual(new KMSServiceParameters().load({ defaultKey: "other" }).defaultKey, "other");
    } finally {
      delete process.env.WEBDA_GCP_KMS_KEY;
    }
  }

  @test
  async test() {
    vi.spyOn(KeyManagementServiceClient.prototype, "encrypt").mockImplementation(<any>(async () => [
      {
        ciphertext: "ciphertext"
      }
    ]));
    vi.spyOn(KeyManagementServiceClient.prototype, "decrypt").mockImplementation(<any>(async () => [
      {
        plaintext: Buffer.from("plaintext")
      }
    ]));
    const service = await this.registerService(
      new GCPKMSService(
        "KMSService",
        new KMSServiceParameters().load({
          defaultKey: "projects/my-project/locations/us-east1/keyRings/my-key-ring/cryptoKeys/my-key"
        })
      )
    )
      .resolve()
      .init();
    const encoded = await service.encrypt("test");
    assert.deepStrictEqual(Buffer.from(encoded.split(":")[0], "base64").toString().split(":"), [
      "my-project",
      "us-east1",
      "my-key-ring",
      "my-key"
    ]);
    assert.strictEqual(encoded.split(":").pop(), "Y2lwaGVydGV4dA==");
    const decoded = await service.decrypt(encoded);
    assert.strictEqual(decoded, "plaintext");
    await assert.rejects(
      () => service.decrypt(Buffer.from("test:plop").toString("base64") + ":test"),
      /Invalid KMS encryption/
    );
  }

  @test
  async rejectsEmptyEncryptionResponses() {
    vi.spyOn(KeyManagementServiceClient.prototype, "encrypt").mockImplementation(<any>(async () => [{}]));
    const service = await this.addService(GCPKMSService, {});
    await assert.rejects(
      () => service.encrypt("test", "projects/p/locations/l/keyRings/r/cryptoKeys/k"),
      /no ciphertext/
    );
  }

  @test
  async missingKey() {
    delete process.env.WEBDA_GCP_KMS_KEY;
    const encrypter = await this.addService(GCPKMSService, {});
    await assert.rejects(() => encrypter.encrypt("test"), /WEBDA_GCP_KMS_KEY/);
    await assert.rejects(() => encrypter.encrypt("test", "projects/only"), /WEBDA_GCP_KMS_KEY/);
  }

  @test
  async rejectsInvalidSegmentsAndUnpinnedKeys() {
    const decryptSpy = vi
      .spyOn(KeyManagementServiceClient.prototype, "decrypt")
      .mockImplementation(<any>(async () => [{ plaintext: Buffer.from("ok") }]));
    const closeSpy = vi.spyOn(KeyManagementServiceClient.prototype, "close").mockResolvedValue(undefined as any);
    const service = await this.addService(GCPKMSService, {
      defaultKey: "projects/my-project/locations/us-east1/keyRings/my-ring/cryptoKeys/my-key",
      allowedKeys: ["projects/my-project/locations/us-east1/keyRings/my-ring/cryptoKeys/old-key"]
    });
    // Missing colon separator
    await assert.rejects(() => service.decrypt("nocolon"), /Invalid KMS encryption/);
    // Path traversal inside segment
    const traversal = Buffer.from("my-project/../../other:us-east1:my-ring:my-key").toString("base64") + ":Y2lwaGVy";
    await assert.rejects(() => service.decrypt(traversal), /Invalid KMS encryption/);
    // Different project/key not pinned in defaultKey or allowedKeys
    const foreign = Buffer.from("other-project:us-east1:other-ring:other-key").toString("base64") + ":Y2lwaGVy";
    await assert.rejects(() => service.decrypt(foreign), /not in the allowed keys/);
    assert.strictEqual(decryptSpy.mock.calls.length, 0);
    // Rotation key in allowedKeys succeeds and passes AAD
    const rotated = Buffer.from("my-project:us-east1:my-ring:old-key").toString("base64") + ":Y2lwaGVy";
    assert.strictEqual(await service.decrypt(rotated, "ctx-aad"), "ok");
    assert.deepStrictEqual((decryptSpy.mock.calls[0][0] as any).additionalAuthenticatedData, Buffer.from("ctx-aad"));
    assert.strictEqual(await service.decrypt(rotated, Buffer.from("buf-aad")), "ok");
    assert.deepStrictEqual((decryptSpy.mock.calls[1][0] as any).additionalAuthenticatedData, Buffer.from("buf-aad"));

    // Encrypt with string and Buffer AAD
    const encryptSpy = vi
      .spyOn(KeyManagementServiceClient.prototype, "encrypt")
      .mockImplementation(<any>(async () => [{ ciphertext: Buffer.from("cipher") }]));
    await service.encrypt("secret", undefined, "str-aad");
    assert.deepStrictEqual((encryptSpy.mock.calls[0][0] as any).additionalAuthenticatedData, Buffer.from("str-aad"));
    await service.encrypt("secret", undefined, Buffer.from("bin-aad"));
    assert.deepStrictEqual((encryptSpy.mock.calls[1][0] as any).additionalAuthenticatedData, Buffer.from("bin-aad"));

    // Unpinned service allows any valid key
    const unpinned = await this.addService(GCPKMSService, {});
    assert.strictEqual(await unpinned.decrypt(foreign), "ok");
    await unpinned.stop();

    // Module-level CryptoService gcp encrypter (pinned and unpinned)
    const prevEnvKey = process.env.WEBDA_GCP_KMS_KEY;
    try {
      const key = "projects/my-project/locations/us-east1/keyRings/my-ring/cryptoKeys/my-key";
      process.env.WEBDA_GCP_KMS_KEY = key;
      const enc = await gcpEncrypter.encrypt("hello");
      assert.strictEqual(await gcpEncrypter.decrypt(enc), "ok");
      delete process.env.WEBDA_GCP_KMS_KEY;
      assert.strictEqual(await gcpEncrypter.decrypt(enc), "ok");
    } finally {
      if (prevEnvKey === undefined) delete process.env.WEBDA_GCP_KMS_KEY;
      else process.env.WEBDA_GCP_KMS_KEY = prevEnvKey;
    }

    await service.stop();
    assert.strictEqual(closeSpy.mock.calls.length, 2);
  }
}

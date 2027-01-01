import { suite, test } from "@webda/test";
import * as assert from "assert";
import { localstackParams, WebdaAwsTest } from "../../test/fixture.js";
import { AWSSecretsManager, AWSSecretsManagerParameters } from "./secretsmanager.service.js";

@suite
class SecretsManagerTest extends WebdaAwsTest {
  service: AWSSecretsManager;

  async beforeEach() {
    await super.beforeEach();
    this.service = this.registerService(
      new AWSSecretsManager(
        "AWSSecretsManager",
        new AWSSecretsManagerParameters().load({ endpoint: localstackParams.endpoint })
      )
    ).resolve();
    await this.service.init();
    try {
      await this.service.delete("webda-test-unit-test", 7, true);
    } catch (err) {
      // Skip bad delete
    }
    try {
      await this.service.create("webda-test-manual", {
        "webda-test-1": "Test1",
        "webda-test-2": "Test2"
      });
    } catch (err) {
      // Skip as it will fail if it already exists
    }
  }

  async afterEach() {
    await this.service.delete("webda-test-unit-test", 7, true);
  }

  @test
  async basic() {
    let result = await this.service.get("webda-test-manual");
    assert.strictEqual(result["webda-test-1"], "Test1");
    assert.strictEqual(result["webda-test-2"], "Test2");
    const config = await this.service.getConfiguration("webda-test-manual");
    assert.strictEqual(config["webda-test-1"], result["webda-test-1"]);
    assert.strictEqual(config["webda-test-2"], result["webda-test-2"]);
    await this.service.create("webda-test-unit-test", {
      "Authentication.providers.email.text": "Bouzouf"
    });
    result = await this.service.get("webda-test-unit-test");
    assert.strictEqual(result["Authentication.providers.email.text"], "Bouzouf");
    await this.service.put("webda-test-unit-test", {
      "Authentication.providers.email.text": "Bouzouf2"
    });
    result = await this.service.get("webda-test-unit-test");
    assert.strictEqual(result["Authentication.providers.email.text"], "Bouzouf2");
    assert.ok(!this.service.canTriggerConfiguration(undefined, undefined));
    assert.deepStrictEqual(this.service.getARNPolicy("plop"), {
      Action: ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"],
      Effect: "Allow",
      Resource: ["arn:aws:secretsmanager:us-east-1:plop:secret:*"],
      Sid: "AWSSecretsManagerAWSSecretsManager"
    });
    // Delete with recovery window (unique name as it cannot be recreated before the deletion)
    const name = `webda-test-unit-test-${Date.now()}`;
    await this.service.create(name, {});
    await this.service.delete(name);
  }
}

@suite
class SecretsManagerUnitTest {
  @test
  async policyScopingAndBinarySecretRejection() {
    const readOnly = new AWSSecretsManager("SM", new AWSSecretsManagerParameters().load({}));
    assert.deepStrictEqual(readOnly.getARNPolicy("123"), {
      Sid: "AWSSecretsManagerSM",
      Effect: "Allow",
      Action: ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"],
      Resource: ["arn:aws:secretsmanager:us-east-1:123:secret:*"]
    });
    const scopedWritable = new AWSSecretsManager(
      "SM",
      new AWSSecretsManagerParameters().load({ region: "eu-west-1", secretPrefix: "prod/app/", allowWrite: true })
    );
    assert.deepStrictEqual(scopedWritable.getARNPolicy("123"), {
      Sid: "AWSSecretsManagerSM",
      Effect: "Allow",
      Action: [
        "secretsmanager:GetSecretValue",
        "secretsmanager:DescribeSecret",
        "secretsmanager:CreateSecret",
        "secretsmanager:PutSecretValue",
        "secretsmanager:DeleteSecret"
      ],
      Resource: ["arn:aws:secretsmanager:eu-west-1:123:secret:prod/app/*"]
    });
    (readOnly as any)._client = {
      getSecretValue: async () => ({ SecretBinary: new Uint8Array([1, 2, 3]) })
    };
    await assert.rejects(() => readOnly.get("binary-secret"), /does not contain a SecretString/);
  }
}

import { suite, test } from "@webda/test";
import * as assert from "assert";
import { WebdaInternalTest } from "../test/index.js";
import { DebugSmsSender } from "./debugsmssender.service.js";
import { DebugMailer } from "./debugmailer.service.js";
import { DEBUG_SENDER_KEPT, DebugSenderParameters } from "./debugsender.js";
import { FatalInitError } from "../errors/errors.js";
import { ServiceParameters } from "./serviceparameters.js";
import type { SmsSender } from "./ismssender.js";

@suite
class DebugSmsSenderTest extends WebdaInternalTest {
  getTestConfiguration() {
    return {};
  }

  @test
  async keepsSentMessagesInMemory() {
    const sender: SmsSender = new DebugSmsSender("sms", new ServiceParameters());
    await sender.send("+15550100089", "123456 is your code");
    await sender.send("+33612345678", "654321 is your code");
    assert.deepStrictEqual((sender as DebugSmsSender).sent, [
      { to: "+15550100089", message: "123456 is your code" },
      { to: "+33612345678", message: "654321 is your code" }
    ]);
  }

  @test
  async refusesToStartInProduction() {
    const env = process.env.NODE_ENV;
    try {
      const senders = () => [
        new DebugSmsSender("sms", new DebugSenderParameters()),
        new DebugMailer("mailer", new DebugSenderParameters())
      ];
      process.env.NODE_ENV = "production";
      for (const sender of senders()) {
        await assert.rejects(
          () => sender.init(),
          (err: Error) => err instanceof FatalInitError && /sends nothing.*allowProduction/.test(err.message)
        );
      }
      process.env.NODE_ENV = "test";
      for (const sender of senders()) {
        assert.strictEqual(await sender.init(), sender);
      }
      // Asked for: a deployment that must send nothing
      process.env.NODE_ENV = "production";
      const allowed = new DebugSmsSender("sms", new DebugSenderParameters().load({ allowProduction: true }));
      assert.strictEqual(await allowed.init(), allowed);
    } finally {
      process.env.NODE_ENV = env;
    }
  }

  @test
  async keepsTheLastMessagesOnly() {
    const sms = new DebugSmsSender("sms", new DebugSenderParameters());
    const mailer = new DebugMailer("mailer", new DebugSenderParameters());
    for (let i = 0; i < DEBUG_SENDER_KEPT + 5; i++) {
      await sms.send("+15550100089", `${i}`);
      await mailer.send({ subject: `${i}` } as any);
    }
    assert.strictEqual(sms.sent.length, DEBUG_SENDER_KEPT);
    assert.strictEqual(mailer.sent.length, DEBUG_SENDER_KEPT);
    assert.deepStrictEqual([sms.sent[0].message, sms.sent.at(-1)!.message], ["5", `${DEBUG_SENDER_KEPT + 4}`]);
    assert.strictEqual(mailer.sent[0].subject, "5");
  }
}

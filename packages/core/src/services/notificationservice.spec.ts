import { suite, test } from "@webda/test";
import * as assert from "assert";
import { readFileSync } from "node:fs";
import { Service } from "./service.js";
import { User } from "../models/user.model.js";
import { WebdaApplicationTest } from "../test/application.js";
import { changeParameters, getStartReads } from "../test/parameterchanges.js";
import type { TestApplication } from "../test/objects.js";
import { useCore } from "../core/hooks.js";
import {
  MultiNotificationParameters,
  MultiNotificationService,
  NotificationService
} from "./notificationservice.service.js";
import { ServiceParameters } from "../services/serviceparameters.js";

class FakeNotification extends Service implements NotificationService {
  template: boolean = false;
  user: boolean = false;
  sent: number = 0;

  async hasNotification(notification: string) {
    return this.template;
  }
  async handleNotificationFor(user: User) {
    return this.user;
  }

  async sendNotification(user: User, notification: string, replacements: any): Promise<void> {
    this.sent++;
  }
}

@suite
class NotificationServiceTest extends WebdaApplicationTest {
  service: MultiNotificationService;
  fakeA: FakeNotification;
  fakeB: FakeNotification;

  getTestConfiguration() {
    return {
      parameters: {
        ignoreBeans: true
      },
      services: {}
    };
  }

  async beforeEach() {
    await super.beforeEach();
    this.service = new MultiNotificationService(
      "notif",
      new MultiNotificationParameters().load({
        senders: ["notifA", "notifB"]
      })
    );
    this.fakeA = new FakeNotification("notifA", new ServiceParameters()).resolve();
    this.fakeB = new FakeNotification("notifB", new ServiceParameters()).resolve();
    this.registerService(this.fakeA);
    this.registerService(this.fakeB);
    this.registerService(this.service);
    this.service.resolve();
  }

  @test
  async cov() {
    assert.strictEqual(await this.service.handleNotificationFor(undefined as any), false);
    assert.strictEqual(await this.service.hasNotification(undefined as any), false);

    this.fakeB.user = true;
    assert.strictEqual(await this.service.handleNotificationFor(undefined as any), true);
    this.fakeA.template = true;
    assert.strictEqual(await this.service.hasNotification(undefined as any), true);

    await this.service.sendNotification(undefined as any, undefined as any, undefined as any);
    assert.strictEqual(this.fakeA.sent + this.fakeB.sent, 0);
    this.fakeA.user = true;
    await this.service.sendNotification(undefined as any, undefined as any, undefined as any);
    assert.strictEqual(this.fakeA.sent + this.fakeB.sent, 1);
    this.fakeB.template = true;
    await this.service.sendNotification(undefined as any, undefined as any, undefined as any);
    assert.strictEqual(this.fakeA.sent + this.fakeB.sent, 2);
    this.service.getParameters().multiple = true;
    await this.service.sendNotification(undefined as any, undefined as any, undefined as any);
    assert.strictEqual(this.fakeA.sent + this.fakeB.sent, 4);
  }

  @test
  async exception() {
    this.service.getParameters().senders.push("unknown");
    assert.throws(() => this.service.resolve(), /Unknown service 'unknown'/);
  }

  /**
   * The services of an application are not known when the schema is built: any name is accepted
   */
  @test
  schemaAcceptsAnyServiceName() {
    const { Schema } = JSON.parse(readFileSync("webda.module.json", "utf-8")).moddas["Webda/MultiNotificationService"];
    assert.deepStrictEqual(Schema.properties.senders.items, { type: "string" });
  }
}

@suite
class NotificationConfigurationTest extends WebdaApplicationTest {
  getTestConfiguration() {
    return {
      parameters: { ignoreBeans: true },
      services: {
        notifA: { type: "Webda/FakeNotification" },
        notifB: { type: "Webda/FakeNotification" },
        notif: { type: "Webda/MultiNotificationService", senders: ["notifA"] }
      }
    };
  }

  async tweakApp(app: TestApplication): Promise<void> {
    app.addModda("Webda/FakeNotification", FakeNotification);
  }

  @test
  async theSendersFollowTheConfiguration() {
    const services: any = useCore().getServices();
    const { notif, notifA, notifB } = services;
    assert.deepStrictEqual(getStartReads("notif"), []);
    assert.deepStrictEqual(notif.senders, [notifA]);
    try {
      assert.deepStrictEqual(await changeParameters({ notif: { senders: ["notifB"] } }), []);
      assert.deepStrictEqual(notif.senders, [notifB]);
      assert.match((await changeParameters({ notif: { senders: ["unknown"] } })).join(), /notif refuses/);
      assert.deepStrictEqual(notif.senders, [notifB]);
      assert.deepStrictEqual(notif.getParameters().senders, ["notifB"]);
      assert.deepStrictEqual(await changeParameters({ notif: { senders: ["notifB", "notifA"] } }), []);
      assert.deepStrictEqual(notif.senders, [notifB, notifA]);
    } finally {
      await changeParameters({});
    }
    assert.deepStrictEqual(notif.senders, [notifA]);
  }
}

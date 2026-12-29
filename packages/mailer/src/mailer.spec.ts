import { suite, test } from "@webda/test";
import {
  SecretString,
  User,
  installConfigurationFactories,
  useCore,
  useService,
  type UnpackedConfiguration
} from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { changeParameters, getStartReads } from "@webda/core/lib/test/index.js";
import type { TestApplication } from "@webda/core/lib/test/objects.js";
import * as assert from "assert";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import * as http from "http";
import juice from "juice";
import { resolve } from "path";
import * as nodemailer from "nodemailer";
import * as sinon from "sinon";
import { Mailer, MailerParameters } from "./index.js";
import { inlineLocalStylesheets } from "./mailer.service.js";

/**
 * Replacements used to take the snapshots with the previous email-templates based mailer
 */
const REPLACEMENTS = {
  infos: { token: "tok&<1>'", expire: 1700000000000, login: "o'neil@x.io" },
  url: "https://x.io/a?b=1&c=2",
  name: "Zoë & <Co>"
};

const TEMPLATES = ["PASSPORT_EMAIL_RECOVERY", "PASSPORT_EMAIL_REGISTER"];

/**
 * Read a snapshot
 * @param template - the template name
 * @returns the snapshot
 */
function snapshot(template: string): { subject: string; html: string; text: string } {
  return JSON.parse(readFileSync(`test/mailer-snapshots/${template}.json`, "utf8"));
}

/**
 * Base for the mailer tests: mocks the transporter
 */
class MailerTestBase extends WebdaApplicationTest {
  mailer;
  lastOptions;
  lastCallback;

  /**
   * Services to add to the mailer
   * @returns services
   */
  getServices(): any {
    return {
      TrueMailer: {
        type: "Webda/Mailer",
        templates: "test/templates",
        host: "smtp.loopingz-infra.svc.cluster.local",
        port: 25,
        secure: false
      }
    };
  }

  /**
   * Register the Mailer from sources, with the compiled parameters schema
   * @param app - the test application
   */
  async tweakApp(app: TestApplication) {
    await super.tweakApp(app);
    installConfigurationFactories(Mailer, MailerParameters, app.getSchema("Webda/Mailer"));
    app.addModda("Webda/Mailer", Mailer);
  }

  getTestConfiguration(): string | Partial<UnpackedConfiguration> | undefined {
    return {
      parameters: {
        ignoreBeans: true
      },
      services: this.getServices()
    };
  }

  async beforeEach() {
    await super.beforeEach();
    this.lastOptions = this.lastCallback = undefined;
    this.mailer = useService("TrueMailer");
    this.mailer.parameters.emailTemplateOptions.juiceResources = undefined;
    // Mocking the transporter
    this.mailer._transporter = {
      sendMail: (options, callback) => {
        this.lastOptions = options;
        this.lastCallback = callback;
        return Promise.resolve();
      }
    };
  }

  async afterEach() {
    sinon.restore();
    await super.afterEach();
  }

  /**
   * Send each snapshot template and compare with the baseline
   */
  async checkSnapshots() {
    for (const template of TEMPLATES) {
      await this.mailer.send({ template, to: "a@b.c", replacements: structuredClone(REPLACEMENTS) });
      const { subject, html, text } = this.lastOptions;
      const expected = snapshot(template);
      assert.deepStrictEqual({ subject, html, text }, expected, template);
    }
  }
}

@suite
class MailerTest extends MailerTestBase {
  @test
  params() {
    const params = new MailerParameters().load({
      templates: "ts",
      templatesEngine: "b"
    });
    assert.strictEqual(params.templates, "ts");
    assert.strictEqual(params.templatesEngine, "b");
    assert.strictEqual(params.templateService, "TemplateService");
  }

  @test
  async transportParametersSurviveSchemaFilteringAndReload() {
    assert.strictEqual(this.mailer.parameters.host, "smtp.loopingz-infra.svc.cluster.local");
    assert.strictEqual(this.mailer.parameters.port, 25);
    assert.strictEqual(this.mailer.parameters.secure, false);
    const former = nodemailer.createTransport({ jsonTransport: true });
    const closed = sinon.spy(former, "close");
    this.mailer._transporter = former;
    assert.deepStrictEqual(
      await changeParameters({
        TrueMailer: { host: "127.0.0.1", port: 2525, secure: false, sender: "noreply@webda.io" }
      }),
      []
    );
    assert.strictEqual(this.mailer.parameters.host, "127.0.0.1");
    assert.strictEqual(this.mailer.parameters.port, 2525);
    assert.strictEqual(this.mailer.parameters.sender, "noreply@webda.io");
    assert.strictEqual(this.mailer._transporter.options.host, "127.0.0.1");
    assert.strictEqual(this.mailer._transporter.options.port, 2525);
    assert.strictEqual(this.mailer._transporter.options.secure, false);
    const second = this.mailer._transporter;
    const secondClosed = sinon.spy(second, "close");
    // A transport option that was not configured at the start
    assert.deepStrictEqual(
      await changeParameters({ TrueMailer: { host: "127.0.0.1", port: 2525, name: "mx.webda.io" } }),
      []
    );
    assert.notStrictEqual(this.mailer._transporter, second);
    assert.strictEqual(secondClosed.callCount, 1);
    assert.strictEqual(this.mailer._transporter.options.name, "mx.webda.io");
    assert.strictEqual(closed.callCount, 0);
    assert.deepStrictEqual(await changeParameters({}), []);
    assert.strictEqual(this.mailer._transporter.options.host, "smtp.loopingz-infra.svc.cluster.local");
    assert.strictEqual(this.mailer._transporter.options.name, undefined);
    // Not before the start
    const stopped: any = new Mailer("Stopped", new MailerParameters().load({})).resolve();
    assert.strictEqual(stopped._transporter, undefined);
  }

  @test
  async templatesFollowTheirParameters() {
    assert.deepStrictEqual(getStartReads("TrueMailer"), []);
    assert.strictEqual(this.mailer.getTemplates().folder, "test/templates");
    assert.deepStrictEqual(await changeParameters({ TrueMailer: { templates: "test/other" } }), []);
    assert.strictEqual(this.mailer.getTemplates().folder, "test/other");
    assert.deepStrictEqual(await changeParameters({}), []);
    assert.strictEqual(this.mailer.getTemplates().folder, "test/templates");
  }

  @test
  async encryptedTransportOptions() {
    // An encrypted SMTP password reaches nodemailer as a plain string
    this.mailer.parameters.transport = undefined;
    this.mailer.parameters.host = "localhost";
    this.mailer.parameters.auth = { user: "webda", pass: new SecretString("plainPassword", "test") };
    await this.mailer.init();
    const options = this.mailer._transporter.transporter.options;
    assert.strictEqual(options.auth.user, "webda");
    assert.strictEqual(options.auth.pass, "plainPassword");
    // The service parameters keep the masked secret
    assert.strictEqual(this.mailer.parameters.auth.pass.constructor.name, "SecretString");
  }

  @test
  async unknownTemplate() {
    assert.strictEqual(await this.mailer.hasNotification("plop"), false);
    await assert.rejects(
      () =>
        this.mailer.send({
          template: "plop",
          from: "test@webda.io",
          replacements: {}
        }),
      /Unknown mail template/
    );
  }

  @test
  async knownTemplate() {
    assert.strictEqual(await this.mailer.hasNotification("PASSPORT_EMAIL_RECOVERY"), true);
  }

  @test
  async knownTemplateOnSend() {
    this.mailer.parameters.sender = "noreply@webda.io";
    try {
      await this.mailer.send({
        template: "PASSPORT_EMAIL_RECOVERY"
      });
    } finally {
      this.mailer.parameters.sender = undefined;
    }
    assert.notStrictEqual(this.lastOptions, undefined);
    assert.notStrictEqual(this.lastOptions.subject, undefined);
    assert.notStrictEqual(this.lastOptions.html, undefined);
    assert.notStrictEqual(this.lastOptions.text, undefined);
    assert.deepStrictEqual(this.lastOptions.from, { address: "noreply@webda.io" });
  }

  @test
  async addressesAreStructuredMailboxes() {
    await this.mailer.send({
      from: "App <App@webda.io>",
      to: "Bob@x.com",
      cc: ["c1@x.com", { name: "C2", address: "c2@x.com" }],
      bcc: null,
      replyTo: '"Support, Team" <help@webda.io>',
      subject: " Welcome\r\nBcc: eve@y.io\u2028x "
    });
    assert.deepStrictEqual(this.lastOptions.from, { name: "App", address: "app@webda.io" });
    assert.deepStrictEqual(this.lastOptions.to, { address: "bob@x.com" });
    assert.deepStrictEqual(this.lastOptions.cc, [{ address: "c1@x.com" }, { name: "C2", address: "c2@x.com" }]);
    assert.strictEqual(this.lastOptions.bcc, null);
    assert.deepStrictEqual(this.lastOptions.replyTo, { name: "Support, Team", address: "help@webda.io" });
    assert.strictEqual(this.lastOptions.subject, "Welcome Bcc: eve@y.io x");
  }

  @test
  async oneStringIsNeverSeveralRecipients() {
    const cases: any[] = [
      { to: "bob@x.com, eve@y.io" },
      { to: "bob@x.com eve@y.io" },
      { to: ["bob@x.com", "Bob <bob@x.com>, Eve <eve@y.io>"] },
      { to: "bob@x.com\r\nBcc: eve@y.io" },
      { to: "bob@x.com", cc: "a@x.com;eve@y.io" },
      { to: "bob@x.com", bcc: "a@x.com, eve@y.io" },
      { to: "bob@x.com", replyTo: "r@x.com\r\nBcc: eve@y.io" },
      { to: "bob@x.com", from: '"App\r\nBcc: eve@y.io" <app@webda.io>' },
      { to: "bob@x.com", sender: "app@webda.io, eve@y.io" }
    ];
    for (const options of cases) {
      this.lastOptions = undefined;
      await assert.rejects(
        () => this.mailer.send({ subject: "s", text: "t", ...options }),
        (err: any) => err.code === "INVALID_EMAIL",
        JSON.stringify(options)
      );
      assert.strictEqual(this.lastOptions, undefined);
    }
  }

  @test
  async transportReceivesOneRecipient() {
    this.mailer._transporter = nodemailer.createTransport(<any>{ streamTransport: true, buffer: true });
    const info = await this.mailer.send({
      from: "App <app@webda.io>",
      to: { name: "Bob, eve@y.io", address: "bob@x.com" },
      subject: "s\r\nBcc: eve@y.io",
      text: "t"
    });
    assert.deepStrictEqual(info.envelope, { from: "app@webda.io", to: ["bob@x.com"] });
    assert.ok(!/^Bcc:/im.test(info.message.toString()));
  }

  @test
  async sendManual() {
    await this.mailer.send({ subject: "mine" });
    assert.notStrictEqual(this.lastOptions, undefined);
    assert.strictEqual(this.lastOptions.subject, "mine");
  }

  @test
  async templateNoResult() {
    const renderer = { has: async () => true, renderAll: async () => ({}) };
    // A single file template is not a mail template
    await assert.rejects(() => this.mailer.send({ template: "HTML_ONLY/html" }), /Unknown mail template/);
    sinon.stub(this.mailer, "getTemplates").returns({ renderer, folder: "test/templates" });
    await this.mailer.send({ template: "mine" });
    assert.notStrictEqual(this.lastOptions, undefined);
    assert.strictEqual(this.lastOptions.subject, undefined);
    assert.strictEqual(this.lastOptions.html, undefined);
    assert.strictEqual(this.lastOptions.text, undefined);
  }

  @test
  async noTransporter() {
    this.mailer._transporter = undefined;
    await assert.rejects(
      () =>
        this.mailer.send({
          template: "PASSPORT_EMAIL_RECOVERY",
          from: "test@webda.io"
        }),
      /Cannot send email as no transporter is defined/
    );
  }

  @test
  async handleNotificationFor() {
    const user = new User();
    assert.strictEqual(await this.mailer.handleNotificationFor(user), false);
    user.load({ email: "test@test.com" });
    assert.strictEqual(await this.mailer.handleNotificationFor(user), true);
  }

  @test
  async sendNotification() {
    let stub = sinon.stub(this.mailer, "send").callsFake(async () => {});
    try {
      const user = new User();
      user.toString = () => "user";
      await assert.rejects(
        () => this.mailer.sendNotification(user, "", undefined, undefined),
        /Cannot find a valid email for user/
      );
      user.load({ email: "test@test.com" });
      await this.mailer.sendNotification(user, "", undefined, undefined);
    } finally {
      stub.restore();
    }
    stub = sinon.stub(this.mailer, "send").callsFake(async () => {
      throw new Error("Fake");
    });
    await assert.rejects(
      () => this.mailer.sendNotification(new User({ email: "test@test.com" }), "", undefined, undefined),
      /Fake/
    );
    stub.restore();
  }

  @test
  async snapshotMatches() {
    const log = sinon.spy(this.mailer, "log");
    await this.checkSnapshots();
    // A stylesheet that is not a file of the templates folder stays a link, and is reported
    for (const href of ["styles.css", "https://fonts.googleapis.com/css?family=Roboto"]) {
      assert.ok(log.getCalls().some(call => call.args[0] === "WARN" && String(call.args[1]).includes(`'${href}'`)));
      assert.ok(this.lastOptions.html.includes(`href="${href}"`), href);
    }
  }

  @test
  async keepsStyleBlockByDefault() {
    // email-templates defaults: style tags are neither applied nor removed
    await this.mailer.send({ template: "STYLED" });
    assert.ok(this.lastOptions.html.includes("<style>p{color:red}</style>"), this.lastOptions.html);
    assert.ok(!this.lastOptions.html.includes('<p style="color: red;">'), this.lastOptions.html);
  }

  @test
  async inlinesStyleBlockWhenConfigured() {
    this.mailer.parameters.emailTemplateOptions.juiceResources = { applyStyleTags: true };
    await this.mailer.send({ template: "STYLED" });
    assert.ok(this.lastOptions.html.includes('<p style="color: red;">'), this.lastOptions.html);
    assert.ok(this.lastOptions.html.includes("<style>p{color:red}</style>"), this.lastOptions.html);
  }

  @test
  async juiceOptionsMerged() {
    const spy = sinon.spy(juice, "juiceDocument");
    this.mailer.parameters.emailTemplateOptions.juiceResources = {
      removeStyleTags: true,
      webResources: { links: false, images: true }
    };
    await this.mailer.send({ template: "STYLED" });
    const options = spy.firstCall.args[1];
    assert.strictEqual(options.applyStyleTags, false);
    assert.strictEqual(options.removeStyleTags, true);
    assert.strictEqual(options.webResources, undefined);
  }

  @test
  async inlinesStylesheetsOfTheTemplatesFolder() {
    await this.mailer.send({ template: "LINKED", replacements: { name: "<b>n</b>" } });
    const html: string = this.lastOptions.html;
    assert.ok(html.includes('<style media="screen">\np.a{color:blue}\n\n</style>'), html);
    assert.ok(html.includes("<style>\np{margin:0}\n\n</style>"), html);
    // Only stylesheet links with an address are replaced
    assert.ok(html.includes('<link rel="icon" href="LINKED/style.css">'), html);
    assert.ok(html.includes('<link rel="stylesheet">'), html);
    assert.ok(html.includes('<link href="LINKED/style.css">'), html);
    assert.ok(html.includes("&lt;b&gt;n&lt;&#x2F;b&gt;"), html);
    // Another folder can be named, and the links can all be kept
    this.mailer.parameters.emailTemplateOptions.juiceResources = { webResources: { relativeTo: "test" } };
    await this.mailer.send({ template: "LINKED" });
    assert.ok(!this.lastOptions.html.includes("p.a{color:blue}"), this.lastOptions.html);
    this.mailer.parameters.emailTemplateOptions.juiceResources = { webResources: { links: false } };
    await this.mailer.send({ template: "LINKED" });
    assert.ok(this.lastOptions.html.includes('href="LINKED/style.css" media="screen"'), this.lastOptions.html);
  }

  @test
  async neverFetchesNorReadsOutsideTheTemplatesFolder() {
    const hits: string[] = [];
    const server = http.createServer((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      res.writeHead(200, { "content-type": "text/css" });
      res.end(".remote-marker{color:blue}");
    });
    await new Promise<void>(ok => server.listen(22010, "127.0.0.1", ok));
    const outside = resolve("test/outside.css");
    const kept = [
      "http://127.0.0.1:22010/remote.css",
      "//127.0.0.1:22010/protocol-relative.css",
      "\\\\127.0.0.1\\share\\unc.css",
      "../outside.css",
      "LINKED/../../outside.css",
      outside,
      `file://${outside}`,
      "RAW/html.mustache",
      "missing.css",
      "LINKED/style.css\u0000.css"
    ];
    const content =
      kept.map(href => `<link rel="stylesheet" href="${href}">`).join("") +
      '<link rel="stylesheet" href="LINKED/style.css?v=1#top">';
    try {
      await this.mailer.send({ template: "RAW", replacements: { content, name: content } });
    } finally {
      await new Promise(ok => server.close(ok));
    }
    const html: string = this.lastOptions.html;
    assert.deepStrictEqual(hits, []);
    for (const marker of ["outside-marker", "remote-marker", "{{{content}}}"]) {
      assert.ok(!html.includes(marker), marker);
    }
    for (const href of kept) {
      assert.ok(html.includes(`<link rel="stylesheet" href="${href}">`), href);
    }
    // A value the template author inserts unescaped can only name a stylesheet of the templates folder
    assert.strictEqual(html.split("p.a{color:blue}").length, 2);
    // The same value in an escaped placeholder is text
    assert.ok(html.includes("&lt;link rel&#x3D;&quot;stylesheet&quot;"), html);
  }

  /**
   * A mounted Kubernetes ConfigMap serves its files from a folder named after a date: `..2026_01_01/`
   */
  @test
  async folderNamedWithTwoDotsIsInside() {
    const folder = mkdtempSync(resolve("test/tmp-"));
    try {
      mkdirSync(resolve(folder, "..2026_01_01"));
      writeFileSync(resolve(folder, "..2026_01_01", "own.css"), ".own{}");
      assert.strictEqual(
        await inlineLocalStylesheets('<link rel="stylesheet" href="..2026_01_01/own.css">', folder),
        "<style>\n.own{}\n</style>"
      );
      const parent = '<link rel="stylesheet" href="../outside.css">';
      assert.strictEqual(await inlineLocalStylesheets(parent, folder), parent);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }

  @test
  async symbolicLinkOutOfTheFolderIsNotRead() {
    const folder = mkdtempSync(resolve("test/tmp-"));
    try {
      writeFileSync(resolve(folder, "own.css"), ".own{}");
      try {
        symlinkSync(resolve("test/outside.css"), resolve(folder, "leak.css"));
      } catch {
        // Symbolic links need a privilege on some systems
        writeFileSync(resolve(folder, "leak.txt"), "");
      }
      const skipped: string[] = [];
      const html = await inlineLocalStylesheets(
        '<link rel="stylesheet" href="own.css"><link rel="stylesheet" href="leak.css">',
        folder,
        href => skipped.push(href)
      );
      assert.strictEqual(html, '<style>\n.own{}\n</style><link rel="stylesheet" href="leak.css">');
      assert.deepStrictEqual(skipped, ["leak.css"]);
      // Without a callback, a link that is kept is silent
      assert.strictEqual(
        await inlineLocalStylesheets('<link rel="stylesheet" href="leak.css">', folder),
        '<link rel="stylesheet" href="leak.css">'
      );
      assert.strictEqual(await inlineLocalStylesheets("<p>no link</p>", folder), "<p>no link</p>");
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }

  @test
  juiceTableElements() {
    // email-templates `juiceSettings` default, a juice global setting
    assert.deepStrictEqual(juice.tableElements, ["TABLE"]);
  }

  @test
  privateRendererCache() {
    assert.strictEqual(this.mailer.getTemplates().renderer.options.cache, true);
    sinon.stub(useCore(), "isDebug").returns(true);
    this.mailer.templatesSource = undefined;
    assert.strictEqual(this.mailer.getTemplates().renderer.options.cache, false);
  }

  @test
  async htmlOnlyTemplateGetsText() {
    await this.mailer.send({ template: "HTML_ONLY", replacements: { name: "a" } });
    assert.strictEqual(this.lastOptions.text, "Hi a");
    assert.strictEqual(this.lastOptions.subject, undefined);
  }

  @test
  parametersDefaults() {
    const params = new MailerParameters().load({ sender: "me@webda.io" });
    assert.ok(params instanceof MailerParameters);
    assert.strictEqual(params.sender, "me@webda.io");
    assert.strictEqual(params.templateService, "TemplateService");
    assert.deepStrictEqual(params.emailTemplateOptions, {});
  }

  @test
  async renderErrorsPropagate() {
    const renderAll = sinon.stub();
    sinon.stub(this.mailer, "getTemplates").returns({ renderer: { has: async () => true, renderAll }, folder: "." });
    // Only a missing template becomes "Unknown mail template", other failures reach the caller untouched
    renderAll.rejects(new Error("engine failure"));
    await assert.rejects(() => this.mailer.send({ template: "X" }), /engine failure/);
    renderAll.returns(Promise.reject(null));
    await assert.rejects(
      () => this.mailer.send({ template: "X" }),
      (err: any) => err === null
    );
    assert.strictEqual(this.lastOptions, undefined);
  }

  @test
  async juiceErrorPropagates() {
    sinon.stub(juice, "juiceDocument").throws(new Error("juice failure"));
    await assert.rejects(() => this.mailer.send({ template: "STYLED" }), /juice failure/);
    assert.strictEqual(this.lastOptions, undefined);
  }

  @test
  async localeIsPassed() {
    const renderAll = sinon.stub().resolves({ subject: "  Hi  " });
    sinon.stub(this.mailer, "getTemplates").returns({ renderer: { has: async () => true, renderAll }, folder: "." });
    await this.mailer.send({ template: "X", locale: "fr", replacements: { a: 1 } });
    assert.strictEqual(renderAll.firstCall.args[0], "X");
    assert.strictEqual(renderAll.firstCall.args[1].a, 1);
    assert.ok(renderAll.firstCall.args[1].now instanceof Date);
    assert.deepStrictEqual(renderAll.firstCall.args[2], { locale: "fr" });
    assert.strictEqual(this.lastOptions.subject, "Hi");
  }
}

/**
 * No mailer templates: the TemplateService renders
 */
@suite
class MailerThroughServiceTest extends MailerTestBase {
  getServices() {
    return {
      TemplateService: { type: "Webda/TemplateService", folders: ["test/templates"] },
      TrueMailer: { type: "Webda/Mailer" }
    };
  }

  @test
  async snapshotThroughService() {
    assert.strictEqual(this.mailer.getTemplates().renderer, useService("TemplateService"));
    assert.strictEqual(this.mailer.getTemplates().folder, "test/templates");
    await this.checkSnapshots();
  }
}

/**
 * Explicit mailer templates win over a configured TemplateService
 */
@suite
class MailerExplicitFolderTest extends MailerTestBase {
  getServices() {
    return {
      TemplateService: { type: "Webda/TemplateService", folders: ["test/empty"] },
      TrueMailer: { type: "Webda/Mailer", templates: "test/templates" }
    };
  }

  @test
  async explicitFolderWinsOverService() {
    assert.notStrictEqual(this.mailer.getTemplates().renderer, useService("TemplateService"));
    assert.strictEqual(await this.mailer.hasNotification("PASSPORT_EMAIL_RECOVERY"), true);
  }
}

/**
 * Neither mailer templates nor TemplateService: private renderer on ./templates
 */
@suite
class MailerDefaultFolderTest extends MailerTestBase {
  getServices() {
    return {
      TrueMailer: { type: "Webda/Mailer" }
    };
  }

  @test
  async defaultFolder() {
    assert.strictEqual(this.mailer.getTemplates().folder, "./templates");
    assert.strictEqual(await this.mailer.hasNotification("PASSPORT_EMAIL_RECOVERY"), false);
  }
}

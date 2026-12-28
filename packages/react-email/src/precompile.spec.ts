import { suite, test } from "@webda/test";
import { TemplateRenderer } from "@webda/templates";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import * as assert from "assert";
import { existsSync } from "fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { resolve } from "path";
import { vi } from "vitest";
import { importEmail } from "./loader.js";
import { precompile } from "./precompile.js";
import { legacyRender } from "../test/legacy-email-renderer.js";

const source = "test/emails-precompile";

@suite
class PrecompileTest {
  output: string;

  async makeOutput() {
    this.output = await mkdtemp(resolve("test/tmp-"));
    return this.output;
  }

  async afterEach() {
    vi.restoreAllMocks();
    if (this.output) {
      await rm(this.output, { recursive: true, force: true });
    }
  }

  @test
  async matchesLegacyScript() {
    const output = await this.makeOutput();
    await precompile({ source, output });
    const legacy = await legacyRender(await importEmail(resolve(source, "event-confirmation/email.tsx")));
    // The legacy script wrote unescaped placeholders in the html: they are now escaped ones
    assert.ok(legacy.html.includes("{{{firstName}}}"));
    assert.strictEqual(
      await readFile(resolve(output, "event-confirmation/html.mustache"), "utf8"),
      legacy.html.replace(/\{\{\{(\w+)\}\}\}/g, "{{$1}}")
    );
    assert.strictEqual(await readFile(resolve(output, "event-confirmation/text.mustache"), "utf8"), legacy.text);
    assert.strictEqual(await readFile(resolve(output, "event-confirmation/subject.mustache"), "utf8"), legacy.subject);
  }

  @test
  async mustacheRoundTrip() {
    const output = await this.makeOutput();
    await precompile({ source, output });
    const rendered = await new TemplateRenderer({ folders: [output] }).renderAll("event-confirmation", {
      firstName: "Ada"
    });
    assert.match(rendered.html, /Hi\s*(<!-- -->)?\s*Ada/);
    assert.strictEqual(rendered.subject, "You're registered! See you at the event");
  }

  @test
  async htmlPlaceholdersAreEscaped() {
    const root = await this.makeOutput();
    await this.writeTree(resolve(root, "emails"), {
      "hello/email.tsx": [
        "export default function Hello({ name, url, signature }) {",
        "  return <div><a href={url}>Hi {name}</a><div dangerouslySetInnerHTML={{ __html: signature }} /></div>;",
        "}",
        'Hello.PreviewProps = { name: "Marie", url: "https://x.io", signature: "<i>team</i>" };',
        'Hello.UnescapedProps = ["signature"];',
        "Hello.Subject = p => `Hi ${p.name}`;",
        ""
      ].join("\n")
    });
    const output = resolve(root, "out");
    await precompile({ source: resolve(root, "emails"), output });
    const html = await readFile(resolve(output, "hello/html.mustache"), "utf8");
    // Only the key the component marks is inserted as raw html
    assert.deepStrictEqual(html.match(/\{\{\{?\w+\}?\}\}/g)?.sort(), ["{{name}}", "{{url}}", "{{{signature}}}"].sort());
    assert.strictEqual(await readFile(resolve(output, "hello/subject.mustache"), "utf8"), "Hi {{{name}}}");
    const markup = '<b id="injected">x</b><link rel="stylesheet" href="http://127.0.0.1:22011/remote.css">';
    const rendered = await new TemplateRenderer({ folders: [output] }).renderAll("hello", {
      name: markup,
      url: 'https://x.io/?a=1&b="2"',
      signature: "<i>team</i>"
    });
    assert.ok(!rendered.html.includes("<b id") && !rendered.html.includes("<link"), rendered.html);
    assert.ok(rendered.html.includes("&lt;b id&#x3D;&quot;injected&quot;&gt;"), rendered.html);
    assert.ok(
      rendered.html.includes('href="https:&#x2F;&#x2F;x.io&#x2F;?a&#x3D;1&amp;b&#x3D;&quot;2&quot;"'),
      rendered.html
    );
    assert.ok(rendered.html.includes("<i>team</i>"), rendered.html);
    // The subject and the text are not html: the value is not escaped there
    assert.strictEqual(rendered.subject, `Hi ${markup}`);
    assert.ok(rendered.text.includes(markup), rendered.text);
  }

  /**
   * Every raw placeholder of the html is escaped, whatever its name and wherever it comes from
   */
  @test
  async onlyTheMarkedPropsStayRaw() {
    const root = await this.makeOutput();
    await this.writeTree(resolve(root, "emails"), {
      "odd/email.tsx": [
        "export default function Odd(props) {",
        '  return <div>{props["a&b"]} {props["$&"]} {"{{{typed}}}"} {props.raw}</div>;',
        "}",
        'Odd.PreviewProps = { "a&b": "1", "$&": "2", raw: "3" };',
        'Odd.UnescapedProps = ["raw"];',
        ""
      ].join("\n")
    });
    const output = resolve(root, "out");
    await precompile({ source: resolve(root, "emails"), output });
    const html = await readFile(resolve(output, "odd/html.mustache"), "utf8");
    assert.deepStrictEqual(html.match(/\{+[^{}]+\}+/g), ["{{a&amp;b}}", "{{$&amp;}}", "{{typed}}", "{{{raw}}}"]);
  }

  @test
  async functionSubjectPrecompiled() {
    const output = await this.makeOutput();
    await precompile({ source, output });
    assert.strictEqual(
      await readFile(resolve(output, "function-subject/subject.mustache"), "utf8"),
      "Hi {{{firstName}}}"
    );
  }

  @test
  async nonStringPropsSkipped() {
    const output = await this.makeOutput();
    const logger = new MemoryLogger(useWorkerOutput(), "TRACE", 2000, true);
    let result;
    try {
      result = await precompile({ source, output });
    } finally {
      logger.close();
    }
    assert.ok(result.skipped.includes("object-props"));
    assert.ok(!existsSync(resolve(output, "object-props")));
    const warns = logger
      .getMessages()
      .filter(m => JSON.stringify(m).includes("PreviewProps.items") && JSON.stringify(m).includes("WARN"));
    assert.ok(warns.length >= 1);
  }

  @test
  async localeTemplates() {
    const output = await this.makeOutput();
    const result = await precompile({ source, output });
    assert.ok(result.generated.includes("event-confirmation/fr-FR"));
    assert.ok(existsSync(resolve(output, "event-confirmation/fr-FR/subject.mustache")));
    const flat = (html: string) => html.replaceAll("<!-- -->", "");
    const fr = flat(await readFile(resolve(output, "event-confirmation/fr-FR/html.mustache"), "utf8"));
    assert.match(fr, /Locale:\s*fr-FR/);
    assert.ok(result.generated.includes("greeting/fr"));
    assert.match(flat(await readFile(resolve(output, "greeting/fr/html.mustache"), "utf8")), /\(\s*fr\s*\)/);
  }

  @test
  async renderErrorFails() {
    const output = await this.makeOutput();
    const result = await precompile({ source: "test/emails-throwing", output });
    assert.deepStrictEqual(result.failed, ["kaboom"]);
    assert.ok(!existsSync(resolve(output, "kaboom/html.mustache")));
  }

  @test
  async previewPropsUntouched() {
    const output = await this.makeOutput();
    await precompile({ source, output });
    const component = await importEmail(resolve(source, "event-confirmation/email.tsx"));
    assert.strictEqual(component.PreviewProps?.firstName, "Marie");
  }

  /**
   * Write an email source tree under a temporary folder
   * @param root - the folder
   * @param files - relative path to content
   */
  async writeTree(root: string, files: Record<string, string>) {
    for (const [name, content] of Object.entries(files)) {
      await mkdir(resolve(root, name, ".."), { recursive: true });
      await writeFile(resolve(root, name), content);
    }
  }

  @test
  async edgeCases() {
    const root = await this.makeOutput();
    await this.writeTree(resolve(root, "emails"), {
      "README.md": "not an email",
      "bare/email.tsx": "export default function Bare() { return <p>Bare</p>; }\n",
      "bare/helper.tsx": "export default function Helper() { return <p>Helper</p>; }\n",
      "node_modules/skipped/email.tsx": "export default function Skipped() { return <p>Skipped</p>; }\n",
      "plain-throw/email.tsx": [
        "export default function Plain() { return <p>Plain</p>; }",
        'Plain.Subject = () => { throw "plain failure"; };',
        ""
      ].join("\n")
    });
    // Default source and output resolve against the working directory
    vi.spyOn(process, "cwd").mockReturnValue(root);
    const result = await precompile({});
    assert.deepStrictEqual(result.generated, ["bare"]);
    assert.deepStrictEqual(result.failed, ["plain-throw"]);
    // No PreviewProps and no Subject: rendered as is, with the legacy default subject
    assert.strictEqual(await readFile(resolve(root, "templates/bare/subject.mustache"), "utf8"), "No Subject");
    assert.ok(!existsSync(resolve(root, "templates/node_modules")));
  }
}

import { suite, test } from "@webda/test";
import * as assert from "assert";
import { PassThrough } from "node:stream";
import { vi } from "vitest";

const written: string[] = [];

vi.mock("terminal-kit", async original => {
  const { default: termkit }: any = await original();
  const stdout: any = new PassThrough();
  stdout.columns = 160;
  stdout.rows = 40;
  stdout.isTTY = true;
  stdout.on("data", (chunk: Buffer) => written.push(chunk.toString()));
  const terminal = termkit.createTerminal({
    stdin: new PassThrough(),
    stdout,
    generic: "xterm-256color",
    appId: "test"
  });
  Object.defineProperties(terminal, { width: { value: 160 }, height: { value: 40 } });
  return { default: { terminal } };
});

const { default: termkit } = await import("terminal-kit");
const { DebugTui } = await import("./tui.js");
const { safeTerminal } = await import("./safeterminal.js");

const HOSTILE = "A\u001b[2J\u001b]0;title\u0007^r%s\nB\u009b31m";
const VISIBLE = "A\\x1b[2J\\x1b]0;title\\x07^r%s\\nB\\x9b31m";

@suite
class SafeTerminalTest {
  /**
   * Render a tab with hostile data
   * @param tab - index of the tab
   * @param prepare - set the data of its panel
   * @returns what goes to the terminal
   */
  async render(tab: number, prepare: (panel: any) => void): Promise<string> {
    const tui: any = new DebugTui(1);
    tui.running = true;
    tui.activeTab = tab;
    tui.appInfo = { package: { name: HOSTILE }, workingDirectory: "/x" };
    prepare(tui.panels[tab]);
    await new Promise(resolve => setImmediate(resolve));
    written.length = 0;
    tui.render();
    await new Promise(resolve => setImmediate(resolve));
    return written.join("");
  }

  @test
  async nothingTheApplicationSendsDrivesTheTerminal() {
    const operation = { id: HOSTILE, summary: HOSTILE, rest: { method: "GET", url: HOSTILE } };
    const service = { name: HOSTILE, type: HOSTILE, state: HOSTILE, configuration: { a: HOSTILE } };
    const model = { id: HOSTILE, plural: HOSTILE, actions: [HOSTILE] };
    const cases: [number, (panel: any) => void][] = [
      [0, p => p.onWsEvent({ type: "log", level: "INFO", message: HOSTILE })],
      [1, p => (p.models = [model, model])],
      [1, p => Object.assign(p, { models: [model], detailMode: true })],
      [2, p => (p.services = [service, service])],
      [2, p => Object.assign(p, { services: [service], detailMode: true })],
      [3, p => (p.operations = [operation, operation])],
      [3, p => Object.assign(p, { operations: [operation], detailMode: true })],
      [4, p => p.handleEvent({ type: "request", id: "1", method: HOSTILE, url: HOSTILE, timestamp: 1 })],
      [
        4,
        p =>
          Object.assign(p, {
            detailId: "1",
            detail: {
              method: "GET",
              url: HOSTILE,
              requestHeaders: { [HOSTILE]: HOSTILE },
              error: { message: HOSTILE, stack: HOSTILE },
              responseBody: { kind: "text", content: HOSTILE }
            }
          })
      ]
    ];
    for (const [index, [tab, prepare]] of cases.entries()) {
      const out = await this.render(tab, prepare);
      assert.ok(out.includes("A\\x1b[2J"), `case ${index}: ${JSON.stringify(out)}`);
      for (const raw of ["\u001b[2J", "\u001b]0;", "\u0007", "\u009b", "\n"]) {
        assert.ok(!out.includes(raw), `case ${index} writes ${JSON.stringify(raw)}: ${JSON.stringify(out)}`);
      }
    }
    const logs = await this.render(0, p => p.onWsEvent({ type: "log", level: "INFO", message: HOSTILE }));
    assert.ok(logs.includes(VISIBLE), JSON.stringify(logs));
  }

  @test
  async stylesAndMovesStillWork() {
    const calls: any[] = [];
    const print: any = (...args: any[]) => calls.push(args);
    print.width = 12;
    print.moveTo = (...args: any[]) => calls.push(["moveTo", ...args]);
    const term = safeTerminal(print);
    assert.strictEqual(term.width, 12);
    term.moveTo(1, 2);
    // A terminal without unformatted output still gets the escaped text
    term("a\u001b");
    assert.deepStrictEqual(calls, [["moveTo", 1, 2], ["a\\x1b"]]);
  }

  @test
  async whatACallReturnsIsSafeToo() {
    const term = safeTerminal(termkit.terminal);
    written.length = 0;
    term.moveTo(1, 2).red(HOSTILE);
    term.bold("a").blue(HOSTILE);
    await new Promise(resolve => setImmediate(resolve));
    const out = written.join("");
    assert.strictEqual(out.split(VISIBLE).length, 3, JSON.stringify(out));
    assert.ok(!out.includes("\u001b[2J"), JSON.stringify(out));
  }
}

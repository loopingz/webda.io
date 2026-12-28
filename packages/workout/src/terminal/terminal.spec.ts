import { describe, it, beforeEach, afterEach } from "vitest";
import * as assert from "assert";
import chalk from "yoctocolors";
import { stdin } from "mock-stdin";
import { nextTick } from "process";
import * as sinon from "sinon";
import { WorkerInput, WorkerInputType, WorkerMessage, WorkerOutput, WorkerProgress } from "../core.js";
import { Terminal } from "./terminal.js";

// This is needed to trigger stdin within github-actions
const mockStdin = stdin();

describe("TerminalTest", () => {
  let output: WorkerOutput;
  let terminal: Terminal;
  const stubs: { [key: string]: any } = {};

  beforeEach(async () => {
    Terminal.refreshSpeed = 10;
    stubs["process.on"] = sinon.stub(process, "on");
    stubs["process.stdout.on"] = sinon.stub(process.stdout, "on");
    stubs["process.stdout.write"] = sinon.stub(process.stdout, "write");
    output = new WorkerOutput();
    // By default will fallback
    terminal = new Terminal(output, "INFO", "", true);
    stubs["clearScreen"] = sinon.stub(terminal, "clearScreen");
  });

  afterEach(async () => {
    for (const i in stubs) {
      try {
        stubs[i].restore();
      } catch (e) {}
    }
  });

  it("output", async () => {
    await terminal.router(new WorkerMessage("output", output, { data: "line1\nline2" }));
    assert.deepStrictEqual(terminal.history.slice(-2), ["line1", "line2"]);
  });

  it("cov", async () => {
    new Terminal(output);
    new Terminal(output, undefined, undefined, false);
    output.setInteractive(true);
    output.log("INFO", "Test");

    terminal.height = 50;
    terminal.width = 100;

    terminal.setLogo(["LOOPZ", "LOOPZ", "LOOPZ", "LOOPZ", "LOOPZ"]);
    terminal.close();
    terminal.close();
    output.addListener("message", terminal.listener);
    terminal.resize();
    terminal.inputValue = "pl";
    terminal.onData("\x7f");
    assert.ok(terminal.inputValue === "p");
    terminal.onData("\u001B\u005B\u0035\u007e");
    terminal.onData("\u001B\u005B\u0036\u007e");
    terminal.onData("\u001B\u005B\u0042");
    terminal.onData("\u001B\u005B\u0041");
    const uuidP = output.requestInput("My Question", undefined, [new RegExp(/\d+/)], true);
    await new Promise(resolve => nextTick(resolve));
    assert.ok(terminal.inputs.length > 0, `Should have one input ${JSON.stringify(output.listeners)}`);
    terminal.onData("\x0d");
    terminal.onData("\x7f");
    terminal.displayFooter();
    terminal.onData("12");

    terminal.onData("\x0d");
    assert.ok((await uuidP) === "12");
    terminal.onData("\x0d");
    output.log("INFO", "Test4");
    terminal.height = 50;
    terminal.width = 100;
    terminal.setLogo([]);
    terminal.displayHistory(10000, false);

    terminal.historySize = 10;
    for (let i = 0; i < 12; i++) {
      terminal.pushHistory("plop");
    }

    assert.ok(terminal.history.length === 10);
    terminal.setTitle("plop".repeat(200));
    terminal.displayTitle();

    terminal.scrollY = 1;
    terminal.scrollUp(10);
    assert.ok(terminal.scrollY === 0);
    terminal.scrollY = -1;
    terminal.scrollDown(10);
    assert.strictEqual(terminal.scrollY, -1);
    terminal.scrollDown(10000);
    assert.strictEqual(terminal.scrollY, -1);

    terminal.width = 30;
    terminal.displayProgress(new WorkerProgress("uu", 100, [], "longtitle".repeat(100)));
  });

  it("progress", async () => {
    output.startProgress("mine", 100, "test");
    output.incrementProgress(10, "mine");
    await new Promise(resolve => setTimeout(resolve, 200));
    terminal.resize();
    output.incrementProgress(100, "mine");
  });

  it("testColorDisplayStripping", async () => {
    const str =
      "\u001b[33m WARN\u001b[39m] \u001b[33mCannot resolve require /datas/git/lib/handlers/batch_idents.js Not a webda application folder or webda.config.json file: ../webda.config.json\u001b[39m";
    const res = terminal.displayString(str, 40);
    assert.strictEqual(res.endsWith("...\u001b[39m"), true);
  });

  it("testFallback", async () => {
    terminal = new Terminal(output, "INFO", "", false);
  });

  it("testHistory", async () => {
    output.log("WARN", "coucou");
    output.openGroup("group1");
    output.log("WARN", "coucou2");
    output.log("TRACE", "coucou3");
    const res = terminal.displayHistory(12);
  });

  it("escapes what the application gives it", async () => {
    const hostile = "a\nb\u001b[2J";
    const escaped = "a\\nb\\x1b[2J";
    terminal.width = 200;
    output.setTitle(hostile);
    output.openGroup(hostile);
    output.log("WARN", "in group");
    output.closeGroup();
    output.startProgress("p1", 100, hostile);
    await new Promise(resolve => nextTick(resolve));
    const screen = terminal.displayHistory(20) + terminal.displayFooter();
    assert.strictEqual(terminal.title, escaped);
    assert.ok(screen.includes(`${escaped}`), JSON.stringify(screen));
    assert.ok(!screen.includes("\u001b[2J") && !screen.includes("a\nb"), JSON.stringify(screen));
    assert.strictEqual(terminal.displayProgress(new WorkerProgress("x", 1, [], hostile)).split("\n").length, 2);
    terminal.inputs = [new WorkerInput("u", hostile, WorkerInputType.STRING, [])];
    await terminal.displayScreen();
    const written = stubs["process.stdout.write"]
      .getCalls()
      .map((c: any) => String(c.args[0]))
      .join("");
    assert.ok(written.includes(`${escaped}: `) && !written.includes("\u001b[2J"), JSON.stringify(written));
    terminal.inputs = [];
  });

  it("testDisplayString", () => {
    let test = terminal.displayString("Test" + "plop" + " " + "yep", 50);
    assert.strictEqual(test.length, 50);
    const coloredString = "Test" + chalk.yellow("plop") + " " + chalk.blue("yep");
    test = terminal.displayString(coloredString, 50);
    // The length depends on whether colors are enabled:
    // - Without colors: 50 (just padding)
    // - With yoctocolors: 60 (shorter escape codes than old chalk's 70)
    // Test that it's at least 50 (minimum) and matches the actual colored string length
    assert.ok(test.length >= 50);
    assert.strictEqual(test.length, 50 + coloredString.length - 12); // 12 is visible text length
  });

  it("testFooter", async () => {
    let res = terminal.displayFooter();
    output.setTitle("Plop");
    res = terminal.displayFooter();
    output.startProgress("progress1", 100);
    res = terminal.displayFooter();
    output.updateProgress(34);
    output.startProgress("progress2", 100);
    res = terminal.displayFooter();
  });

  it("title", () => {
    terminal.setTitle();
    assert.strictEqual(terminal.title, "");
    terminal.setTitle("plop");
    assert.strictEqual(terminal.title, "plop");
  });

  it("logos", () => {
    terminal.setLogo(undefined);
    assert.deepStrictEqual(terminal.getLogo(), []);
    assert.strictEqual(terminal.logoWidth, 0);
    terminal.setLogo([chalk.yellow("ADB"), "B"]);
    assert.strictEqual(terminal.logoWidth, 3);
  });

  it("position", async () => {
    stubs["clearScreen"].restore();
    terminal.clearScreen();
    terminal.scrollUp(1);
    terminal.scrollDown(1);
    terminal.scrollUp(-1);
    terminal.scrollDown(-1);

    // router log without msg.log
    await terminal.router({ type: "log" } as any);

    // Ctrl+C onData
    const killStub = sinon.stub(process, "kill");
    try {
      terminal.onData("\x03");
      assert.strictEqual(killStub.calledOnce, true);
    } finally {
      killStub.restore();
    }

    // displayHistory when logo has more lines than linesData
    terminal.height = 32;
    terminal.width = 60;
    terminal.setLogo(Array.from({ length: 40 }, () => "LOGO"));
    terminal.displayHistory(5, true);

    // Constructor when process.stdin.setRawMode is undefined
    const origRawMode = process.stdin.setRawMode;
    try {
      (process.stdin as any).setRawMode = undefined;
      const t2 = new Terminal(output, "INFO", "", true);
      t2.close();
    } finally {
      process.stdin.setRawMode = origRawMode;
    }
  });

  it("inputs", async () => {
    output.setInteractive(true);
    // Backspace on an empty input is a no-op
    terminal.onData("\x7f");
    assert.strictEqual(terminal.inputValue, "");
    // A request without input is ignored
    await terminal.router(new WorkerMessage("input.request", output));
    assert.strictEqual(terminal.inputs.length, 0);

    const password = output.requestInput("Password", WorkerInputType.PASSWORD);
    output.requestInput("Name");
    output.requestInput("City");
    await new Promise(resolve => nextTick(resolve));
    assert.strictEqual(terminal.inputs.length, 3);
    const write = stubs["process.stdout.write"];
    write.resetHistory();
    terminal.onData("secret");
    terminal.displayScreen();
    // The password is masked
    const prompt = String(write.lastCall.args[0]);
    assert.ok(prompt.includes("Password: ") && prompt.endsWith("******"), `Got ${JSON.stringify(prompt)}`);
    assert.ok(!prompt.includes("secret"));
    // Answering the first input keeps the cursor visible while other inputs are pending
    write.resetHistory();
    terminal.onData("\x0d");
    assert.strictEqual(await password, "secret");
    assert.ok(terminal.inputs.length > 0);
    assert.ok(!write.getCalls().some(c => c.args[0] === "\x1B[?25l"));
  });

  it("emptyMessages", async () => {
    const size = terminal.history.length;
    // Output without data is an empty line
    await terminal.router(new WorkerMessage("output", output));
    assert.deepStrictEqual(terminal.history.slice(size), [""]);
    // Title without value
    terminal.handleTitleMessage(new WorkerMessage("title.set", output));
    assert.strictEqual(terminal.title, "");
    // A stopped progress does not keep the progress footer
    const progress = new WorkerProgress("done", 10, []);
    progress.updateProgress(10);
    await terminal.router(new WorkerMessage("progress.stop", output, { progresses: { done: progress } }));
    assert.strictEqual(terminal.hasProgress, false);
    // Progress without title
    progress.title = undefined;
    assert.ok(terminal.displayProgress(progress).includes("10/10 100.00%"));
  });
});

import {
  Service,
  ServiceParameters,
  WebContext,
  WebdaError,
  registerOperation,
  registerSchema,
  useApplication,
  useContext
} from "@webda/core";

/** Observations of the fixture's generators. */
export const fixtureState = {
  connectClosed: false,
  ticksClosed: false,
  floodClosed: false,
  echoCalls: 0,
  sums: [] as string[],
  notes: [] as any[],
  /** How the input of each Fixture.Connect ended */
  connects: [] as string[],
  release: undefined as undefined | (() => void),
  /** Lets Fixture.Ticks yield past its first tick */
  open() {
    this.release?.();
  }
};

/**
 * Header of the current call, through the operation context
 * @returns the result
 */
const authorization = () => useContext<WebContext>().getHttpContext()?.getUniqueHeader("authorization") ?? "none";

/** Streaming operations for the transport tests. */
export class GrpcFixtureService extends Service {
  /**
   * Load parameters
   * @param params - raw parameters
   * @returns parameters
   */
  loadParameters(params: any): ServiceParameters {
    return new ServiceParameters().load(params);
  }

  /**
   * Return the text
   * @param text - text to echo
   * @returns the text
   */
  echo(text: string) {
    fixtureState.echoCalls++;
    if (text === "boom") throw new WebdaError.NotFound("Nothing to echo");
    return { text, authorization: authorization() };
  }

  /**
   * An operation failing with an internal error whose message must not leave the server
   * @param _text - unused
   * @returns never
   */
  leak(_text: string): { text: string } {
    throw new Error("secret database password");
  }

  /**
   * Bidirectional operation that never reads its input and keeps producing until it is cancelled
   * @param _frames - incoming frames, ignored
   * @returns outgoing frames
   */
  async *flood(_frames: AsyncIterable<{ frame: string }>) {
    try {
      for (;;) {
        yield { frame: "tick" };
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    } finally {
      fixtureState.floodClosed = true;
    }
  }

  /**
   * An operation that raises a cancellation itself, the client being still there
   * @param _text - unused
   * @returns never
   */
  abort(_text: string): { text: string } {
    throw new WebdaError.OperationCancelledError();
  }

  /**
   * Server stream gated after the first tick
   * @param n - ticks
   * @returns the ticks
   */
  async *ticks(n: number) {
    try {
      yield { index: 1 };
      await new Promise<void>(resolve => (fixtureState.release = resolve));
      for (let index = 2; index <= n; index++) yield { index };
    } finally {
      fixtureState.ticksClosed = true;
    }
  }

  /**
   * An operation whose whole input is optional
   * @param text - the text
   * @returns the text
   */
  touch(text?: string) {
    fixtureState.echoCalls++;
    return { text: text ?? "none", authorization: "" };
  }

  /**
   * Keep a note
   * @param note - the note, as the operation receives it
   * @returns nothing of interest
   */
  save(note: unknown) {
    fixtureState.notes.push(note);
    return { total: 1 };
  }

  /**
   * Keep streamed notes
   * @param notes - the notes, as the operation receives them
   * @returns their number
   */
  async saveAll(notes: AsyncIterable<unknown>) {
    let total = 0;
    for await (const note of notes) {
      fixtureState.notes.push(note);
      total++;
    }
    return { total };
  }

  /**
   * Keep streamed notes, each acknowledged
   * @param notes - the notes
   * @returns the acknowledgements
   */
  async *saveEach(notes: AsyncIterable<unknown>) {
    for await (const note of notes) {
      fixtureState.notes.push(note);
      yield { total: 1 };
    }
  }

  /**
   * Client stream
   * @param values - the values
   * @returns their sum
   */
  async sum(values: AsyncIterable<{ value: number }>) {
    let total = 0;
    try {
      for await (const v of values) total += v.value;
    } catch (err) {
      fixtureState.sums.push(`cut after ${total}: ${(err as Error).name}`);
      throw err;
    }
    fixtureState.sums.push(`complete ${total}`);
    return { total };
  }

  /**
   * Bidirectional: greets with the caller's authorization header, then echoes every frame
   * @param frames - incoming frames
   * @returns outgoing frames
   */
  async *connect(frames: AsyncIterable<{ frame: string }>) {
    let input = "left";
    try {
      yield { frame: `hello ${authorization()}` };
      for await (const f of frames) {
        if (f.frame === "fail") throw new WebdaError.NotFound("No such frame");
        if (f.frame === "bye") return;
        yield { frame: `echo ${f.frame} ${authorization()}` };
      }
      input = "complete";
    } catch (err) {
      input = (err as Error).name;
      throw err;
    } finally {
      fixtureState.connects.push(input);
      fixtureState.connectClosed = true;
    }
  }
}

const schema = (name: string, value: any) => {
  useApplication().getSchemas()[name] = value;
  try {
    registerSchema(name, value);
  } catch {
    // registered by a previous test
  }
};

/** Registers the fixture's schemas and operations (call once the app is up). */
export function registerGrpcFixture(): void {
  const note = {
    type: "object",
    properties: {
      title: { type: "string" },
      body: { type: "string", "x-webda-sanitize": "html" },
      source: { type: "string", "x-webda-sanitize": "markdown" },
      raw: { type: "string", "x-webda-sanitize": "none" },
      tags: { type: "array", items: { type: "string" } }
    },
    required: ["title", "body", "source", "raw", "tags"],
    additionalProperties: false
  };
  schema("Fixture.Save.input", { type: "object", properties: { note }, required: ["note"] });
  schema("Fixture.Note", { ...note, "x-webda-stream": true });
  schema("Fixture.Saved", { type: "object", properties: { total: { type: "number" } }, "x-webda-stream": true });
  const envelope = { type: "object", properties: { frame: { type: "string" } }, required: ["frame"] };
  schema("Fixture.Echo.input", { type: "object", properties: { text: { type: "string" } }, required: ["text"] });
  schema("Fixture.Echo.output", {
    type: "object",
    properties: { text: { type: "string" }, authorization: { type: "string" } }
  });
  schema("Fixture.Touch.input", { type: "object", properties: { text: { type: "string" } } });
  schema("Fixture.Ticks.input", { type: "object", properties: { n: { type: "number" } }, required: ["n"] });
  schema("Fixture.Tick", { type: "object", properties: { index: { type: "number" } }, "x-webda-stream": true });
  schema("Fixture.Value", {
    type: "object",
    properties: { value: { type: "number" } },
    required: ["value"],
    "x-webda-stream": true
  });
  schema("Fixture.Total", { type: "object", properties: { total: { type: "number" } } });
  schema("Fixture.Frame", { ...envelope, "x-webda-stream": true });
  schema("Fixture.FrameOut", { ...envelope, "x-webda-stream": true });
  const op = (id: string, method: string, extra: any) =>
    registerOperation(id, { service: "Fixture", method, ...extra });
  op("Fixture.Echo", "echo", { input: "Fixture.Echo.input", output: "Fixture.Echo.output" });
  op("Fixture.Touch", "touch", { input: "Fixture.Touch.input", output: "Fixture.Echo.output" });
  op("Fixture.Leak", "leak", { input: "Fixture.Echo.input", output: "Fixture.Echo.output" });
  op("Fixture.Flood", "flood", { input: "Fixture.Frame", output: "Fixture.FrameOut" });
  op("Fixture.Abort", "abort", { input: "Fixture.Echo.input", output: "Fixture.Echo.output" });
  op("Fixture.Ticks", "ticks", { input: "Fixture.Ticks.input", output: "Fixture.Tick" });
  op("Fixture.Sum", "sum", { input: "Fixture.Value", output: "Fixture.Total" });
  op("Fixture.Save", "save", { input: "Fixture.Save.input", output: "Fixture.Total" });
  op("Fixture.SaveAll", "saveAll", { input: "Fixture.Note", output: "Fixture.Total" });
  op("Fixture.SaveEach", "saveEach", { input: "Fixture.Note", output: "Fixture.Saved" });
  op("Fixture.Connect", "connect", { input: "Fixture.Frame", output: "Fixture.FrameOut" });
  // Gated by a feature flag nobody enables: in the proto, NOT_FOUND on call
  op("Fixture.Hidden", "echo", {
    input: "Fixture.Echo.input",
    output: "Fixture.Echo.output",
    featureFlag: "grpc-hidden"
  });
}

export const GRPC_FIXTURE_SERVICES = { Fixture: { type: "Webda/GrpcFixtureService" } };

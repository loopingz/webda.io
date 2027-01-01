import { randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Session } from "node:inspector/promises";
import { join } from "node:path";
import { useCoreEvents } from "../events/events.js";
import type { IWebContext } from "../contexts/icontext.js";
import { Service } from "./service.js";
import { ServiceParameters } from "./serviceparameters.js";

/**
 * Parameters of the {@link RequestProfiler}
 */
export class RequestProfilerParameters extends ServiceParameters {
  /**
   * The request header that asks for a profile
   * @default "x-webda-profile"
   */
  header?: string;

  /**
   * What the header must hold for the request to be profiled. Without it nothing is profiled: a profile slows the
   * process down and shows what every request runs
   */
  token?: string;

  /**
   * The folder the profiles are written to, one `<id>.cpuprofile` per profiled request
   * @default "./profiles"
   */
  folder?: string;

  /**
   * How long a profile lasts at most, in milliseconds: a request that does not end before (a stream) is profiled
   * until then
   * @default 30000
   */
  maxDuration?: number;
}

/**
 * What the profiler uses of an inspector session
 */
export type ProfilerSession = Pick<Session, "connect" | "disconnect"> & {
  /** Send a command of the `Profiler` domain */
  post(method: "Profiler.enable" | "Profiler.start"): Promise<unknown>;
  post(method: "Profiler.stop"): Promise<{ profile: object }>;
};

/**
 * A profile that is running
 */
type RunningProfile = {
  /** Identifier of the profile, the name of its file */
  id: string;
  /** The request it was asked for */
  context: IWebContext;
  /** The inspector session that records it */
  session: ProfilerSession;
  /** Stops it when the request lasts too long */
  timer: NodeJS.Timeout;
  /** Settled once the recording started: a profile is not stopped before */
  started: Promise<unknown>;
};

/**
 * Record a CPU profile of the requests that ask for one
 *
 * A request that carries the configured token in the `x-webda-profile` header is profiled from its start to its
 * result. The answer has an `x-webda-profile-id` header, and the profile is written as `<id>.cpuprofile` in the
 * configured folder: open it in the Performance panel of Chrome DevTools or in VS Code.
 *
 * The profiler of V8 records the whole process: the profile also holds what the other requests ran meanwhile, and one
 * request is profiled at a time. A request that asks while another one is profiled is answered `x-webda-profile: busy`.
 * @WebdaModda
 */
export class RequestProfiler extends Service<RequestProfilerParameters> {
  /** The profile that is running, if any */
  protected running?: RunningProfile;
  /** The profiles being written */
  protected writing = new Set<Promise<void>>();
  /** Unsubscribe functions of the core event listeners */
  protected unsubscribers: (() => void)[] = [];

  /**
   * Listen to the requests
   * @returns this for chaining
   */
  resolve(): this {
    super.resolve();
    this.unsubscribers.splice(0).forEach(off => off());
    this.unsubscribers.push(
      useCoreEvents("Webda.Request", ({ context }) => this.start(context)),
      useCoreEvents("Webda.Result", ({ context }) => this.end(context))
    );
    return this;
  }

  /**
   * Stop listening, and save the profile that is running
   */
  async stop(): Promise<void> {
    this.unsubscribers.splice(0).forEach(off => off());
    this.save();
    await this.flush();
    await super.stop();
  }

  /**
   * Wait for the profiles that are being written
   */
  async flush(): Promise<void> {
    await Promise.all(this.writing);
  }

  /**
   * Open the inspector session of a profile
   * @returns a session of the inspector of this process
   */
  protected newSession(): ProfilerSession {
    return new Session() as ProfilerSession;
  }

  /**
   * Whether a request asks for a profile with the right token
   * @param context - the request
   * @returns true when it does
   */
  protected isAsked(context: IWebContext): boolean {
    const { token, header } = this.parameters;
    const given = context.getHttpContext().getUniqueHeader(header!, "");
    if (!token || !given) return false;
    const [a, b] = [Buffer.from(given), Buffer.from(token)];
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /**
   * Start a profile for a request that asks for one
   * @param context - the request
   */
  protected start(context: IWebContext): void {
    if (!this.isAsked(context)) return;
    if (this.running) {
      context.setHeader(this.parameters.header!, "busy");
      return;
    }
    const id = randomUUID();
    const session = this.newSession();
    session.connect();
    this.running = {
      id,
      context,
      session,
      timer: setTimeout(() => this.save(), this.parameters.maxDuration),
      started: session.post("Profiler.enable").then(() => session.post("Profiler.start"))
    };
    this.running.timer.unref();
    context.setHeader(`${this.parameters.header}-id`, id);
  }

  /**
   * Save the profile of a request that ends
   * @param context - the request
   */
  protected end(context: IWebContext): void {
    if (this.running?.context === context) this.save();
  }

  /**
   * Stop the running profile and write it
   */
  protected save(): void {
    const running = this.running;
    if (!running) return;
    this.running = undefined;
    clearTimeout(running.timer);
    const folder = this.parameters.folder!;
    const file = join(folder, `${running.id}.cpuprofile`);
    const http = running.context.getHttpContext();
    const written = (async () => {
      await running.started;
      const { profile } = await running.session.post("Profiler.stop");
      running.session.disconnect();
      await mkdir(folder, { recursive: true });
      await writeFile(file, JSON.stringify(profile));
      this.log("INFO", `Profile of ${http.getMethod()} ${http.getRelativeUri()} written to ${file}`);
    })()
      .catch(err => this.log("ERROR", `Cannot write the profile ${file}`, err))
      .finally(() => this.writing.delete(written));
    this.writing.add(written);
  }
}

import { suite, test } from "@webda/test";
import { CancelablePromise } from "@webda/utils";
import * as assert from "node:assert";
import { vi } from "vitest";
import { Core } from "../core/core.js";
import { runApplication } from "./runner.js";
import { UnpackedApplication } from "./unpackedapplication.js";

@suite
class RunnerTest {
  @test
  async aSignalStopsTheCoreWhateverTheCancelsDo() {
    const handlers: Record<string, () => void> = {};
    const on = vi.spyOn(process, "on").mockImplementation(((event: string, handler: () => void) => {
      handlers[event] = handler;
      return process;
    }) as any);
    const codes: number[] = [];
    let exited: () => void = () => {};
    const exit = vi.spyOn(process, "exit").mockImplementation(((code: number) => {
      codes.push(code);
      exited();
    }) as any);
    const print = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const init = vi.spyOn(Core.prototype, "init").mockResolvedValue(undefined as any);
    const stop = vi.spyOn(Core.prototype, "stop").mockResolvedValue(undefined);
    // A consumer whose cancel never ends: the Core gives up on it, the runner does not wait for it first
    const hanging = new CancelablePromise(
      () => {},
      () => new Promise<void>(() => {})
    );
    hanging.catch(() => {});
    /**
     * Send a signal and wait for the exit
     * @param signal - the signal
     */
    const send = async (signal: string) => {
      const done = new Promise<boolean>(resolve => (exited = () => resolve(true)));
      handlers[signal]();
      // Ignored while shutting down
      handlers[signal]();
      const late = new Promise<boolean>(resolve => setTimeout(() => resolve(false), 1000));
      assert.strictEqual(await Promise.race([done, late]), true, "the application did not stop");
    };
    try {
      await runApplication(new UnpackedApplication({ parameters: {}, services: {} }));
      assert.strictEqual(init.mock.calls.length, 1);
      await send("SIGTERM");
      assert.strictEqual(stop.mock.calls.length, 1);
      assert.deepStrictEqual(codes, [0]);

      // A stop that fails is reported by the exit code
      stop.mockRejectedValue(new Error("store down"));
      await runApplication(new UnpackedApplication({ parameters: {}, services: {} }));
      await send("SIGINT");
      assert.strictEqual(stop.mock.calls.length, 2);
      assert.deepStrictEqual(codes, [0, 1]);
    } finally {
      CancelablePromise.unregisterInteruptableProcess(hanging);
      for (const mock of [on, exit, print, error, init, stop]) mock.mockRestore();
    }
  }
}

import { ChildProcess, fork } from "node:child_process";
import { useLog, useWorkerOutput, WorkerMessage, WorkerOutput } from "./core.js";
import { WorkerLogger } from "./loggers/index.js";

const PREFIX = "ForkParentLogger:";

/**
 * Logger that forwards all messages to the parent process via IPC
 * Used internally by Fork() to enable logging from forked child processes
 */
export class ForkParentLogger extends WorkerLogger {
  /** Number of pending messages being sent to parent process */
  pending: number = 0;

  /**
   * Send a log message to the parent process via process.send()
   * @param msg - The message to forward to the parent process
   */
  onMessage(msg: WorkerMessage): void {
    if (!process.send) {
      // Not running in a forked process: there is no parent to forward to
      return;
    }
    try {
      process.send("ForkParentLogger: " + WorkerMessage.stringify(msg), () => {
        this.pending--;
      });
      this.pending++;
    } catch (err) {
      console.error("Failed to send message to parent process", err);
    }
  }

  /**
   * Wait for all pending messages to be sent to the parent process
   * @param timeout - Maximum time to wait without any message being sent, in milliseconds (default: 30000)
   * @returns Promise that resolves when all messages are sent, or rejects with the number of messages left
   */
  flush(timeout: number = 30000): Promise<void> {
    let start = Date.now();
    let pending = this.pending;
    return new Promise((resolve, reject) => {
      const checkPending = () => {
        if (this.pending < pending) {
          // The parent is slow, not stuck
          pending = this.pending;
          start = Date.now();
        }
        if (this.pending === 0) {
          resolve();
        } else if (Date.now() - start > timeout) {
          reject(new Error(`Timeout waiting for pending messages to flush: ${this.pending} messages not sent`));
        } else {
          setImmediate(checkPending);
        }
      };
      checkPending();
    });
  }
}

/**
 * Launch a forked process to run the callback
 * Automatically forwards all logging and progress events between parent and child processes
 *
 * The callback fails the process by throwing, or by setting `process.exitCode` when it has already reported why. It must
 * not call `process.exit()`: the messages not sent yet to the parent would be lost.
 *
 * @param callback - Function to run in the forked child process
 * @param parentCallback - Optional function to run in the parent process while child executes
 * @param output - Optional WorkerOutput instance for logging (defaults to global instance)
 * @returns Promise that resolves when the child process exits with code 0, rejects otherwise
 *
 * @example
 * ```ts
 * import { Fork } from "@webda/workout";
 *
 * await Fork(async () => {
 *   // This code runs in the forked process
 *   useLog("Hello from the forked process");
 *   useWorkerOutput().startActivity("Test");
 *   await new Promise(resolve => setTimeout(resolve, 2000));
 *   useWorkerOutput().stopActivity("Test");
 * }, () => {
 *   // This code runs in the parent process
 *   useLog("Hello from the parent process");
 * });
 * ```
 */
export async function Fork(
  callback: () => void | Promise<void>,
  parentCallback?: () => void | Promise<void>,
  output?: WorkerOutput
) {
  if (process.send !== undefined) {
    const currentOutput = useWorkerOutput();
    // We are in a forked process so create a new WorkerOutput and
    // forward all to the parent process
    const output = useWorkerOutput(new WorkerOutput());
    output.setInteractive(currentOutput.interactive);
    process.on("message", msg => {
      if (typeof msg === "string" && msg.startsWith(PREFIX)) {
        const workerMessage = WorkerMessage.fromJSON(msg.substring(PREFIX.length));
        if (workerMessage.pid === process.pid) {
          return;
        }
        if (workerMessage.type === "input.received" && workerMessage.input?.value !== undefined) {
          output.returnInput(workerMessage.input.uuid, workerMessage.input.value);
        }
      }
    });
    const logger = new ForkParentLogger(output);
    let failed = false;
    try {
      await callback();
    } catch (err) {
      useLog("ERROR", "Fork catch", err, err instanceof Error ? err.message : String(err));
      failed = true;
    }
    try {
      await logger.flush();
    } catch (err) {
      // The parent does not read the logs anymore: stderr is what is left to say it
      process.stderr.write(`${(err as Error).message}\n`);
      failed = true;
    }
    process.exit(failed ? 1 : (process.exitCode ?? 0));
  } else {
    const child: ChildProcess = fork(process.argv[1], process.argv.slice(2));
    const parentOutput = output ?? useWorkerOutput();
    parentOutput.on("message", msg => {
      if (msg.type === "input.timeout" || msg.type === "input.received") {
        msg.pid ??= process.pid;
        try {
          child.send(PREFIX + JSON.stringify(msg));
        } catch (err) {
          parentOutput.log("ERROR", "Failed to send message to child process", err);
        }
      }
    });
    child.on("message", async msg => {
      if (typeof msg === "string" && msg.startsWith(PREFIX)) {
        parentOutput.forwardEvent(msg.substring(PREFIX.length));
      }
    });
    child.on("error", err => {
      parentOutput.log("ERROR", "Child process error", err);
    });
    // Not "exit": it can come before the last messages of the child
    child.on("close", code => {
      if (code !== 0) {
        parentOutput.log("ERROR", `Child process exited with code ${code}`);
      }
    });
    process.on("exit", () => {
      child.kill("SIGINT");
    });
    await new Promise<void>((resolve, reject) => {
      if (parentCallback) {
        parentCallback();
      }
      child.on("close", code => {
        if (code === 0) {
          resolve();
        } else {
          reject(`Child process exited with code ${code}`);
        }
      });
    });
  }
}

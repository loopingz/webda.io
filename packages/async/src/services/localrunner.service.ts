import { spawn, SpawnOptions, ChildProcess } from "node:child_process";
import type { AsyncAction } from "../asyncaction.model.js";
import type { JobInfo } from "./asyncjobservice.service.js";
import { AgentInfo, Runner, RunnerParameters } from "./runner.service.js";

/**
 * LocalRunner parameters
 */
export class LocalRunnerParameters extends RunnerParameters {
  /**
   * Command to launch
   */
  command!: string;
  /**
   * Args
   */
  args?: string[];
  /**
   * Options
   *
   * Based on https://nodejs.org/api/child_process.html#child_process_child_process_spawn_command_args_options
   */
  options?: SpawnOptions;
  /**
   * Use the observability of ChildProcess to update status accordingly
   */
  autoStatus?: boolean;

  /**
   * @override
   * @param params - the input parameters
   * @returns this
   */
  load(params: any = {}): this {
    super.load(params);
    this.options ??= {};
    this.options.env ??= {};
    return this;
  }
}

/**
 * Type of action returned by LocalRunner
 */
export interface ProcessAction {
  /**
   * Agent
   */
  agent: AgentInfo;
  /**
   * PID
   */
  pid: number;
}

/**
 * Run a Job locally on the server by spawning a child process
 *
 * @WebdaModda
 */
export default class LocalRunner<T extends LocalRunnerParameters = LocalRunnerParameters> extends Runner<T> {
  /**
   * Spawn the process
   * @param command - the command
   * @param args - the arguments
   * @param options - the spawn options
   * @returns the child process
   */
  spawn(command: string, args: string[], options?: SpawnOptions): ChildProcess {
    /* c8 ignore next 2 */
    return spawn(command, args, options ?? {}) as ChildProcess;
  }

  /**
   * @override
   */
  runsInWorker(): boolean {
    return false;
  }

  /**
   * Return the process information
   * @inheritdoc
   * @param action - the action to launch
   * @param info - the job information
   * @returns the process information
   */
  async launchAction(action: AsyncAction, info: JobInfo): Promise<ProcessAction> {
    const envs: { [key: string]: string } = {
      ...this.parameters.options?.env,
      ...info
    };
    const safeEnvKeys = new Set(["JOB_ID", "JOB_HOOK", "JOB_ORCHESTRATOR"]);
    this.log(
      "INFO",
      "Job",
      action.uuid,
      "started with",
      Object.keys(envs)
        .map(k => `${k}=${safeEnvKeys.has(k) ? envs[k] : "***"}`)
        .join(" "),
      this.parameters.command,
      this.parameters.args ? this.parameters.args.map(a => `'${a}'`).join(" ") : ""
    );
    const child = this.spawn(this.parameters.command, this.parameters.args || [], {
      ...this.parameters.options,
      env: envs,
      detached: true,
      shell: false
    });
    // Without a listener, the error of a command that does not exist stops the worker
    child.on("error", err => this.log("ERROR", "Job", action.uuid, "cannot run", this.parameters.command, err));
    if (!child.pid) {
      throw new Error(`Cannot run ${this.parameters.command}`);
    }

    // AutoStatus based on process info
    if (this.parameters.autoStatus) {
      const repository = action.getRepository();
      // Chain the writes so concurrent output does not lose lines; swallow per-chunk errors so later logs still persist
      let logs: Promise<void> = Promise.resolve();
      const addLog = (data: Buffer) => {
        logs = logs
          .then(() => repository.upsertItemToCollection(action.uuid, "logs", data.toString()))
          .catch(err => this.log("WARN", "Job", action.uuid, "failed to persist log chunk", err));
        return logs;
      };
      child.stdout?.on("data", addLog);
      child.stderr?.on("data", addLog);
      // The process is started: throwing would launch a second one
      const saveStatus = async (status: "RUNNING" | "SUCCESS" | "ERROR") => {
        try {
          await repository.patch(action.uuid, { status });
        } catch (err) {
          this.log("ERROR", "Job", action.uuid, `cannot save the status ${status}`, err);
        }
      };
      const running = saveStatus("RUNNING");
      child.on("exit", async (code: number | null) => {
        // A short process can end before
        await running;
        if (code !== 0) {
          this.log("INFO", "Job", action.uuid, "errored with", code);
          await saveStatus("ERROR");
        } else {
          this.log("INFO", "Job", action.uuid, "successful");
          await saveStatus("SUCCESS");
        }
      });
      await running;
    }

    return {
      agent: Runner.getAgentInfo(),
      pid: child.pid
    };
  }
}

export { LocalRunner };

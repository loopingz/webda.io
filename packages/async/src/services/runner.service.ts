import { Service, ServiceParameters } from "@webda/core";
import * as os from "node:os";
import type { AsyncAction } from "../asyncaction.model.js";
import type { JobInfo } from "./asyncjobservice.service.js";

/**
 * Runner parameters
 */
export class RunnerParameters extends ServiceParameters {
  /**
   * Actions managed by the runner
   * @default []
   */
  actions?: string[];

  /**
   * @override
   * @param params - the input parameters
   * @returns this
   */
  load(params: any = {}): this {
    super.load(params);
    this.actions ??= [];
    return this;
  }
}

/**
 * Agent Information
 */
export interface AgentInfo {
  /**
   * Hostname
   */
  hostname: string;
  /**
   * Platform
   */
  platform: string;
  /**
   * Release
   */
  release: string;
  /**
   * Memory
   */
  memory: number;
  /**
   * Type
   */
  type: string;
}

/**
 * Node Agent information
 */
export interface NodeAgentInfo extends AgentInfo {
  /**
   * Node version
   */
  nodeVersion: string;
}

/**
 * Runner take and launch an action
 */
export abstract class Runner<T extends RunnerParameters = RunnerParameters> extends Service<T> {
  /**
   * @override
   */
  getLiveParameters(): string[] {
    return [...super.getLiveParameters(), "actions"];
  }

  /**
   * Handle this type of action
   * @param type - the action type
   * @returns true if the runner handles it
   */
  handleType(type: string): boolean {
    return this.parameters.actions?.includes(type) ?? false;
  }

  /**
   * Tells whether the jobs run in the worker itself: they stop with it
   *
   * `launchAction` then answers with the `promise` of the end of the job.
   * @returns false by default, the job outlives the worker
   */
  runsInWorker(): boolean {
    return false;
  }

  /**
   * Return agent information
   * @returns the agent information
   */
  static getAgentInfo(): AgentInfo {
    return {
      hostname: os.hostname(),
      platform: os.platform(),
      release: os.release(),
      memory: os.totalmem(),
      type: os.type()
    };
  }
  /**
   * Launch the action
   * @param action - the action to launch
   * @param info - the job information
   */
  abstract launchAction(action: AsyncAction, info: JobInfo): Promise<any>;
}

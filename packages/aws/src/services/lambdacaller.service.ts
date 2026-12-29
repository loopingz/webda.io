import { Lambda } from "@aws-sdk/client-lambda";
import { AsyncAction, JobInfo, Runner, RunnerParameters } from "@webda/async";
import type { SecretString } from "@webda/core";
import { AWSServiceParameters, getAWSClientConfig, loadAWSParameters } from "./aws-parameters.js";

/**
 * Lambda async job event interface
 */
export interface LambdaAsyncJobEvent {
  /**
   * Event source
   */
  eventSource: string;
  /**
   * Job info
   */
  jobInfo: JobInfo;
}

/**
 * LambdaCaller parameters
 */
export class LambdaCallerParameters extends RunnerParameters implements AWSServiceParameters {
  /**
   * Custom endpoint (localstack, minio, ...)
   */
  endpoint?: string;
  /**
   * Static credentials, default to the AWS environment variables
   *
   * Can be encrypted with `webda config encrypt`
   */
  credentials?: {
    accessKeyId: string | SecretString;
    secretAccessKey: string | SecretString;
    sessionToken?: string | SecretString;
  };
  /**
   * AWS region
   * @default "us-east-1"
   */
  region?: string;

  /**
   * @override
   * @param params - raw parameters
   * @returns this
   */
  load(params: any = {}): this {
    super.load(params);
    loadAWSParameters(this);
    return this;
  }

  /**
   * Default ARN to use
   */
  arn: string;
}

/**
 * Lambda command event interface
 */
export interface LambdaCommandEvent {
  /**
   * Command
   */
  command: "launch";
  /**
   * Service
   */
  service: string;
  /**
   * Method
   */
  method: string;
  /**
   * Args
   */
  args?: any[];
}

/**
 * Method of an `AsyncJobService` a {@link LambdaCaller} launches to run a job
 */
export const LAMBDA_JOB_METHOD = "runAsyncOperationAction";

/**
 * A service that calls a Lambda function and retrieve its result
 *
 * @WebdaModda
 */
export class LambdaCaller<T extends LambdaCallerParameters = LambdaCallerParameters> extends Runner<T> {
  /**
   * @override
   */
  runsInWorker(): boolean {
    return false;
  }

  /**
   * Launch the async action within the Lambda
   *
   * The Lambda receives a `launch` command calling the orchestrator
   * `runAsyncOperationAction` method with the job information
   * @param action - the action to launch
   * @param info - the job information
   * @returns the Lambda invocation result
   */
  launchAction(action: AsyncAction, info: JobInfo): Promise<any> {
    return this.execute(
      {
        command: "launch",
        service: info.JOB_ORCHESTRATOR,
        method: LAMBDA_JOB_METHOD,
        action,
        args: [info],
        // We also put the value in JOB_INFO for other type of runner
        JOB_INFO: info
      },
      true
    );
  }

  /**
   * Lambda client
   */
  protected client: Lambda;

  /**
   * Create the Lambda client
   * @override
   */
  resolve(): this {
    super.resolve();
    this.parameters.with(params => {
      const client = new Lambda(getAWSClientConfig(params));
      this.client = client;
      return () => client.destroy();
    });
    return this;
  }

  /**
   * @override
   */
  async stop(): Promise<void> {
    this.client?.destroy();
    await super.stop();
  }

  /**
   * Execute the Lambda function
   * @param params for the call
   * @param async wait for Lambda result
   * @param arn function to call default to the one from configuration
   * @returns the parsed Lambda payload
   */
  async execute(params: any = {}, async: boolean = false, arn = this.parameters.arn): Promise<any> {
    const res = await this.client.invoke({
      FunctionName: arn,
      ClientContext: undefined,
      InvocationType: async ? "Event" : "RequestResponse",
      LogType: "None",
      Payload: Buffer.from(JSON.stringify(params))
    });
    // An asynchronous invocation does not return any payload
    const payload = res.Payload ? Buffer.from(res.Payload).toString() : "";
    return payload ? JSON.parse(payload) : undefined;
  }
}

export default LambdaCaller;

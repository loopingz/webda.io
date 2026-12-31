import { AbstractMailer, type MailerSendOptions } from "./abstractmailer.js";
import { checkDebugSender, DebugSenderParameters, keepDebugMessage } from "./debugsender.js";

/**
 * Fake Service to help debug mail expedition: for tests and local development, it refuses to start in production
 * @WebdaModda
 */
export class DebugMailer extends AbstractMailer<DebugSenderParameters> {
  /**
   * The last messages sent
   */
  sent: any[] = [];

  /**
   * @override
   */
  async init(): Promise<this> {
    checkDebugSender(this.getName(), this.parameters);
    return super.init();
  }

  /**
   * Create the default configuration
   * @param params - the service parameters
   * @returns the result
   */
  static createConfiguration(params: any): any {
    return new DebugSenderParameters().load(params);
  }
  /**
   * Return parameters unchanged
   * @param params - the service parameters
   * @returns the result
   */
  static filterParameters(params: any): any {
    return params;
  }
  /**
   * Fakely send a message saving it to memory to test later on
   *
   * @param options - the options
   * @param callback - the callback function
   * @param _callback - the callback function
   */
  async send(options: MailerSendOptions, _callback = undefined): Promise<void> {
    this.log("DEBUG", "Send a fake email", options);
    keepDebugMessage(this.sent, options);
  }

  /**
   * Just send a new Error exception
   */
  error() {
    throw new Error("FakeError");
  }

  /**
   * Check if the email template exists
   *
   * @param name - the name to use
   * @param _name - the name to use
   * @returns true if the condition is met
   */
  async hasNotification(_name: string): Promise<boolean> {
    // Load template
    return true;
  }

  /**
   * Just send a new Error exception as async
   */
  async errorAsync() {
    throw new Error("FakeError");
  }

  /**
   * Empty async method
   */
  async async(): Promise<void> {
    // Empty on purpose
  }
}

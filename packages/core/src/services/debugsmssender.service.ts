import { Service } from "./service.js";
import type { SmsSender } from "./ismssender.js";
import { checkDebugSender, DebugSenderParameters, keepDebugMessage } from "./debugsender.js";

/**
 * Fake SMS sender for tests and local development: messages are kept in memory and logged, nothing is sent. It
 * refuses to start in production
 * @WebdaModda
 */
export class DebugSmsSender extends Service<DebugSenderParameters> implements SmsSender {
  /** The last messages sent */
  sent: { to: string; message: string }[] = [];

  /**
   * @override
   */
  async init(): Promise<this> {
    checkDebugSender(this.getName(), this.parameters);
    return super.init();
  }

  /**
   * Keep the message in memory and log it
   * @param to - recipient phone number
   * @param message - message body
   */
  async send(to: string, message: string): Promise<void> {
    this.log("INFO", `SMS to ${to}: ${message}`);
    keepDebugMessage(this.sent, { to, message });
  }
}

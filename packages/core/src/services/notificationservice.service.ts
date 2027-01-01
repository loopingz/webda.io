import { useDynamicService } from "../core/hooks.js";
import { AbstractService } from "../core/icore.js";
import type { Ident } from "../models/ident.model.js";
import type { User } from "../models/user.model.js";
import { ServiceParameters } from "../services/serviceparameters.js";
import { Service } from "./service.js";

/**
 * Define a service that can notify a user based on his info
 * It can use email or SMS or any other media
 */
export interface NotificationService extends AbstractService {
  /**
   * Check if this type of notification is available
   */
  hasNotification(notification: string): Promise<boolean>;
  /**
   * Check if the service can deliver notification to this user
   * @param user
   */
  handleNotificationFor(userOrIdent: User | Ident): Promise<boolean>;
  /**
   * Send the notification to the user
   * @param user
   * @param notification
   * @param replacements
   */
  sendNotification(user: User | Ident, notification: string, replacements: any): Promise<void>;
}

/**
 * Parameters for multi notification service
 */
export class MultiNotificationParameters extends ServiceParameters {
  /**
   * Names of the notification services of the application that will send
   * The order of the array is important if multiple is false
   * When multiple is `false` the first available NotificationService will
   * be used, otherwise every available NotificationService will be used
   *
   * Any service name is accepted here: a name that is not a service of the application is refused when the
   * service resolves
   * @default []
   */
  senders: string[];
  /**
   * Define if it sends one or several notification per user
   * @default false
   */
  multiple?: boolean;
}

/**
 * Allow an aggregation of Notification to send via multiple media
 * like SMS and Email
 *
 * @WebdaModda
 */
export default class MultiNotificationService<T extends MultiNotificationParameters = MultiNotificationParameters>
  extends Service<T>
  implements NotificationService
{
  /**
   * Senders
   */
  senders: NotificationService[];

  /**
   * Find the senders, again when they change: a change that names an unknown service is refused
   * @override
   */
  resolve(): this {
    super.resolve();
    this.parameters.with(({ senders }) => {
      this.senders = senders.map(s => {
        const service = useDynamicService<NotificationService>(s);
        if (!service) {
          throw new Error(`Unknown service '${s}'`);
        }
        return service;
      });
    });
    return this;
  }

  /**
   * @override
   */
  async sendNotification(user: User | Ident, notification: string, replacements: any): Promise<void> {
    const selectedSenders = (
      await Promise.all(
        this.senders.map(async s => {
          if ((await s.hasNotification(notification)) && (await s.handleNotificationFor(user))) {
            return s;
          }
        })
      )
    ).filter(s => s !== undefined);
    if (!selectedSenders.length) {
      return;
    }
    if (!this.parameters.multiple) {
      return selectedSenders.shift()!.sendNotification(user, notification, replacements);
    }
    await Promise.all(selectedSenders.map(s => s.sendNotification(user, notification, replacements)));
  }

  /**
   * @override
   */
  async handleNotificationFor(user: User | Ident): Promise<boolean> {
    return (await Promise.all(this.senders.map(s => s.handleNotificationFor(user)))).some(s => s);
  }

  /**
   * @override
   */
  async hasNotification(notification: string): Promise<boolean> {
    return (await Promise.all(this.senders.map(s => s.hasNotification(notification)))).some(s => s);
  }
}

export { MultiNotificationService };

# Mailer

`@webda/core` only keeps the mailer contracts: `AbstractMailer`, `MailerSendOptions` and the `DebugMailer` used by tests.

`DebugMailer` sends nothing: it logs each message at DEBUG level and keeps the last 100 in memory (`sent`). The links
and codes of the messages would then reach nobody, so it refuses to start with `NODE_ENV=production`, unless its
parameter `allowProduction` is `true`.

The nodemailer based `Mailer` (`Webda/Mailer`, `SES` and `smtp` transports) moved to its own module, see [`@webda/mailer`](../mailer/README.md).

## Migration

Install `@webda/mailer` in your application to keep using `Webda/Mailer`, the configuration does not change:

```bash
pnpm add @webda/mailer
```

Templates are now rendered with [`@webda/templates`](../templates/README.md) instead of `email-templates`.

## Addresses

Each entry of `from`, `sender`, `to`, `cc`, `bcc` and `replyTo` is exactly one mailbox: `bob@example.com`,
`Bob <bob@example.com>` or `{ name: "Bob", address: "bob@example.com" }`. Several recipients are an array:

```ts fragment
await mailer.send({ to: ["bob@example.com", { name: "Alice", address: "alice@example.com" }], template: "WELCOME" });
```

`Webda/Mailer` hands every mailbox to the transport as a structured `{ name, address }`, so a string is never read as a
list: `"bob@example.com, alice@example.com"` is refused with `INVALID_EMAIL`, as is a display name holding a control
character. Line breaks and control characters of the subject are replaced by a space. `sendNotification()` only mails a
user or an ident whose email is exactly one address. Your own `AbstractMailer` can apply the same rules with
`normalizeMailboxes()` and `sanitizeMailHeader()` of `@webda/core`.

## Notifications over several channels

A service that notifies a user, such as the [`InvitationService`](../runtime/InvitationService.md), calls a
`NotificationService`. A mailer is one. To notify by another channel, implement the interface:

```ts
import { type Ident, type NotificationService, Service, type User } from "@webda/core";

export class PushNotifier extends Service implements NotificationService {
  /** Templates this channel knows */
  async hasNotification(notification: string): Promise<boolean> {
    return ["COMPANY_INVITATION", "ORDER_SHIPPED"].includes(notification);
  }

  /** Whether this user can be reached by this channel */
  async handleNotificationFor(user: User | Ident): Promise<boolean> {
    return user.getEmail() !== undefined;
  }

  async sendNotification(user: User | Ident, notification: string, replacements: any): Promise<void> {
    this.log("INFO", "Push", notification, "to", user.getEmail(), replacements);
  }
}
```

`Webda/MultiNotificationService` is a `NotificationService` made of several: name it where a notification service is
expected (`notificationService` of the `InvitationService`).

```json title="webda.config.json"
{
  "services": {
    "Notifications": {
      "type": "Webda/MultiNotificationService",
      "senders": ["PushNotifier", "Mailer"],
      "multiple": false
    }
  }
}
```

| Parameter  | Type     | Default | Description                                                                                             |
| ---------- | -------- | ------- | ------------------------------------------------------------------------------------------------------- |
| `senders`  | string[] | `[]`    | Notification services, by order of preference. An unknown name refuses the start                        |
| `multiple` | boolean  | `false` | `false`: the first sender that has the notification and reaches the user sends it. `true`: all of them |

A notification that no sender has, or a user that none reaches, sends nothing and is not an error: check
`hasNotification()` and `handleNotificationFor()` first when it must be delivered.


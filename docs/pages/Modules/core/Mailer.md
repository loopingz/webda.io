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

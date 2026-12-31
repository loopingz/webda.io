---
sidebar_label: "@webda/mailer"
---
# mailer

<!-- webda-video:webda-mailer -->
[![Webda Mailer](https://i.ytimg.com/vi/W11fWrUxEBI/hqdefault.jpg)](https://www.youtube.com/watch?v=W11fWrUxEBI)
<!-- /webda-video -->

[![npm](https://img.shields.io/npm/v/@webda/mailer)](https://www.npmjs.com/package/@webda/mailer)

Nodemailer based `Mailer` service (`Webda/Mailer`) for Webda. Templates render through `@webda/templates`, the html
part has its CSS inlined with juice and a text part is generated from the html when missing.

A `<link rel="stylesheet">` of the rendered html is replaced by the content of the file it names only when that file
is a `.css` inside the templates folder (`emailTemplateOptions.juiceResources.webResources.relativeTo` names another
folder, `links: false` keeps every link). The mailer fetches nothing and reads no other file: a link to another address
stays a link in the mail, with a `WARN`. Write `{{value}}` for anything a user can set: `{{{value}}}` inserts it as
html.

## Install

```bash
pnpm add @webda/mailer
```

## Configuration

The parameters of the service are the options of nodemailer's
[`createTransport`](https://nodemailer.com/smtp/) (`host`, `port`, `secure`, `auth`, `pool`, `tls`, `url`...), with
the ones of the mailer:

```json
{
  "services": {
    "Mailer": {
      "type": "Webda/Mailer",
      "host": "smtp.example.com",
      "port": 587,
      "auth": { "user": "apikey", "pass": "encrypt:my-smtp-password" },
      "sender": "My App <no-reply@example.com>",
      "templates": "./templates"
    }
  }
}
```

| Parameter              | Default             | Description                                                                                                  |
| ---------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------ |
| `sender`               | —                   | `from` of a mail that sets none                                                                              |
| `templates`            | —                   | Folder of the templates. When set, the mailer renders them itself, even with a `TemplateService`             |
| `templatesEngine`      | `mustache`          | Engine of the mailer's own renderer. Setting it also makes the mailer render the templates itself            |
| `templateService`      | `"TemplateService"` | Service that renders the templates when neither `templates` nor `templatesEngine` is set                     |
| `emailTemplateOptions` | `{}`                | `juiceResources`: options of juice, and `webResources` (`relativeTo`, `links`) for the stylesheets to inline |

`auth.pass` can be encrypted with `webda config encrypt`. Without `templates`, `templatesEngine` and a
`TemplateService`, the templates are read from `./templates`.

## Templates

A template is a folder with one file per part, rendered by [`@webda/templates`](../templates/README.md):

```
templates/
  WELCOME/
    subject.mustache
    html.mustache
    text.mustache        # optional: generated from the html part when missing
    fr/
      subject.mustache   # used with locale "fr"
      html.mustache
```

The replacements of the mail, and `now` (the current date), are the variables of the template.

## Usage

```typescript
import { useDynamicService } from "@webda/core";
import type { Mailer } from "@webda/mailer";

const mailer = useDynamicService<Mailer>("Mailer");
await mailer.send({
  to: "Bob <bob@example.com>",
  template: "WELCOME",
  replacements: { name: "Bob" },
  locale: "fr"
});
```

- An unknown template is refused with `Unknown mail template`.
- Each address is exactly one mailbox, see [Addresses](../core/Mailer.md#addresses).
- The mailer is a `NotificationService`: `sendNotification(user, template, replacements)` mails a user or an ident,
  see [Notifications over several channels](../core/Mailer.md#notifications-over-several-channels).

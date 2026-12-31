# @webda/mailer module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/mailer)](https://www.npmjs.com/package/@webda/mailer)

[![Join the chat at https://gitter.im/loopingz/webda](https://badges.gitter.im/loopingz/webda.svg)](https://gitter.im/loopingz/webda?utm_source=badge&utm_medium=badge&utm_campaign=pr-badge&utm_content=badge)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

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

The other parameters choose the transport and are given to nodemailer as they are: its defaults apply to the ones that
are not set.

<!-- webda-parameters: mailer Webda/Mailer except=sender,templates,templatesEngine,templateService,emailTemplateOptions -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `args` | string[] | — | Extra arguments for the sendmail command |
| `auth` | any | — | Authentication data for the transport (`auth.pass` can be encrypted with `webda config encrypt`) |
| `authMethod` | string | — | Preferred authentication method |
| `buffer` | boolean | — | Return a Buffer instead of a stream for streamTransport |
| `connectionTimeout` | number | — | Milliseconds to wait for the connection to establish |
| `dkim` | any | — | DKIM configuration options |
| `dnsTimeout` | number | — | Milliseconds to wait for DNS resolution |
| `greetingTimeout` | number | — | Milliseconds to wait for the greeting after connection is established |
| `host` | string | — | SMTP server hostname or IP address |
| `ignoreTLS` | boolean | — | Turns off STARTTLS support if true |
| `jsonTransport` | boolean | — | Return a JSON string representation of the message |
| `localAddress` | string | — | Local interface to bind to for network connections |
| `maxConnections` | number | — | Count of maximum simultaneous connections to make against the SMTP server |
| `maxMessages` | number | — | Limits the message count to be sent using a single connection |
| `name` | string | — | Optional hostname of the client, used for identifying to the server |
| `newline` | string | — | Line ending style ("unix" or "windows") for sendmail or stream transport |
| `opportunisticTLS` | boolean | — | Attempts to upgrade the connection to TLS when advertised by the server |
| `path` | string | — | Path to the sendmail command |
| `pool` | boolean | — | Use pooled connections instead of creating a new connection for every email |
| `port` | number | — | SMTP port to connect to (defaults to 587 if secure is false or 465 if true) |
| `proxy` | string | — | Proxy URL for SMTP connections |
| `rateDelta` | number | — | Defines the time measuring period in milliseconds for rate limiting |
| `rateLimit` | number | — | Limits the message count to be sent in rateDelta time |
| `requireTLS` | boolean | — | Forces the client to use STARTTLS if true |
| `secure` | boolean | — | If true the connection uses TLS when connecting to server; if false then TLS is used if server supports the STARTTLS extension |
| `sendmail` | boolean | — | Use sendmail transport |
| `service` | string | — | Well-known service name for nodemailer |
| `SES` | any | — | SES AWS Bean if transport === "ses" |
| `skipEncoding` | boolean | — | Skip JSON encoding in jsonTransport |
| `socketTimeout` | number | — | Milliseconds of inactivity to allow before timing out the socket |
| `streamTransport` | boolean | — | Return a stream instead of sending the message |
| `tls` | any | — | Additional node.js TLSSocket options to be passed to the socket constructor |
| `transport` | string | — | Define the type of transport to use |
| `url` | string | — | Connection URL for SMTP configuration |

<!-- /webda-parameters -->

## Templates

A template is a folder with one file per part, rendered by [`@webda/templates`](../templates):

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
- Each address is exactly one mailbox, see [Addresses](../../docs/pages/Modules/core/Mailer.md#addresses).
- The mailer is a `NotificationService`: `sendNotification(user, template, replacements)` mails a user or an ident,
  see [Notifications over several channels](../../docs/pages/Modules/core/Mailer.md#notifications-over-several-channels).

<!-- README_FOOTER -->

## Sponsors

<!--
Support this project by becoming a sponsor. Your logo will show up here with a link to your website. [Become a sponsor](mailto:sponsor@webda.io)
-->

Arize AI is a machine learning observability and model monitoring platform. It helps you visualize, monitor, and explain your machine learning models. [Learn more](https://arize.com)

[<img src="https://webda.io/img/sponsors/arize.svg" width="200">](https://arize.com)

Loopingz is a software development company that provides consulting and development services. [Learn more](https://loopingz.com)

[<img src="https://webda.io/img/sponsors/loopingz.png" width="200">](https://loopingz.com)

Tellae is an innovative consulting firm specialized in cities transportation issues. We provide our clients, both public and private, with solutions to support your strategic and operational decisions. [Learn more](https://tellae.fr)

[<img src="https://webda.io/img/sponsors/tellae.svg" width="200">](https://tellae.fr)

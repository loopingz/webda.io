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

See the [documentation](https://docs.webda.io/pages/Modules/mailer/).

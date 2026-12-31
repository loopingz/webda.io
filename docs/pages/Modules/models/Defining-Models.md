---
sidebar_position: 2
sidebar_label: Defining Models
---

# Defining Models

A Webda model is a TypeScript class that extends `Model` or `UuidModel`. Models define your data schema, primary key, validation constraints via JSDoc, and the operations exposed by the REST and GraphQL APIs.

## Base classes

| Class       | Primary key                            | Use when                                     |
| ----------- | -------------------------------------- | -------------------------------------------- |
| `Model`     | User-defined via `[WEBDA_PRIMARY_KEY]` | You want a natural key (slug, composite key) |
| `UuidModel` | `uuid` (auto UUID v4)                  | Default for most user-created entities       |

## Minimal model

```typescript
import { UuidModel } from "@webda/models";

export class Tag extends UuidModel {
  name!: string;
}
```

This alone gives you:

- `PUT /tags` — query tags (WQL in the body; `GET /tags?q=` when the REST transport `queryMethod` is `GET`)
- `POST /tags` — create a tag
- `GET /tags/:uuid` — get one tag
- `PUT /tags/:uuid` — replace a tag
- `PATCH /tags/:uuid` — partial update
- `DELETE /tags/:uuid` — delete a tag

## Custom primary key

Use `[WEBDA_PRIMARY_KEY]` to declare a single or composite primary key. The type is inferred from the tuple literal:

```typescript
import { Model, WEBDA_PRIMARY_KEY } from "@webda/models";

// Single slug key — Post is identified by its slug
export class Post extends Model {
  [WEBDA_PRIMARY_KEY] = ["slug"] as const;

  slug!: string;
  title!: string;
}
```

REST URL becomes `/posts/:slug` instead of `/posts/:uuid`.

## Composite primary key

```typescript fragment
import { Model, WEBDA_PRIMARY_KEY } from "@webda/models";
import type { User } from "./User";
import { BelongTo } from "@webda/models";

// UserFollow join table — uniquely identified by (follower, following)
export class UserFollow extends Model {
  [WEBDA_PRIMARY_KEY] = ["follower", "following"] as const;

  follower!: BelongTo<User>;
  following!: BelongTo<User>;
  createdAt!: Date;
}
```

When `getPrimaryKey()` is called on a composite-key model, it returns an object `{ follower, following }`. Its `.toString()` joins the values with `_` (configurable via `[WEBDA_PRIMARY_KEY_SEPARATOR]`); a `_` or a `%` inside a value is written `%5F` or `%25`, so the string always gives back the same fields (`repository.parseUID()`), see [UID](../../Concepts/Models/Models.md#uid).

## Field validation via JSDoc

All standard `@webda/content-mapper` JSDoc tags are recognized and embedded in the JSON Schema, which the runtime validates against incoming payloads:

```typescript
import { UuidModel } from "@webda/models";

export class User extends UuidModel {
  /**
   * Unique username
   * @minLength 3
   * @maxLength 30
   * @pattern ^[a-zA-Z0-9_]+$
   */
  username!: string;

  /**
   * User's email address
   * @format email
   * @minLength 5
   * @maxLength 100
   */
  email!: string;

  /**
   * Account creation date — not writable via API
   * @readonly
   */
  createdAt!: Date;

  /**
   * Optional bio
   * @maxLength 500
   */
  bio?: string;

  /**
   * User website
   * @format uri
   */
  website?: string;
}
```

Supported JSDoc tags: `@minLength`, `@maxLength`, `@pattern`, `@format`, `@minimum`, `@maximum`, `@readonly`, `@enum`, `@default`. See [@webda/content-mapper Validation](../content-mapper/README.md).

A union of literals is already an enum in the schema: `status: "draft" | "published"` needs no tag. Keep `@enum` for an
attribute whose type is wider than the values it accepts, such as `/** @enum ["eu", "us"] */ region: string`. The tag
replaces the values of the type, so the two must not be written together.

### Text sanitization — `@sanitize`

Every string a client sends is HTML-sanitized before it reaches a model: tags are removed and `&`, `<`, `>` are escaped. That is the right default for anything a page may render as is, and the wrong one for other kinds of text: a name is stored as `R&amp;D` instead of `R&D`, `Tom <3 Jerry` as `Tom `, and a Markdown source loses its quotes and code samples.

Tag an attribute `@sanitize <mode>` to say what kind of text it holds:

| Mode | What is stored | Use it for |
| --- | --- | --- |
| `text` (default) | No tag at all, `&`, `<` and `>` escaped as entities | Anything rendered as is in a page |
| `none` | The text exactly as the client sent it | Plain text never rendered as HTML: names, titles, diagram sources. Escape it wherever it is rendered |
| `html` | The HTML, restricted to an allowlist of formatting tags (see below) | Rich text from a WYSIWYG editor |
| `markdown` | The Markdown source as written, without raw HTML nor unsafe link schemes (see below) | Markdown rendered by a CommonMark renderer. Needs two packages installed in the application (see below) |

```typescript
import { UuidModel } from "@webda/models";

export class Team extends UuidModel {
  /**
   * Shown as text, never as HTML
   * @sanitize none
   * @pattern ^[^\p{Cc}\p{Cf}]*$
   */
  displayName!: string;

  /**
   * Sanitized as text (no tag)
   */
  description?: string;

  /**
   * Markdown source
   * @sanitize markdown
   */
  notes?: string;

  /**
   * Rich text
   * @sanitize html
   */
  content?: string;

  /**
   * The mode applies to every label
   * @sanitize none
   */
  labels?: string[];
}
```

The compiler writes `"x-webda-sanitize": "<mode>"` on the property in the model schemas. Rules:

- a mode applies to a `string`, an array of strings or a record of strings (`Record<string, string>`);
- on a free-form value (`any`, `unknown`, `Record<string, unknown>`, an array of those), whose content no schema describes, the mode applies to every text of the value, at any depth (a JSON document from a third-party editor, a drawing scene). Use it only for data that is never rendered as HTML;
- on any other type the tag is ignored: an object with declared properties is tagged attribute by attribute (tag the attributes of a nested object or of the items of an array of objects), and in a union of a text and something else only the text takes the mode;
- the text is validated as it is stored: `@pattern`, `@maxLength`... see the sanitized text, which for `none` is what the client sent. A text kept as sent can hold `<script>`: escape it wherever it is rendered, and constrain it with `@pattern` when it must not hold control characters;
- `@serverOnly`, `@readOnly` and protected attributes are still removed from client input, tagged or not (see [Client input](./Permissions.md#client-input));
- a mode this version does not know is sanitized like `text`.

#### `html`

The text goes through [sanitize-html](https://github.com/apostrophecms/sanitize-html) with its default options. What is kept:

- tags: `address`, `article`, `aside`, `footer`, `header`, `h1` to `h6`, `hgroup`, `main`, `nav`, `section`, `blockquote`, `dd`, `div`, `dl`, `dt`, `figcaption`, `figure`, `hr`, `li`, `menu`, `ol`, `p`, `pre`, `ul`, `a`, `abbr`, `b`, `bdi`, `bdo`, `br`, `cite`, `code`, `data`, `dfn`, `em`, `i`, `kbd`, `mark`, `q`, `rb`, `rp`, `rt`, `rtc`, `ruby`, `s`, `samp`, `small`, `span`, `strong`, `sub`, `sup`, `time`, `u`, `var`, `wbr`, `caption`, `col`, `colgroup`, `table`, `tbody`, `td`, `tfoot`, `th`, `thead`, `tr`;
- attributes: `href`, `name` and `target` on `a`, nothing else (no `class`, `style`, `id` nor `on*` handler);
- URL schemes of `href`: `http`, `https`, `ftp`, `mailto`, `tel`, and relative or protocol-relative URLs. A link with another scheme (`javascript:`...) loses its `href`.

Every other tag is removed and its text kept, except `script`, `style`, `textarea` and `option`, removed with their content. There is no `img`. Text outside tags is entity-escaped (`R&D` is stored as `R&amp;D`), as HTML requires.

#### `markdown`

This mode needs two packages, optional peer dependencies of `@webda/core`, installed in the application:

```bash
pnpm add micromark micromark-util-decode-string
```

`webdac build` fails when an attribute, or an operation input, is tagged `@sanitize markdown` and one of them is not installed: the error names the packages and the tagged properties. At runtime they are only imported when a Markdown text is sanitized; if they are missing then, the request fails with a `501` and nothing is stored: the text is never kept unsanitized. The `text`, `none` and `html` modes need nothing more than `@webda/core`.

The source is parsed as [CommonMark](https://commonmark.org) by [micromark](https://github.com/micromark/micromark) and kept as written: `&`, `<` and `>` in the text, block quotes, code spans and code blocks are untouched. Only what a renderer would pass through as active content is changed:

| In the source | Stored | Why |
| --- | --- | --- |
| Raw HTML, block or inline: `<script>x</script>`, `<div>`, `<!-- -->` | Every `<` of it becomes `&lt;`: `&lt;script>x&lt;/script>` | A renderer shows it as text. It is escaped, not removed, so `Array<string>` written outside a code span stays readable |
| An autolink with an unsafe scheme: `<javascript:alert(1)>` | `&lt;javascript:alert(1)>` | Same |
| The destination of a link, an image or a reference definition with an unsafe scheme: `[x](javascript:alert(1))`, `![x](data:...)`, `[x]: vbscript:...` | The destination becomes `#`: `[x](#)` | The link stays, it goes nowhere |

A scheme is unsafe when it is not `http`, `https`, `mailto` or `tel`. Relative URLs and anchors (`/a?b=c:d`, `#top`) are kept. The scheme is read after resolving backslash escapes and character references, so `javascript&colon;` is caught. HTML inside a code span, a fenced or an indented code block is code: it is kept.

Sanitizing a text twice gives the same text, so a stored text can be sent back in an update. A text the parser still reports as unsafe after three passes is sanitized as `text`, and what is left of its links and reference definitions is escaped (`]\(`, `]\:`) so that none of them is a link anymore.

Limits to know:

- a text that would take too much to parse (deep nesting, thousands of delimiters in a paragraph) is a `400`: see [Input limits](../../Concepts/Operations.md#input-limits);
- it follows CommonMark as micromark parses it. A renderer with other rules (a different flavor, syntax extensions that give other constructs a meaning) can read the same source differently: with GitHub tables and bare URLs, some code spans end elsewhere, and the HTML in them is not code anymore;
- it is defense in depth: the renderer must still not enable raw HTML, or must sanitize its output;
- it is not for MDX, where the source is code.

#### Where the modes apply

The tag is honoured on every transport: by the model operations (create, update, patch) over REST, gRPC and MCP, by the GraphQL mutations, by the offline `Sync.Push`, and by any operation whose input schema carries the keyword (a service `@Operation` taking a typed object with tagged properties). An attribute stores the same value whichever transport wrote it.

Code that receives model data outside a model operation applies the same rules with `sanitizeModelText(Model, input)` (then `sanitizeModelInput` to drop the attributes a client cannot write). `sanitizeMarkdown(text)` sanitizes one Markdown source.

#### Queries

A WebdaQL query sent by a client is **not** HTML-sanitized, on any transport (REST `PUT` body or `GET` URL, gRPC, MCP, GraphQL `query` and `filter` arguments, offline sync scopes): it is parsed, never rendered, and escaping it would break `<` and `>`. A query that does not parse is a `400` with the message `Query syntax error` everywhere.

Its **string literals** are sanitized instead, each with the mode of the attribute it is compared with, by the functions that sanitize a written value. A client therefore finds a text with the value it sent, whatever the mode:

| Attribute | Client wrote | Stored | Found with |
| --- | --- | --- | --- |
| default (`text`) | `R&D` | `R&amp;D` | `description = 'R&D'` |
| `@sanitize none` | `R&D <team>` | `R&D <team>` | `displayName = 'R&D <team>'` |
| `@sanitize markdown` | `<b>x</b> & y` | `&lt;b>x&lt;/b> & y` | `notes = '<b>x</b> & y'` |
| `@sanitize html` | `<i>z</i><script>w</script>` | `<i>z</i>` | `content = '<i>z</i><script>w</script>'` |

- every operator taking a string is covered (`=`, `!=`, `<`, `<=`, `>`, `>=`, `LIKE`, `IN`, `CONTAINS`); numbers, booleans and `NOW()` are left alone;
- the attribute is resolved like on write: `profile.bio` has the mode of that nested property, `labels CONTAINS 'x'` the mode of the items of `labels`. An attribute the schema does not know, or that is not a text, gets the default;
- the mode is the one of the **queried model**: a subclass that tags the same attribute another way is not looked at, although its rows are returned by the query;
- `LIKE` patterns keep their `%`, `_` and `\%` / `\_`. A pattern is a fragment of a text, and a fragment holding `<` cannot always be sanitized like the whole text was (a tag cut in two, Markdown inside a code span): use `LIKE` on plain fragments;
- it only helps for texts a client wrote. A text the application stored itself was not sanitized: a client literal compared with it is still sanitized with the mode of the attribute;
- a `@sanitize markdown` attribute in a query needs `micromark` installed, as on write.

**Queries written by the application are not changed.** `Model.query()`, `Repository.query()` and a `getPermissionQuery()` compare with the stored values as they are: to match a default (`text`) attribute a client wrote, use its stored, escaped form (`description = 'R&amp;D'`), or sanitize the value with `sanitizeString(value)`. The audit log is recorded by the server: the literals of an `Audit.Query` are compared as written.

## Plural form

By default, the REST route collection is the plural of the class name (`Post` → `/posts`, `Tag` → `/tags`). Override with `[WEBDA_PLURAL]`:

```typescript
import { Model, WEBDA_PRIMARY_KEY, WEBDA_PLURAL } from "@webda/models";

export class Category extends Model {
  [WEBDA_PRIMARY_KEY] = ["slug"] as const;
  [WEBDA_PLURAL] = "categories" as const;

  slug!: string;
  name!: string;
}

// Routes become:
// PUT /categories (query)
// GET /categories/:slug
```

## Exposure — `@Restrict`

Every model is exposed on every transport by default. `@Restrict` keeps a model out, `@Restrict("create", "delete")` only the listed operations. See [Exposure](../../Concepts/Models/Models.md#exposure).

## Permission guard — `canAct`

**Models deny every request by default.** The framework asks the static `canAct(context, action, object?)` of the model class before running an operation a client sent; the base implementation forwards to an instance `canAct(context, action)` when the model defines one, and refuses otherwise. Every exposed model must define one of the two forms:

```typescript
import { UuidModel } from "@webda/models";
import type { IOperationContext } from "@webda/core";

export class Comment extends UuidModel {
  content!: string;
  authorId!: string;

  // Instance form: the decision depends on the object
  async canAct(context: IOperationContext, action: string): Promise<boolean | string> {
    if (action === "create") return context.getCurrentUserId() ? true : "Login required";
    if (action === "get") return true;
    return context.getCurrentUserId() === this.authorId ? true : "Author only";
  }
}

export class Tag extends UuidModel {
  name!: string;

  // Static form: the explicit opt-in for an open model (it also gates static actions)
  static canAct(): boolean {
    return true;
  }
}
```

Anything but `true` (`false`, a reason string, an error) is a refusal: HTTP 404, exactly like a missing object, when the caller may not read the object, HTTP 403 when it may read it but not perform the action (or for a create and a static action). Static (class-level) actions are asked without object, so an instance-only model refuses them until it overrides the static method. See [Permissions](./Permissions.md).

## Full example — Post model (blog-system)

```typescript fragment
// sample-apps/blog-system/src/models/Post.model.ts
import { BelongTo, Contains, ManyToMany, Model, WEBDA_PRIMARY_KEY, WEBDA_EVENTS, ModelEvents } from "@webda/models";
import { Action } from "@webda/core";
import type { User } from "./User";
import type { Comment } from "./Comment";
import type { Tag } from "./Tag";

export class PostEvents<T extends Post> {
  Publish: { post: T };
}

export class Post extends Model {
  [WEBDA_PRIMARY_KEY] = ["slug"] as const;
  [WEBDA_EVENTS]: ModelEvents<this> & PostEvents<this>;

  /** @minLength 5 @maxLength 200 */
  title!: string;

  /** @minLength 5 @maxLength 250 @pattern ^[a-z0-9-]+$ */
  slug!: string;

  /** @minLength 10 */
  content!: string;

  /** @maxLength 500 */
  excerpt?: string;

  // The union is the enum of the schema
  status!: "draft" | "published" | "archived";

  /** @minimum 0 */
  viewCount!: number;

  /** @readonly */
  createdAt!: Date;
  /** @readonly */
  updatedAt!: Date;

  author!: BelongTo<User>;
  comments!: Contains<Comment>;
  tags!: ManyToMany<Tag>;

  @Action()
  async publish(destination: "linkedin" | "twitter"): Promise<string> {
    return `${destination}_${this.slug}_${Date.now()}`;
  }

  async canAct(_context: any, _action: string): Promise<boolean> {
    return true; // permissive for sample — real apps should check context
  }
}
```

The blog-system `User` also overrides the static `canAct` so its static operations (`login`, `logout`) are reachable; see [Permissions](./Permissions.md#instance-and-static-together).

## Verify

```bash
# Run the model tests in @webda/models
cd packages/models
pnpm test
```

```
✓ packages/models/src/model.spec.ts — all tests pass
```

## See also

- [Relationships](./Relationships.md) — `BelongTo`, `Contains`, `OneToMany`, `ManyToMany`
- [Lifecycle](./Lifecycle.md) — save/update/delete hooks and events
- [Actions](./Actions.md) — `@Action` decorator
- [Permissions](./Permissions.md) — `canAct` and access control
- [@webda/content-mapper Validation](../content-mapper/README.md) — JSDoc constraint tags

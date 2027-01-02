import { WebdaError, useLog } from "@webda/core";
import { randomInt } from "crypto";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "fs";
import { dirname, join, relative, resolve } from "path";
import { importEmail } from "./loader.js";
import { renderEmail } from "./render.js";

/**
 * Options of {@link precompile}
 */
export interface PrecompileOptions {
  /**
   * Folder containing the emails
   * @default "./emails"
   */
  source?: string;
  /**
   * Folder where the mustache templates are written
   * @default "./templates"
   */
  output?: string;
  /**
   * Pretty print the html
   * @default true
   */
  pretty?: boolean;
  /**
   * Replace `&#x27;` by `'` in the html
   * @default true
   */
  fixApostrophes?: boolean;
  /**
   * Source to compiled prefix map, see `importEmail`
   */
  sourceMap?: Record<string, string>;
}

/**
 * Result of {@link precompile}, template paths are relative to the output folder
 */
export interface PrecompileResult {
  /**
   * Generated
   */
  generated: string[];
  /**
   * Skipped
   */
  skipped: string[];
  /**
   * Failed
   */
  failed: string[];
}

/**
 * Candidate interface
 */
interface Candidate {
  /**
   * File
   */
  file: string;
  /**
   * Template
   */
  template: string;
  /** Only a template if the default export has Subject or PreviewProps */
  needsProbe: boolean;
  /** Locale of a locale variant, passed to the component as the `locale` prop */
  locale?: string;
}

/**
 * Check a folder holds an `email.tsx` or `email.jsx` entry
 * @param dir - the folder
 * @returns true if it does
 */
function hasEmail(dir: string): boolean {
  return existsSync(join(dir, "email.tsx")) || existsSync(join(dir, "email.jsx"));
}

/**
 * Collect the candidate email files of a folder
 *
 * @param source - absolute source folder
 * @returns the candidates
 */
function collect(source: string): Candidate[] {
  const candidates: Candidate[] = [];
  /**
   * Perform walk
   * @param dir - the dir
   */
  const walk = function walk(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") {
          walk(file);
        }
      } else if (/^email\.[tj]sx$/.test(entry.name)) {
        const template = relative(source, dirname(file)).split("\\").join("/");
        // `<name>/<locale>/email.tsx`: a folder below another email folder is a locale variant
        const locale =
          dir !== source && hasEmail(dirname(dir)) ? template.substring(template.lastIndexOf("/") + 1) : undefined;
        candidates.push({ file, template, needsProbe: false, locale });
      } else if (dir === source) {
        const match = entry.name.match(/^([^.]+)(?:\.([^.]+))?\.[tj]sx$/);
        if (match) {
          candidates.push({
            file,
            template: match[2] ? `${match[1]}/${match[2]}` : match[1],
            needsProbe: true,
            locale: match[2]
          });
        }
      }
    }
  };
  walk(source);
  return candidates;
}

/** Number of digits of a token */
const TOKEN_DIGITS = 24;

/**
 * Part of a rendered email
 */
type EmailPart = "html" | "text" | "subject";

/**
 * Props of an email replaced by tokens while it renders, then by mustache tags
 *
 * A token is random, so no text of the template is taken for one, and the braces a template writes around a prop are
 * known to be text. It has no letter and no space: the text part of an email is upper cased in its headings, its spaces
 * are collapsed, and its lines can be wrapped. Its `|` is changed by the encoding of a URL, which is detected.
 */
class PropTokens {
  /** Prop of each token, without its `|` */
  protected readonly keys = new Map<string, string>();

  /**
   * Token of a prop
   * @param key - the prop name
   * @returns the value to render the email with
   * @throws Error when mustache would not read the name as the one of a variable
   */
  add(key: string): string {
    if (/^[\s#^/&=!>{]|[{}]|%\]|\s$/.test(key)) {
      throw new WebdaError.CodeError(
        "REACT_EMAIL_ERROR",
        `PreviewProps '${key}' cannot be the name of a mustache variable`
      );
    }
    const id = Array.from({ length: TOKEN_DIGITS }, () => randomInt(10)).join("");
    this.keys.set(id, key);
    return `|${id}|`;
  }

  /**
   * Replace the tokens by mustache tags
   *
   * Opening braces in front of a tag would be read as a part of it (`{` and `{{key}}` is the unescaped `{{{key}}}`):
   * other delimiters are used there.
   * @param content - the rendered content
   * @param part - the part it belongs to, for the error
   * @param isRaw - whether the value of a prop is inserted without html escaping
   * @returns the mustache template
   * @throws Error when the email transformed a prop: its value is only known when the mail is sent
   */
  toMustache(content: string, part: EmailPart, isRaw: (key: string) => boolean): string {
    let template = content;
    for (const [id, key] of this.keys) {
      template = template.replace(new RegExp(`(\\{[\\s{]*)?\\|${id}\\|`, "g"), (_token, braces?: string) => {
        if (braces) {
          return `{{=[% %]=}}${braces}[%${isRaw(key) ? "&" : ""} ${key} %][%={{ }}=%]`;
        }
        return isRaw(key) ? `{{{${key}}}}` : `{{${key}}}`;
      });
    }
    for (const [id, key] of this.keys) {
      if (this.hasPiece(template, id)) {
        throw new WebdaError.CodeError(
          "REACT_EMAIL_ERROR",
          `prop '${key}' is transformed by the component (encoded or cut) in the ${part} part: use the runtime engine`
        );
      }
    }
    return template;
  }

  /**
   * Whether a piece of a token is left, what an encoded or a cut one becomes
   * @param template - the content without its whole tokens
   * @param id - the digits of the token
   * @returns true when its start, or enough digits not to be a number of the template, are found
   */
  protected hasPiece(template: string, id: string): boolean {
    const size = 10;
    return (
      template.includes(`|${id.substring(0, 4)}`) ||
      Array.from({ length: TOKEN_DIGITS - size + 1 }, (_, i) => id.substring(i, i + size)).some(p =>
        template.includes(p)
      )
    );
  }
}

/**
 * Precompile react-email templates into mustache templates
 *
 * Each string or number `PreviewProps` key is replaced by a placeholder before rendering. In the html part it is
 * `{{key}}`, whose value is html-escaped when the template is rendered, unless the component names the key in
 * `UnescapedProps`: only such a key is written `{{{key}}}`, and its value must never come from a user. The text and
 * subject parts are not html: their placeholders are `{{{key}}}`. An email that encodes or cuts a prop fails.
 * Templates with other kinds of props are skipped: they need the runtime react-email engine.
 * A locale variant (`<name>/<locale>/email.tsx` or `<name>.<locale>.tsx`) also gets its `locale` prop, as at runtime.
 *
 * @param options - precompile options
 * @returns the generated, skipped and failed template paths
 */
export async function precompile(options: PrecompileOptions): Promise<PrecompileResult> {
  const source = resolve(options.source ?? "./emails");
  const output = resolve(options.output ?? "./templates");
  const result: PrecompileResult = { generated: [], skipped: [], failed: [] };
  for (const { file, template, needsProbe, locale } of collect(source)) {
    try {
      const component = await importEmail(file, options.sourceMap);
      if (needsProbe && component.Subject === undefined && component.PreviewProps === undefined) {
        continue;
      }
      const placeholders: Record<string, string> = {};
      const tokens = new PropTokens();
      let unsupported: string | undefined;
      for (const [key, value] of Object.entries(component.PreviewProps ?? {})) {
        if (typeof value === "string" || typeof value === "number") {
          placeholders[key] = tokens.add(key);
        } else {
          unsupported = key;
          break;
        }
      }
      if (unsupported !== undefined) {
        useLog(
          "WARN",
          `react-email template '${template}': PreviewProps.${unsupported} is not a string, use the runtime react-email engine`
        );
        result.skipped.push(template);
        continue;
      }
      const unescaped = new Set(component.UnescapedProps ?? []);
      const rendered = await renderEmail(component, locale ? { ...placeholders, locale } : placeholders, {
        pretty: options.pretty ?? true,
        fixApostrophes: options.fixApostrophes ?? true,
        transformHtml: html =>
          tokens.toMustache(
            // A raw tag the template writes itself is escaped too, unless it is marked
            html
              .replace(/\{{3,}([^{}|]*)\}{3,}/g, (raw, key) => (unescaped.has(key.trim()) ? raw : `{{${key}}}`))
              .replace(/\{\{&([^{}|]*)\}\}/g, (raw, key) => (unescaped.has(key.trim()) ? raw : `{{${key.trim()}}}`)),
            "html",
            key => unescaped.has(key)
          )
      });
      const text = tokens.toMustache(rendered.text, "text", () => true);
      const subject = tokens.toMustache(rendered.subject || "No Subject", "subject", () => true);
      const folder = join(output, template);
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "html.mustache"), rendered.html);
      writeFileSync(join(folder, "text.mustache"), text);
      writeFileSync(join(folder, "subject.mustache"), subject);
      result.generated.push(template);
    } catch (err: any) {
      useLog("ERROR", `react-email template '${template}' failed: ${err?.message ?? err}`);
      result.failed.push(template);
    }
  }
  return result;
}

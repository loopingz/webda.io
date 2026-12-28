import { useLog } from "@webda/core";
import { randomBytes } from "crypto";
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

/**
 * Props of an email replaced by tokens while it renders, then by mustache tags
 *
 * A token is random, so no text of the template is taken for one, and the braces a template writes around a prop are
 * known to be text. It holds a `|`, which encoding for a URL changes: a transformed prop is detected.
 */
class PropTokens {
  /** Start of every token of this rendering */
  protected readonly id = `w${randomBytes(6).toString("hex")}`;
  /** Prop names, a token holds the position of its prop */
  protected readonly keys: string[] = [];

  /**
   * Token of a prop
   * @param key - the prop name
   * @returns the value to render the email with
   * @throws Error when mustache would not read the name as the one of a variable
   */
  add(key: string): string {
    if (/^[\s#^/&=!>{]|[{}]|%\]|\s$/.test(key)) {
      throw new Error(`PreviewProps '${key}' cannot be the name of a mustache variable`);
    }
    return `|${this.id}x${this.keys.push(key) - 1}|`;
  }

  /**
   * Replace the tokens by mustache tags
   *
   * Opening braces in front of a tag would be read as a part of it (`{` and `{{key}}` is the unescaped `{{{key}}}`):
   * other delimiters are used there.
   * @param content - the rendered content
   * @param isRaw - whether the value of a prop is inserted without html escaping
   * @returns the mustache template
   * @throws Error when the email transformed a prop: its value is only known when the mail is sent
   */
  toMustache(content: string, isRaw: (key: string) => boolean): string {
    const template = content.replace(
      new RegExp(`(\\{[\\s{]*)?\\|${this.id}x(\\d+)\\|`, "g"),
      (_token, braces: string | undefined, index: string) => {
        const key = this.keys[Number(index)];
        if (braces) {
          return `{{=[% %]=}}${braces}[%${isRaw(key) ? "&" : ""} ${key} %][%={{ }}=%]`;
        }
        return isRaw(key) ? `{{{${key}}}}` : `{{${key}}}`;
      }
    );
    if (template.toLowerCase().includes(this.id)) {
      throw new Error("a prop is transformed by the component (encoded, cut, upper case...): use the runtime engine");
    }
    return template;
  }
}

/**
 * Precompile react-email templates into mustache templates
 *
 * Each string or number `PreviewProps` key is replaced by a placeholder before rendering. In the html part it is
 * `{{key}}`, whose value is html-escaped when the template is rendered, unless the component names the key in
 * `UnescapedProps`: only such a key is written `{{{key}}}`, and its value must never come from a user. The text and
 * subject parts are not html: their placeholders are `{{{key}}}`. An email that transforms a prop fails.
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
            html.replace(/\{{3,}([^{}|]*)\}{3,}/g, (raw, key) => (unescaped.has(key.trim()) ? raw : `{{${key}}}`)),
            key => unescaped.has(key)
          )
      });
      const text = tokens.toMustache(rendered.text, () => true);
      const subject = tokens.toMustache(rendered.subject || "No Subject", () => true);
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

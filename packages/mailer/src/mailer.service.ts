import {
  AbstractMailer,
  normalizeMailboxes,
  sanitizeMailHeader,
  SecretString,
  ServiceParameters,
  useCore,
  useDynamicService,
  type MailerSendOptions
} from "@webda/core";
import { TEMPLATE_NOT_FOUND, TemplateRenderer, type TemplateService } from "@webda/templates";
import { convert } from "html-to-text";
import juice from "juice";
import * as nodemailer from "nodemailer";
import { realpath, readFile } from "fs/promises";
import { extname, isAbsolute, relative, resolve, sep } from "path";

/**
 * Parameters for the Mailer service configuration
 *
 * Configures the email transport and where templates are rendered from
 *
 * @secret auth.pass,SES.credentials - nodemailer transport options to encrypt with `webda config encrypt`
 */
export class MailerParameters extends ServiceParameters {
  /**
   * Folder containing the mailer templates
   *
   * When set (or when `templatesEngine` is set), the mailer renders with its own renderer on this folder,
   * even if a TemplateService is configured. Left unset, the `templateService` is used if it exists,
   * otherwise `./templates`
   */
  templates?: string;
  /**
   * Template engine to use with the mailer own renderer, `mustache` when unset
   *
   * Setting it makes the mailer use its own renderer, like `templates`
   */
  templatesEngine?: string;
  /**
   * Name of the TemplateService to render with when neither `templates` nor `templatesEngine` are set
   *
   * @default "TemplateService"
   */
  templateService?: string;
  /**
   * Define the default sender
   */
  sender?: string;
  /**
   * Rendering options
   */
  emailTemplateOptions?: {
    /**
     * juice options used to inline the CSS of the html part, merged over
     * `{ applyStyleTags: false, removeStyleTags: false }`
     *
     * A `<link rel="stylesheet">` of the html is replaced by its content only when it names a `.css` file inside
     * the templates folder. Nothing is fetched and no other file is read: a link to another address stays a link.
     * `webResources.relativeTo` names another folder than the templates one, `webResources.links: false` keeps
     * every link; the other `webResources` options are ignored.
     *
     * @see https://github.com/Automattic/juice
     */
    juiceResources?: any;
  };
  /**
   * Define the type of transport to use
   */
  transport?: string;
  /**
   * SES AWS Bean if transport === "ses"
   *
   * Credentials inside can be encrypted with `webda config encrypt`
   */
  SES?: any;
  /**
   * SMTP server hostname or IP address
   */
  host?: string;
  /**
   * SMTP port to connect to (defaults to 587 if secure is false or 465 if true)
   */
  port?: number;
  /**
   * If true the connection uses TLS when connecting to server; if false then TLS is used if server supports the STARTTLS extension
   */
  secure?: boolean;
  /**
   * Turns off STARTTLS support if true
   */
  ignoreTLS?: boolean;
  /**
   * Forces the client to use STARTTLS if true
   */
  requireTLS?: boolean;
  /**
   * Attempts to upgrade the connection to TLS when advertised by the server
   */
  opportunisticTLS?: boolean;
  /**
   * Optional hostname of the client, used for identifying to the server
   */
  name?: string;
  /**
   * Local interface to bind to for network connections
   */
  localAddress?: string;
  /**
   * Milliseconds to wait for the connection to establish
   */
  connectionTimeout?: number;
  /**
   * Milliseconds to wait for the greeting after connection is established
   */
  greetingTimeout?: number;
  /**
   * Milliseconds of inactivity to allow before timing out the socket
   */
  socketTimeout?: number;
  /**
   * Milliseconds to wait for DNS resolution
   */
  dnsTimeout?: number;
  /**
   * Authentication data for the transport (`auth.pass` can be encrypted with `webda config encrypt`)
   */
  auth?: any;
  /**
   * Preferred authentication method
   */
  authMethod?: string;
  /**
   * Additional node.js TLSSocket options to be passed to the socket constructor
   */
  tls?: any;
  /**
   * Proxy URL for SMTP connections
   */
  proxy?: string;
  /**
   * DKIM configuration options
   */
  dkim?: any;
  /**
   * Well-known service name for nodemailer
   */
  service?: string;
  /**
   * Connection URL for SMTP configuration
   */
  url?: string;
  /**
   * Use pooled connections instead of creating a new connection for every email
   */
  pool?: boolean;
  /**
   * Count of maximum simultaneous connections to make against the SMTP server
   */
  maxConnections?: number;
  /**
   * Limits the message count to be sent using a single connection
   */
  maxMessages?: number;
  /**
   * Defines the time measuring period in milliseconds for rate limiting
   */
  rateDelta?: number;
  /**
   * Limits the message count to be sent in rateDelta time
   */
  rateLimit?: number;
  /**
   * Use sendmail transport
   */
  sendmail?: boolean;
  /**
   * Path to the sendmail command
   */
  path?: string;
  /**
   * Extra arguments for the sendmail command
   */
  args?: string[];
  /**
   * Line ending style ("unix" or "windows") for sendmail or stream transport
   */
  newline?: string;
  /**
   * Return a Buffer instead of a stream for streamTransport
   */
  buffer?: boolean;
  /**
   * Return a JSON string representation of the message
   */
  jsonTransport?: boolean;
  /**
   * Skip JSON encoding in jsonTransport
   */
  skipEncoding?: boolean;
  /**
   * Return a stream instead of sending the message
   */
  streamTransport?: boolean;

  /**
   * Load and apply defaults to the mailer parameters
   *
   * `templates` and `templatesEngine` stay undefined when not configured: being set is what makes the
   * mailer use its own renderer instead of the TemplateService
   *
   * @param params - Raw parameters to load
   * @returns this instance with defaults applied
   */
  load(params: any = {}): this {
    super.load(params);
    this.templateService ??= "TemplateService";
    this.emailTemplateOptions ??= {};
    return this;
  }
}

/**
 * What the mailer needs from a template renderer
 */
export type MailerTemplateRenderer = Pick<TemplateRenderer, "has" | "renderAll">;

/**
 * Resolved templates source of the mailer
 */
export interface MailerTemplates {
  /**
   * Renderer to use
   */
  renderer: MailerTemplateRenderer;
  /**
   * Folder the stylesheet links of the html are read from
   */
  folder: string;
}

/**
 * Read an attribute of an html tag
 * @param tag - the tag source
 * @param name - the attribute name
 * @returns the attribute value, undefined when the tag does not have it
 */
function tagAttribute(tag: string, name: string): string | undefined {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(tag);
  return match ? (match[1] ?? match[2] ?? match[3]) : undefined;
}

/**
 * Read a stylesheet of the templates folder
 *
 * Only a relative path to a `.css` file that stays inside the folder, symbolic links resolved, is read: an address
 * with a scheme or a host is never fetched, and no other file of the machine is read.
 * @param folder - the templates folder
 * @param href - the `href` of the stylesheet link
 * @returns the stylesheet, undefined when it is not a readable `.css` file of the folder
 */
async function readLocalStylesheet(folder: string, href: string): Promise<string | undefined> {
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) || /^[\\/]{2}/.test(href) || href.includes("\0")) {
    return undefined;
  }
  const path = href.replace(/[?#].*$/s, "").replace(/^[\\/]+/, "");
  if (extname(path).toLowerCase() !== ".css") {
    return undefined;
  }
  try {
    const root = await realpath(folder);
    const inside = relative(root, await realpath(resolve(root, path)));
    if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
      return undefined;
    }
    return await readFile(resolve(root, inside), "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Replace the stylesheet links of `html` that name a `.css` file of the templates folder by its content
 *
 * Any other link is left as it is in the html: nothing is fetched and no file outside the folder is read.
 * @param html - the rendered html
 * @param folder - the templates folder
 * @param skipped - called with the `href` of each stylesheet link left as it is
 * @returns the html with the local stylesheets inlined
 */
export async function inlineLocalStylesheets(
  html: string,
  folder: string,
  skipped: (href: string) => void = () => {}
): Promise<string> {
  const links = [...new Set(html.match(/<link\b[^>]*>/gi) ?? [])];
  for (const link of links) {
    const href = tagAttribute(link, "href");
    if (href === undefined || !/\bstylesheet\b/i.test(tagAttribute(link, "rel") ?? "")) {
      continue;
    }
    const css = await readLocalStylesheet(folder, href);
    if (css === undefined) {
      skipped(href);
      continue;
    }
    const media = tagAttribute(link, "media");
    const style = `<style${media ? ` media="${media.replace(/"/g, "&quot;")}"` : ""}>\n${css}\n</style>`;
    html = html.split(link).join(style);
  }
  return html;
}

/** Address fields of a message: each entry is handed to nodemailer as one structured mailbox */
const ADDRESS_FIELDS = ["from", "sender", "to", "cc", "bcc", "replyTo"];

/**
 * A Mailer based on the nodemailer module, rendering its templates with `@webda/templates`
 *
 * Its parameters are the nodemailer `createTransport` options ( https://nodemailer.com/ )
 *
 * Templates are rendered, in this order, by:
 * 1. a private renderer on `templates` if `templates` or `templatesEngine` is set on the mailer
 * 2. the `templateService` service (default `TemplateService`) if it exists
 * 3. a private renderer on `./templates`
 *
 * @category CoreServices
 * @WebdaModda
 */
export class Mailer<T extends MailerParameters = MailerParameters> extends AbstractMailer<T> {
  /** Nodemailer transport instance used to send emails */
  _transporter: any;
  /** Resolved templates source, lazily computed */
  protected templatesSource?: MailerTemplates;

  /**
   * Create or refresh the nodemailer transport from the current service parameters
   */
  protected createTransporter(): void {
    // Service parameters carry the nodemailer transport options (SMTP, SES, ...) next to the Mailer settings
    // Encrypted values (auth.pass, SES credentials...) are unwrapped to plain strings for nodemailer
    this._transporter = nodemailer.createTransport(
      <nodemailer.TransportOptions>SecretString.unwrap({ ...this.parameters })
    );
  }

  /**
   * Create the transport again, and resolve the templates again, once the service started
   * @override
   */
  computeParameters(): void {
    super.computeParameters();
    this.templatesSource = undefined;
    if (this._transporter !== undefined) {
      this.createTransporter();
    }
  }

  /**
   * @override
   */
  getLiveParameters(): string[] {
    return [
      ...super.getLiveParameters(),
      "args",
      "auth",
      "authMethod",
      "buffer",
      "connectionTimeout",
      "dkim",
      "dnsTimeout",
      "emailTemplateOptions",
      "greetingTimeout",
      "host",
      "ignoreTLS",
      "jsonTransport",
      "localAddress",
      "maxConnections",
      "maxMessages",
      "name",
      "newline",
      "opportunisticTLS",
      "path",
      "pool",
      "port",
      "proxy",
      "rateDelta",
      "rateLimit",
      "requireTLS",
      "secure",
      "sender",
      "sendmail",
      "service",
      "SES",
      "skipEncoding",
      "socketTimeout",
      "streamTransport",
      "templates",
      "templatesEngine",
      "templateService",
      "tls",
      "transport",
      "url"
    ];
  }

  /**
   * Initialize the nodemailer transport from the service parameters
   *
   * @returns this instance after transport creation
   * @override
   */
  async init(): Promise<this> {
    // email-templates@13 `juiceSettings` default: only TABLE gets width/height attributes from CSS
    // juice reads `tableElements` from its module object, it cannot be set per call
    juice.tableElements = <any>["TABLE"];
    this.createTransporter();
    return this;
  }

  /**
   * Resolve the renderer used for the templates
   *
   * @returns the renderer and the folder the stylesheet links are read from
   */
  protected getTemplates(): MailerTemplates {
    if (this.templatesSource) {
      return this.templatesSource;
    }
    const { templates, templatesEngine, templateService } = this.parameters;
    if (templates === undefined && templatesEngine === undefined) {
      const service = useDynamicService<TemplateService | undefined>(templateService!);
      if (service) {
        this.templatesSource = {
          renderer: service,
          folder: service.getParameters().folders?.[0] ?? "./templates"
        };
        return this.templatesSource;
      }
    }
    const folder = templates ?? "./templates";
    this.templatesSource = {
      renderer: new TemplateRenderer({
        folders: [folder],
        engine: templatesEngine ?? "mustache",
        cache: !useCore().isDebug()
      }),
      folder
    };
    return this.templatesSource;
  }

  /**
   * Check if an email template exists
   *
   * @param name - Template name to check
   * @param locale - Locale to look for
   * @returns true if the template exists, single or multi-part
   */
  async hasNotification(name: string, locale?: string): Promise<boolean> {
    return this.getTemplates().renderer.has(name, { locale });
  }

  /**
   * Render a template into the subject, html and text of the email
   *
   * @param options - the send options, updated in place
   * @throws Error "Unknown mail template" if the template is not a multi-part template
   */
  protected async render(options: MailerSendOptions): Promise<void> {
    const { renderer, folder } = this.getTemplates();
    let result: Record<string, string>;
    try {
      result = await renderer.renderAll(
        options.template!,
        { ...options.replacements, now: new Date() },
        { locale: options.locale }
      );
    } catch (err: any) {
      // Compared by code: @webda/templates can be loaded twice (lib and src)
      if (err?.code === TEMPLATE_NOT_FOUND) {
        this.log("WARN", "No template found for", options.template);
        throw new Error("Unknown mail template");
      }
      throw err;
    }
    if (result.subject) {
      options.subject = result.subject.trim();
    }
    if (result.html) {
      const { webResources, ...juiceOptions } = this.parameters.emailTemplateOptions?.juiceResources ?? {};
      let html = result.html;
      if (webResources?.links !== false) {
        html = await inlineLocalStylesheets(html, webResources?.relativeTo ?? folder, href =>
          this.log("WARN", `Stylesheet '${href}' of mail template '${options.template}' is not inlined`)
        );
      }
      // email-templates@13 defaults, user options merged over them
      options.html = juice(html, { applyStyleTags: false, removeStyleTags: false, ...juiceOptions });
    }
    if (result.text) {
      options.text = result.text;
    } else if (options.html && result.html) {
      options.text = convert(options.html, { selectors: [{ selector: "img", format: "skip" }] });
    }
  }

  /**
   * Send an email using the configured nodemailer transport
   *
   * If a template is specified in options, it is rendered with the provided replacements
   * (plus a `now` Date) and the `locale` before sending. Falls back to `parameters.sender`
   * if no `from` is provided.
   *
   * Every address field (`from`, `sender`, `to`, `cc`, `bcc`, `replyTo`) is read as one mailbox, or an array
   * of mailboxes, and given to nodemailer as `{ name, address }` objects: a string is never parsed as a list.
   * Control characters and line breaks of the subject are replaced by a space.
   *
   * @param options - Mail options including optional template and replacements
   * @param callback - Optional callback passed to nodemailer's sendMail
   * @returns Promise resolving with the nodemailer send result
   * @throws Error if no transporter is configured or the template is unknown
   * @throws InvalidEmail if an address field entry is not exactly one mailbox
   */
  async send(options: MailerSendOptions & nodemailer.SendMailOptions, callback = undefined): Promise<any> {
    if (this._transporter === undefined) {
      this.log("ERROR", "Cannot send email as no transporter is defined");
      return Promise.reject("Cannot send email as no transporter is defined");
    }
    if (!options.from) {
      options.from = this.parameters.sender;
    }
    if (options.template) {
      await this.render(options);
    }
    for (const field of ADDRESS_FIELDS) {
      const value = (<any>options)[field];
      if (value !== undefined && value !== null) {
        const mailboxes = normalizeMailboxes(value, field);
        (<any>options)[field] = Array.isArray(value) ? mailboxes : mailboxes[0];
      }
    }
    if (typeof options.subject === "string") {
      options.subject = sanitizeMailHeader(options.subject);
    }
    return this._transporter.sendMail(options, callback);
  }
}

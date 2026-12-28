import { pretty as prettify, render, toPlainText } from "@react-email/render";
import { createElement, type ReactElement } from "react";
import type { EmailComponent } from "./loader.js";

/**
 * Render a React element to html
 *
 * @param element - the element
 * @returns the html document
 */
export async function renderToHtml(element: ReactElement): Promise<string> {
  return render(element);
}

/**
 * Options of {@link renderEmail}
 */
export interface RenderEmailOptions {
  /**
   * Pretty print the html
   * @default false
   */
  pretty?: boolean;
  /**
   * Replace `&#x27;` by `'` in the html
   * @default true
   */
  fixApostrophes?: boolean;
  /**
   * Rewrite of the html before it is pretty printed; the text part is derived from the html before it
   */
  transformHtml?: (html: string) => string;
}

/**
 * A rendered email
 */
export interface RenderedEmail {
  /**
   * HTML
   */
  html: string;
  /**
   * Text
   */
  text: string;
  /**
   * Subject
   */
  subject?: string;
}

/**
 * Render an email component into html, text and subject
 *
 * @param component - the email component
 * @param props - the component props
 * @param options - render options
 * @returns the rendered email
 */
export async function renderEmail(
  component: EmailComponent,
  props: any,
  options: RenderEmailOptions = {}
): Promise<RenderedEmail> {
  const raw = await renderToHtml(createElement(component, props));
  const text = component.Text ? component.Text(props) : toPlainText(raw);
  const source = options.transformHtml ? options.transformHtml(raw) : raw;
  let html = options.pretty ? await prettify(source) : source;
  if (options.fixApostrophes !== false) {
    html = html.replaceAll("&#x27;", "'");
  }
  const subject = typeof component.Subject === "function" ? component.Subject(props) : component.Subject;
  return { html, text, subject };
}

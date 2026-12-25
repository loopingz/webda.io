import { Service, ServiceParameters } from "./runtime.js";
import type { Doc, WebdaQLString } from "./query.service.js";

/** Parameters. */
export class WrappedParameters extends ServiceParameters {}

/** Service passing its query templates inside of another expression. */
export class WrappedService extends Service<WrappedParameters> {
  /**
   * Run a query.
   * @param query - the query
   * @returns nothing
   */
  find(query?: WebdaQLString<Doc>): void {
    void query;
  }

  /**
   * Templates the compiler rewrites.
   * @param value - a value
   * @param query - a query
   */
  rewritten(value: string, query?: string): void {
    this.find((`title = ${value}`));
    this.find(`uuid = ${value}` as WebdaQLString<Doc>);
    this.find(<WebdaQLString<Doc>>`uuid = ${value} LIMIT 1`);
    this.find(`uuid = ${value} LIMIT 2` satisfies string);
    this.find(`uuid = ${value} LIMIT 3`!);
    this.find(value ? `title = ${value} LIMIT 4` : (`uuid = ${value} LIMIT 4` as string));
    this.find(query ?? `title = ${value} LIMIT 5`);
    this.find(query || `title = ${value} LIMIT 6`);
    this.find((value && `title = ${value} LIMIT 7`) as string);
    this.find((void value, `title = ${value} LIMIT 8`));
    this.find((query = `title = ${value} LIMIT 9`));
    this.find((query ??= `title = ${value} LIMIT 10`));
  }

  /**
   * Values between quotes: refused.
   * @param value - a value
   */
  quoted(value: string): void {
    this.find((`title = '${value}'`));
    this.find(value ? `uuid = '${value}'` : "title = 'x'");
    let query: string;
    this.find((void value, `title = '${value}'`));
    this.find((query = `title = '${value}'`));
    void query;
  }

  /**
   * Templates in a concatenation: refused.
   * @param value - a value
   */
  concatenated(value: string): void {
    this.find(`title = 'x'` + ` AND uuid = ${value}`);
    this.find("title = 'x'" + (value ? ` AND uuid = '${value}'` : ""));
    this.find(("title = 'x' AND " + (`uuid = ${value}` as string)) + " LIMIT 1");
  }

  /** Constant parts: no value to protect. */
  constant(): void {
    this.find("title = 'x'" + ` AND uuid = 'y'`);
  }
}

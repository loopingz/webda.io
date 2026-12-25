import { Service, ServiceParameters } from "./runtime.js";
import type { Doc, WebdaQLStatement, WebdaQLString } from "./query.service.js";

/** Parameters. */
export class QuotedParameters extends ServiceParameters {}

/** Service interpolating values in its queries. */
export class QuotedService extends Service<QuotedParameters> {
  /**
   * Run a query.
   * @param query - the query
   * @returns nothing
   */
  find(query: WebdaQLString<Doc>): void {
    void query;
  }

  /**
   * Run a statement.
   * @param statement - the statement
   * @returns nothing
   */
  update(statement: WebdaQLStatement<Doc>): void {
    void statement;
  }

  /**
   * Values written between quotes: refused.
   * @param first - a value
   * @param second - another value
   */
  quoted(first: string, second: string): void {
    this.find(`title = '${first}'`);
    this.find(`title = "${first}" AND uuid = ${second}`);
    this.find(`title LIKE '%${first}%${second}'`);
    this.find(`title = 'it''s \\'${first}' AND uuid = 'x'`);
    this.update(`UPDATE SET title = '${first}' WHERE uuid = ${second}`);
  }

  /**
   * Values written outside of the quotes: accepted.
   * @param first - a value
   * @param second - another value
   */
  unquoted(first: string, second: string): void {
    this.find(`title = ${first} AND uuid = 'x' AND createdAt > ${second}`);
    this.find(`title = 'it''s' AND uuid = ${first}`);
    this.find(`title = "it's" AND uuid = ${first}`);
    this.find(`title = 'a \\' "b' AND uuid = ${first}`);
  }
}

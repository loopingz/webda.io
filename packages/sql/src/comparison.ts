import * as WebdaQL from "@webda/ql";
import type { SQLDialect } from "./dialect.js";
import { sqlValue } from "./dialect.js";

/**
 * Extends ComparisonExpression to emit SQL for JSON comparisons
 *
 * With the JSON path of the attribute (`jsonAttribute`), comparisons follow the in-memory semantics:
 * - a number or a boolean only matches a JSON number or boolean: a missing field, a null or another type never
 *   matches, and never raises a cast error;
 * - `!=` matches a value of another type, but neither a missing field nor a null;
 * - strings compare the text of the value, so a number field equals its text (`n = '1'`), as the loose `==` does;
 * - texts are ordered by code unit, whatever the collation of the database;
 * - `CONTAINS` only matches an array holding the value.
 */
export class SQLComparisonExpression extends WebdaQL.ComparisonExpression {
  /**
   * Create a new SQLComparisonExpression instance
   * @param operator - the comparison operator
   * @param attribute - the SQL text of the attribute
   * @param value - the value
   * @param dialect - the engine syntax
   * @param jsonAttribute - the SQL JSON value of the attribute, for typed comparisons
   */
  constructor(
    operator: WebdaQL.ComparisonOperator,
    attribute: string,
    value: any,
    protected readonly dialect: SQLDialect,
    protected readonly jsonAttribute?: string
  ) {
    super(operator, attribute, value);
  }

  /**
   * @override
   * @param value - the value to stringify
   * @returns the parameter or literal of a string, the literal of a number or a boolean
   */
  toStringValue(value: Parameters<WebdaQL.ComparisonExpression["toStringValue"]>[0]): string {
    if (typeof value === "string") {
      return sqlValue(value);
    }
    return super.toStringValue(value);
  }

  /**
   * @override
   * @returns SQL attribute expression, typed when the value is a number or a boolean
   */
  toStringAttribute(): string {
    const text = this.attribute.join(".");
    if (this.jsonAttribute && (typeof this.value === "number" || typeof this.value === "boolean")) {
      return this.dialect.typedAttribute(text, this.jsonAttribute, typeof this.value as "number" | "boolean");
    }
    return text;
  }

  /**
   * @override
   * @returns the SQL condition
   */
  toString(): string {
    if (WebdaQL.UNARY_COMPARISON_OPERATORS.includes(this.operator)) {
      return `${this.attribute.join(".")} ${this.operator}`;
    }
    if (this.operator === "CONTAINS" && this.jsonAttribute) {
      return this.dialect.contains(this.jsonAttribute, this.value as string | number | boolean);
    }
    if (this.operator === "!=") {
      const distinct = this.dialect.distinctFrom(this.toStringAttribute(), this.toStringValue(this.value));
      return `(${distinct} AND ${this.attribute.join(".")} IS NOT NULL)`;
    }
    if (this.operator === "LIKE" && typeof this.value === "string") {
      const like = this.dialect.like(this.toStringAttribute(), this.value);
      // The text of a list is its JSON: a list never matches, its items are read by CONTAINS
      return this.jsonAttribute ? `(${like} AND NOT ${this.dialect.isType(this.jsonAttribute, "array")})` : like;
    }
    if (typeof this.value === "string" && ["<", "<=", ">", ">="].includes(this.operator)) {
      return `${super.toString()} ${this.dialect.binaryCollation}`;
    }
    return super.toString();
  }
}

/**
 * Evaluation of the Cosmos DB SQL the store writes, for a fake of the service
 *
 * Only what `cosmosQuery` produces is read. The rules are the ones of Cosmos DB: a comparison of two types, or with a
 * missing attribute, gives no value, and a condition without value keeps no document; an `ORDER BY` leaves out the
 * documents without the sorted attribute, and sorts `null`, booleans, numbers then texts.
 */

/** A parsed query: what keeps a document, and how the kept ones are sorted */
export interface CosmosSelect {
  /** Whether a document matches the `WHERE` */
  matches: (document: any) => boolean;
  /** Value and direction of the `ORDER BY`, undefined without one */
  order?: { value: (document: any) => unknown; descending: boolean };
}

/** Bound values of a query */
type Parameters = { name: string; value: unknown }[];
/** What reads a value in a document */
type Value = (document: any) => unknown;

/**
 * Rank of the type of a value in an `ORDER BY`
 * @param value - the value
 * @returns the rank
 */
function rank(value: unknown): number {
  if (value === null) return 1;
  return { boolean: 2, number: 3, string: 4 }[typeof value as string] ?? (Array.isArray(value) ? 5 : 6);
}

/**
 * Compare two values of the same scalar type
 * @param operator - the comparison
 * @param left - a value
 * @param right - the other one
 * @returns the result, undefined for two types or for a missing value
 */
function compare(operator: string, left: unknown, right: unknown): boolean | undefined {
  if (left === undefined || right === undefined || rank(left) !== rank(right)) return undefined;
  if (operator === "=") return JSON.stringify(left) === JSON.stringify(right);
  if (operator === "!=") return JSON.stringify(left) !== JSON.stringify(right);
  if (rank(left) < 2 || rank(left) > 4) return undefined;
  switch (operator) {
    case "<":
      return (left as any) < (right as any);
    case "<=":
      return (left as any) <= (right as any);
    case ">":
      return (left as any) > (right as any);
    default:
      return (left as any) >= (right as any);
  }
}

/**
 * Regular expression of a `LIKE` pattern
 * @param pattern - the pattern
 * @param escape - its escape character
 * @returns the expression
 */
function like(pattern: string, escape: string): RegExp {
  let source = "";
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === escape) source += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    else if (char === "%") source += "[\\s\\S]*";
    else if (char === "_") source += "[\\s\\S]";
    else source += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`);
}

/**
 * Parse a query written by the store
 * @param query - its text
 * @param parameters - its bound values
 * @returns what evaluates it on a document
 */
export function parseCosmosQuery(query: string, parameters: Parameters = []): CosmosSelect {
  const tokens = query.match(/'[^']*'|@\w+|c(?:\[(?:"(?:[^"\\]|\\.)*")\])*|[A-Za-z_]+|!=|<=|>=|[=<>(),*]/g) ?? [];
  let position = 0;
  const peek = () => tokens[position];
  const next = () => tokens[position++];
  const expect = (...expected: string[]) => {
    for (const token of expected) {
      if (next() !== token) throw new Error(`Unexpected '${tokens[position - 1]}' in: ${query}`);
    }
  };
  const operand = (): Value => {
    const token = next();
    if (token.startsWith("@")) {
      const parameter = parameters.find(({ name }) => name === token);
      if (!parameter) throw new Error(`Unbound ${token} in: ${query}`);
      return () => parameter.value;
    }
    if (token !== "c" && !token.startsWith("c[")) throw new Error(`Unexpected '${token}' in: ${query}`);
    const path: string[] = (token.match(/"(?:[^"\\]|\\.)*"/g) ?? []).map(part => JSON.parse(part));
    return document =>
      path.reduce<any>(
        (holder, name) =>
          holder !== null && typeof holder === "object" && Object.prototype.hasOwnProperty.call(holder, name)
            ? holder[name]
            : undefined,
        document
      );
  };
  const primary = (): Value => {
    const token = peek();
    if (token === "(") {
      next();
      const inner = or();
      expect(")");
      return inner;
    }
    if (token === "true" || token === "false") {
      next();
      return () => token === "true";
    }
    if (/^(IS_DEFINED|IS_NULL|IS_STRING|IS_NUMBER|IS_BOOL|IS_ARRAY|IS_OBJECT|ARRAY_CONTAINS)$/.test(token)) {
      next();
      expect("(");
      const first = operand();
      const second = peek() === "," ? (next(), operand()) : undefined;
      expect(")");
      return document => {
        const value = first(document);
        switch (token) {
          case "IS_DEFINED":
            return value !== undefined;
          case "IS_NULL":
            return value === null;
          case "IS_STRING":
            return typeof value === "string";
          case "IS_NUMBER":
            return typeof value === "number";
          case "IS_BOOL":
            return typeof value === "boolean";
          case "IS_ARRAY":
            return Array.isArray(value);
          case "IS_OBJECT":
            return value !== null && typeof value === "object" && !Array.isArray(value);
          default:
            return Array.isArray(value)
              ? value.some(item => compare("=", item, second!(document)) === true)
              : undefined;
        }
      };
    }
    const left = operand();
    const operator = next();
    const right = operand();
    if (operator === "LIKE") {
      expect("ESCAPE");
      const escape = next().slice(1, -1);
      return document => {
        const [text, pattern] = [left(document), right(document)];
        return typeof text === "string" && typeof pattern === "string" ? like(pattern, escape).test(text) : undefined;
      };
    }
    if (!["=", "!=", "<", "<=", ">", ">="].includes(operator)) throw new Error(`Unexpected '${operator}' in: ${query}`);
    return document => compare(operator, left(document), right(document));
  };
  const unary = (): Value => {
    if (peek() !== "NOT") return primary();
    next();
    const inner = unary();
    return document => {
      const value = inner(document);
      return typeof value === "boolean" ? !value : undefined;
    };
  };
  const and = (): Value => {
    const terms = [unary()];
    while (peek() === "AND") {
      next();
      terms.push(unary());
    }
    return document => {
      const values = terms.map(term => term(document));
      return values.includes(false) ? false : values.every(value => value === true) ? true : undefined;
    };
  };
  const or = (): Value => {
    const terms = [and()];
    while (peek() === "OR") {
      next();
      terms.push(and());
    }
    return document => {
      const values = terms.map(term => term(document));
      return values.includes(true) ? true : values.every(value => value === false) ? false : undefined;
    };
  };
  expect("SELECT", "*", "FROM", "c", "WHERE");
  const where = or();
  let order: CosmosSelect["order"];
  if (peek() === "ORDER") {
    expect("ORDER", "BY");
    const value = operand();
    order = { value, descending: next() === "DESC" };
  }
  if (position !== tokens.length) throw new Error(`Unexpected '${peek()}' in: ${query}`);
  return { matches: document => where(document) === true, order };
}

/**
 * The documents a query gives, in its order
 *
 * The documents with the same sorted value come by descending `id`, which is never the order of their keys the store
 * has to give.
 * @param documents - the stored documents
 * @param query - the text of the query
 * @param parameters - its bound values
 * @returns the documents
 */
export function runCosmosQuery(documents: any[], query: string, parameters?: Parameters): any[] {
  const { matches, order } = parseCosmosQuery(query, parameters);
  const found = documents.filter(matches);
  if (!order) return found;
  return found
    .filter(document => order.value(document) !== undefined)
    .sort((one, other) => {
      const [left, right] = [order.value(one), order.value(other)];
      const by =
        rank(left) !== rank(right)
          ? rank(left) - rank(right)
          : compare("<", left, right)
            ? -1
            : compare(">", left, right)
              ? 1
              : 0;
      return (order.descending ? -by : by) || (one.id < other.id ? 1 : -1);
    });
}

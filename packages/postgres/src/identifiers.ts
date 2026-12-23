/**
 * A table, view or index name with its optional schema, each part as PostgreSQL stores it
 */
export interface QualifiedName {
  /**
   * Schema, undefined when the name is resolved through the `search_path`
   */
  schema?: string;
  /**
   * Name of the relation, without its schema
   */
  name: string;
}

/**
 * Split a name written as in SQL (`registry`, `whale.registry`, `"whale"."My.Table"`) into its schema and name
 *
 * Each part is returned as PostgreSQL stores it: an unquoted part is folded to lowercase, a quoted part keeps
 * its case and its dots, with `""` read as one quote. A database prefix (`db.schema.table`) is ignored.
 * @param text - the name, as written in the configuration
 * @returns the schema and the name
 */
export function parseQualifiedName(text: string): QualifiedName {
  const parts: string[] = [];
  let unquoted = "";
  let quoted: string | undefined;
  let inQuotes = false;
  for (let i = 0; i <= text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === undefined) {
        // Unterminated quote: read as closed at the end
        parts.push(quoted!);
      } else if (c !== '"') {
        quoted += c;
      } else if (text[i + 1] === '"') {
        quoted += '"';
        i++;
      } else {
        inQuotes = false;
      }
    } else if (c === '"') {
      inQuotes = true;
      quoted ??= "";
    } else if (c === "." || c === undefined) {
      // End of a part: what is around a quoted identifier is not part of it
      parts.push(quoted ?? unquoted.trim().toLowerCase());
      unquoted = "";
      quoted = undefined;
    } else {
      unquoted += c;
    }
  }
  const name = parts.pop()!;
  const schema = parts.pop();
  return schema ? { schema, name } : { name };
}

/**
 * Quote an identifier
 * @param identifier - the identifier, as PostgreSQL stores it
 * @returns the quoted identifier
 */
export function quoteIdent(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

/**
 * Quote a name with its schema when it has one
 * @param name - the schema and the name
 * @returns `"schema"."name"` or `"name"`
 */
export function quoteQualifiedName(name: QualifiedName): string {
  return name.schema ? `${quoteIdent(name.schema)}.${quoteIdent(name.name)}` : quoteIdent(name.name);
}

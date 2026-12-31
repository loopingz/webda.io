/**
 * A continuation token that does not belong to the query it is sent with
 *
 * It answers a request with a 400: paging starts again from the first page.
 */
export class InvalidPageTokenError extends Error {
  /** Error code, as a Webda `CodeError` */
  readonly code = "INVALID_PAGE_TOKEN";

  /**
   * Create the error
   */
  constructor() {
    super("Invalid continuation token: start again from the first page");
    this.name = "InvalidPageTokenError";
  }

  /**
   * HTTP status of a request failing on it
   * @returns 400
   */
  getResponseCode(): number {
    return 400;
  }
}

/** Where a page starts */
export type PageStart = {
  /** Results to skip */
  offset: number;
  /** Key of the last result of the page before, to continue after it */
  after?: any[];
};

/**
 * Token of the page after a key
 * @param key - the values of the key of the last result
 * @returns the token
 */
export function keyToken(key: unknown[]): string {
  // No quote left: the token is written in a query string
  return `k${encodeURIComponent(JSON.stringify(key)).replaceAll("'", "%27")}`;
}

/**
 * Read a continuation token: a number of results, or a key written by {@link keyToken}
 * @param token - the token, undefined for the first page
 * @param size - number of values of the key, 0 for a query that only pages by number
 * @returns where the page starts
 * @throws InvalidPageTokenError for any other token
 */
export function readPageToken(token: string | undefined, size: number): PageStart {
  if (!token) return { offset: 0 };
  if (/^\d{1,15}$/.test(token)) return { offset: Number(token) };
  if (size > 0 && token.startsWith("k")) {
    let after: any;
    try {
      after = JSON.parse(decodeURIComponent(token.substring(1)));
    } catch {
      throw new InvalidPageTokenError();
    }
    if (Array.isArray(after) && after.length === size && after.every(v => ["string", "number"].includes(typeof v))) {
      return { offset: 0, after };
    }
  }
  throw new InvalidPageTokenError();
}

/**
 * Paging by key, for the map a `MemoryRepository` queries when its `keys()` come in the order of their text
 *
 * A map with these two methods gives the last key of a page as its token: the next page starts after it, whatever was
 * deleted or added meanwhile. Without them a page counts the entries before it, and misses one for each entry
 * deleted since.
 */
export const keyOrderPaging = {
  /**
   * Place of a key, written in the token of the page ending with it
   * @param key - a key of the map
   * @returns the place
   */
  placeOf(key: string): [string, number, string] {
    return [key, 0, "key"];
  },
  /**
   * Keys following a place
   * @param keys - the keys of the map, in the order of their text
   * @param place - returned by `placeOf`
   * @returns the keys, undefined for a place that holds no key
   */
  after(keys: string[], place: unknown[]): string[] | undefined {
    const [from] = place;
    return typeof from === "string" ? keys.filter(key => key > from) : undefined;
  }
};

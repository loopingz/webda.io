/**
 * Every object of a query, all its pages: `query()` returns one page
 *
 * Keep it for the queries whose results fit in memory, and loop over `iterate()` for the others. The objects are read
 * before the first one is used, so changing them does not move the pages still to read.
 *
 * ```typescript
 * const tasks = await collect(Task.iterate("project = ?", [project]));
 * ```
 * @param objects - what `iterate()` returns
 * @returns the objects
 */
export async function collect<T>(objects: AsyncIterable<T>): Promise<T[]> {
  const all: T[] = [];
  for await (const object of objects) {
    all.push(object);
  }
  return all;
}

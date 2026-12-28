import { expect, test } from "vitest";
import { CloudEvent } from "cloudevents";
import { FiltersHelper, FilterImplementation } from "./index.js";

test("PrefixFilter", () => {
  const event = new CloudEvent({ type: "com.test", source: "unit-test", data: {} });

  expect(
    FiltersHelper.get({
      prefix: {
        type: "com.test"
      }
    }).match(event)
  ).toBe(true);

  expect(
    FiltersHelper.get({
      prefix: {
        type: "test"
      }
    }).match(event)
  ).toBe(false);

  expect(
    FiltersHelper.get({
      prefix: {
        source: "unit-"
      }
    }).match(event)
  ).toBe(true);
});

test("SuffixFilter", () => {
  const event = new CloudEvent({ type: "com.test", source: "unit-test", data: {} });

  expect(
    FiltersHelper.get({
      suffix: {
        type: "com.test"
      }
    }).match(event)
  ).toBe(true);

  expect(
    FiltersHelper.get({
      suffix: {
        type: "com."
      }
    }).match(event)
  ).toBe(false);

  expect(
    FiltersHelper.get({
      suffix: {
        source: "-test"
      }
    }).match(event)
  ).toBe(true);
});

test("ExactFilter", () => {
  const event = new CloudEvent({ type: "com.test", source: "unit-test", data: {} });

  expect(
    FiltersHelper.get({
      exact: {
        type: "com.test"
      }
    }).match(event)
  ).toBe(true);

  expect(
    FiltersHelper.get({
      exact: {
        type: "com."
      }
    }).match(event)
  ).toBe(false);

  expect(
    FiltersHelper.get({
      exact: {
        source: "-test"
      }
    }).match(event)
  ).toBe(false);
});

test("AllFilter", () => {
  const event = new CloudEvent({ type: "com.test", source: "unit-test", data: {} });

  expect(
    FiltersHelper.get({
      all: [
        {
          suffix: {
            type: "com.test"
          }
        },
        {
          exact: {
            source: "unit-test"
          }
        }
      ]
    }).match(event)
  ).toBe(true);

  expect(
    FiltersHelper.get({
      all: [
        {
          suffix: {
            type: "com2.test"
          }
        },
        {
          exact: {
            source: "unit-test"
          }
        }
      ]
    }).match(event)
  ).toBe(false);
});

test("AnyFilter", () => {
  const event = new CloudEvent({ type: "com.test", source: "unit-test", data: {} });

  expect(
    FiltersHelper.get({
      any: [
        {
          suffix: {
            type: "com.test"
          }
        },
        {
          exact: {
            source: "unit-test"
          }
        }
      ]
    }).match(event)
  ).toBe(true);

  expect(
    FiltersHelper.get({
      any: [
        {
          suffix: {
            type: "com2.test"
          }
        },
        {
          exact: {
            source: "unit-test"
          }
        }
      ]
    }).match(event)
  ).toBe(true);

  expect(
    FiltersHelper.get({
      any: [
        {
          suffix: {
            type: "com2.test"
          }
        },
        {
          exact: {
            source: "unittest"
          }
        }
      ]
    }).match(event)
  ).toBe(false);
});

test("Common errors", () => {
  const event = new CloudEvent({ type: "com.test", source: "unit-test", data: {} });

  expect(() =>
    FiltersHelper.get(<any>{
      unknown: {
        type: "com.test"
      }
    }).match(event)
  ).toThrow(/Unsupported filter type 'unknown'/);

  expect(() =>
    FiltersHelper.get({
      prefix: {
        type: "com.test",
        source: "unit-test"
      }
    }).match(event)
  ).toThrow(/Filter only accept one property filtering/);

  expect(
    FiltersHelper.get({
      suffix: {
        type2: "com2.test"
      }
    }).match(event)
  ).toBe(false);
});

test("FiltersHelper.register", () => {
  const event = new CloudEvent({ type: "com.test", source: "unit-test", data: {} });

  // Create a custom filter implementation
  class CustomFilter extends FilterImplementation<any> {
    match(): boolean {
      return true;
    }
  }

  // Register the custom filter
  const helper = new FiltersHelper();
  helper.register("custom", CustomFilter);

  // Now the custom filter should be usable
  expect(
    FiltersHelper.get(<any>{
      custom: {
        type: "com.test"
      }
    }).match(event)
  ).toBe(true);
});

test("Filters refuse what is not a filter of a dialect", () => {
  for (const definition of [null, undefined, "exact", 12, {}, { constructor: {} }, { toString: {} }]) {
    expect(() => FiltersHelper.get(definition as any)).toThrow(/Unsupported filter type/);
  }
  expect(() => FiltersHelper.get(JSON.parse('{"__proto__": {"type": "x"}}'))).toThrow(/Unsupported filter type/);
  for (const definition of [{ exact: null }, { prefix: "type" }, { suffix: {} }, { exact: { a: "1", b: "2" } }]) {
    expect(() => FiltersHelper.get(definition as any)).toThrow(/one property/);
  }
  for (const definition of [{ all: "x" }, { any: {} }, { all: null }, { any: new Array(101).fill({ sql: "TRUE" }) }]) {
    expect(() => FiltersHelper.get(definition as any)).toThrow(/a list of at most 100 filters/);
  }
  // Attributes are read from the event itself, never from its prototype
  const event = new CloudEvent({ type: "com.test", source: "unit-test" });
  for (const attribute of ["constructor", "toString", "__proto__", "toJSON"]) {
    expect(FiltersHelper.get({ prefix: { [attribute]: "" } }).match(event)).toBe(false);
    expect(FiltersHelper.get({ suffix: { [attribute]: "" } }).match(event)).toBe(false);
  }
});

test("Filters bound their total", () => {
  const event = new CloudEvent({ type: "com.test", source: "unit-test" });
  const group = (count: number) => ({ any: new Array(count).fill({ sql: "FALSE" }) });
  // 1 + 9 + 9 × 100 filters
  expect(FiltersHelper.get({ any: new Array(9).fill(group(100)) }).match(event)).toBe(false);
  // 1 + 10 + 10 × 99 filters
  expect(() => FiltersHelper.get({ any: new Array(10).fill(group(99)) })).toThrow(/at most 1000 filters/);
  // Each definition has its own count, also after one that was refused
  expect(FiltersHelper.get({ any: new Array(9).fill(group(100)) }).match(event)).toBe(false);
});

test("Filters bound their nesting", () => {
  const nest = (levels: number): any => (levels ? { all: [{ any: [nest(levels - 1)] }] } : { sql: "TRUE" });
  const event = new CloudEvent({ type: "com.test", source: "unit-test" });
  expect(FiltersHelper.get(nest(4)).match(event)).toBe(true);
  expect(() => FiltersHelper.get(nest(5))).toThrow(/nest at most 8 levels/);
  expect(() => FiltersHelper.get(nest(500))).toThrow(/nest at most 8 levels/);
});

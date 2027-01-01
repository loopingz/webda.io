import assert from "node:assert/strict";
import { fuzzCESQL, fuzzGraphQL, fuzzJson, fuzzString, fuzzWebdaQL } from "./engine.mjs";

/**
 * Check that Object.prototype was not polluted by any fuzz input.
 */
function assertNoPrototypePollution() {
  assert.strictEqual(Object.prototype.polluted, undefined, "Object.prototype.polluted was set!");
  assert.strictEqual(Object.prototype.isAdmin, undefined, "Object.prototype.isAdmin was set!");
  assert.strictEqual(Object.keys(Object.prototype).length, 0, "Object.prototype gained enumerable keys!");
}

/**
 * Registry of all fuzz targets and their watched source paths for change-gated CI runs.
 * @returns {Promise<Array<{
 *   name: string;
 *   description: string;
 *   watchPaths: string[];
 *   maxMsPerInput?: number;
 *   generate: (rng: import('./engine.mjs').Rng, i: number) => unknown;
 *   run: (input: unknown) => void | Promise<void>;
 * }>>}
 */
export async function loadFuzzTargets() {
  const [utils, ql, ce, workout, core, hawk, gqlLimits, graphql] = await Promise.all([
    import("../../packages/utils/lib/index.js"),
    import("../../packages/ql/lib/index.js"),
    import("../../packages/cloudevents/lib/models/filters/sql.js"),
    import("../../packages/workout/lib/index.js"),
    import("../../packages/core/lib/index.js"),
    import("../../packages/hawk/lib/credentials.js"),
    import("../../packages/graphql/lib/limits.js"),
    import("../../packages/graphql/node_modules/graphql/index.mjs")
  ]);

  const redactor = new workout.Redactor();
  const originFilter = new core.CorsOriginFilter(["https://app.example.com", "https://*.preview.example.com"]);

  return [
    {
      name: "ql",
      description: "WebdaQL parser, normalizer, and LIKE ReDoS / complexity bounds",
      watchPaths: ["packages/ql/"],
      maxMsPerInput: 500,
      generate: rng => ({
        query: fuzzWebdaQL(rng),
        value: fuzzString(rng, 256),
        pattern: rng.bool(0.5)
          ? "%".repeat(rng.int(1, 24)) + "a" + "%".repeat(rng.int(0, 12)) + "b"
          : fuzzString(rng, 128)
      }),
      run: input => {
        const { query, value, pattern } = /** @type {any} */ (input);
        // 1. Parser must never hang or throw unexpected runtime errors (only WebdaQL parse/validation errors)
        try {
          const parsed = ql.WebdaQL.parse(query);
          ql.WebdaQL.normalizeQuery(parsed);
          parsed.toString();
        } catch (err) {
          assert.ok(err instanceof Error, "Non-Error thrown by WebdaQL.parse");
          assert.ok(
            !(err instanceof RangeError && /call stack/i.test(err.message)),
            `Stack overflow in WebdaQL: ${err.message}`
          );
        }
        // 2. likeMatch must remain linear/bounded even on pathological wildcard chains
        try {
          ql.likeMatch(value, pattern);
        } catch (err) {
          assert.ok(err instanceof Error);
        }
        assertNoPrototypePollution();
      }
    },
    {
      name: "cloudevents",
      description: "CloudEvents CESQL parser fail-closed rejection, budget guard, and prototype safety",
      watchPaths: ["packages/cloudevents/"],
      maxMsPerInput: 500,
      generate: rng => ({
        sql: fuzzCESQL(rng),
        event: {
          id: fuzzString(rng, 24),
          type: fuzzString(rng, 32),
          source: fuzzString(rng, 32),
          subject: fuzzString(rng, 32),
          specversion: "1.0"
        }
      }),
      run: input => {
        const { sql, event } = /** @type {any} */ (input);
        let filter;
        try {
          filter = new ce.SqlFilterImplementation({ sql });
        } catch (err) {
          assert.ok(err instanceof Error);
          return;
        }
        try {
          const res = filter.match(event);
          assert.strictEqual(typeof res, "boolean", "CESQL match must return a boolean");
        } catch (err) {
          assert.ok(err instanceof Error);
        }
        assertNoPrototypePollution();
      }
    },
    {
      name: "workout",
      description: "Workout Redactor linear-time execution and crash freedom on hostile objects/strings",
      watchPaths: ["packages/workout/"],
      maxMsPerInput: 500,
      generate: rng => ({
        text: fuzzString(rng, 512),
        obj: fuzzJson(rng, 5)
      }),
      run: input => {
        const { text, obj } = /** @type {any} */ (input);
        const r1 = redactor.redactString(text);
        assert.strictEqual(typeof r1, "string");
        redactor.redact(obj);
        assertNoPrototypePollution();
      }
    },
    {
      name: "core-sanitize",
      description: "Core sanitizeInput prototype-pollution immunity and depth-limit enforcement",
      watchPaths: [
        "packages/core/src/contexts/sanitize.ts",
        "packages/core/src/contexts/markdownbudget.ts",
        "packages/core/src/contexts/clock.ts"
      ],
      maxMsPerInput: 500,
      generate: rng => fuzzJson(rng, 8),
      run: async input => {
        try {
          const cleaned = await core.sanitizeInput(input);
          if (cleaned && typeof cleaned === "object") {
            const stack = [cleaned];
            while (stack.length) {
              const cur = stack.pop();
              if (!cur || typeof cur !== "object") continue;
              assert.ok(!Object.prototype.hasOwnProperty.call(cur, "__proto__"), "Sanitized output retained __proto__");
              assert.ok(
                !Object.prototype.hasOwnProperty.call(cur, "constructor"),
                "Sanitized output retained constructor"
              );
              assert.ok(!Object.prototype.hasOwnProperty.call(cur, "prototype"), "Sanitized output retained prototype");
              for (const v of Object.values(cur)) {
                if (v && typeof v === "object") stack.push(v);
              }
            }
          }
        } catch (err) {
          assert.ok(err instanceof Error);
        }
        assertNoPrototypePollution();
      }
    },
    {
      name: "core-http",
      description: "HttpContext parsing and CorsOriginFilter null/spoofed origin rejection",
      watchPaths: [
        "packages/core/src/contexts/httpcontext.ts",
        "packages/core/src/rest/originfilter.ts",
        "packages/core/src/services/forwarded.ts"
      ],
      maxMsPerInput: 500,
      generate: rng => ({
        host: fuzzString(rng, 80),
        uri: "/" + fuzzString(rng, 160),
        origin: rng.bool(0.2) ? "null" : fuzzString(rng, 120),
        xff: fuzzString(rng, 120)
      }),
      run: async input => {
        const { host, uri, origin, xff } = /** @type {any} */ (input);
        const http = new core.HttpContext(host, "GET", uri, "https", 443, {
          host,
          origin,
          "x-forwarded-for": xff
        });
        http.getClientIp();
        http.getRelativeUri();
        const allowed = await originFilter.checkRequest({ getHttpContext: () => http });
        if (origin === "null") {
          assert.strictEqual(allowed, false, "Origin: null must never be accepted");
        }
        if (allowed) {
          const parsed = new URL(origin);
          assert.strictEqual(parsed.protocol, "https:");
          assert.ok(
            parsed.hostname === "app.example.com" || parsed.hostname.endsWith(".preview.example.com"),
            `Unexpected origin accepted: ${origin}`
          );
        }
      }
    },
    {
      name: "saferegexp",
      description: "Utils SafeRegExp linear-time NFA evaluation and ReDoS immunity",
      watchPaths: ["packages/utils/src/saferegexp.ts"],
      maxMsPerInput: 500,
      generate: rng => ({
        pattern: rng.bool(0.3) ? "(" + "a+".repeat(rng.int(1, 5)) + ")+$" : fuzzString(rng, 128),
        candidate: rng.bool(0.5) ? "a".repeat(rng.int(10, 400)) + "!" : fuzzString(rng, 256)
      }),
      run: input => {
        const { pattern, candidate } = /** @type {any} */ (input);
        let rx;
        try {
          rx = new utils.SafeRegExp(pattern, { maxLength: 512 });
        } catch (err) {
          assert.ok(err instanceof Error);
          return;
        }
        try {
          const matched = rx.test(candidate);
          assert.strictEqual(typeof matched, "boolean");
        } catch (err) {
          assert.ok(err instanceof utils.SafeRegExpBudgetError, `Unexpected error of a test: ${err}`);
        }
      }
    },
    {
      name: "hawk",
      description: "Hawk compileKeyPattern / useKeyPattern linear-time origin & permission matching",
      watchPaths: ["packages/hawk/"],
      maxMsPerInput: 500,
      generate: rng => ({
        pattern: fuzzString(rng, 128),
        candidate: rng.bool(0.5) ? "https://" + "a".repeat(rng.int(10, 200)) + ".example.com" : fuzzString(rng, 256)
      }),
      run: input => {
        const { pattern, candidate } = /** @type {any} */ (input);
        for (const origin of [false, true]) {
          if (hawk.useKeyPattern(pattern, origin)) {
            assert.strictEqual(typeof hawk.matchesKeyPattern(pattern, candidate, origin), "boolean");
          }
        }
        try {
          hawk.compileKeyPattern(pattern);
        } catch (err) {
          assert.ok(err instanceof Error);
        }
      }
    },
    {
      name: "graphql",
      description: "GraphQL document depth/alias/fragment-cycle/size limit analyzer",
      watchPaths: ["packages/graphql/"],
      maxMsPerInput: 500,
      generate: rng => ({
        query: fuzzGraphQL(rng),
        variables: fuzzJson(rng, 5)
      }),
      run: input => {
        const { query, variables } = /** @type {any} */ (input);
        gqlLimits.exceedsSize(variables, 4096);
        let doc;
        try {
          doc = graphql.parse(query, { maxTokens: 500 });
        } catch {
          return;
        }
        const errors = gqlLimits.documentLimitErrors(doc, {
          depth: 8,
          aliases: 20,
          fields: 100,
          operations: 5
        });
        assert.ok(Array.isArray(errors));
        // Deeply nested (>8) or alias-flooded (>20) queries must always be rejected
        const nesting = (query.match(/a \{ /g) || []).length;
        const aliasCount = (query.match(/a\d+: node/g) || []).length;
        if (nesting > 8 || aliasCount > 20) {
          assert.ok(errors.length > 0, `Expected limit error for nesting=${nesting}, aliases=${aliasCount}`);
        }
      }
    }
  ];
}

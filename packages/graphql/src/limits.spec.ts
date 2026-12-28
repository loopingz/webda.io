import { describe, it, vi } from "vitest";
import * as assert from "assert";
import { HttpContext, MemoryRepository, OwnerModel, registerRepository, User, WebdaError } from "@webda/core";
import * as WebdaQL from "@webda/ql";
import { useWorkerOutput } from "@webda/workout";
import {
  GraphQLInt,
  GraphQLList,
  GraphQLObjectType,
  GraphQLScalarType,
  GraphQLSchema,
  GraphQLString,
  GraphQLUnionType,
  Kind,
  getIntrospectionQuery,
  graphql,
  parse
} from "graphql";
import { GraphQLParameters, GraphQLService } from "./graphql.service.js";
import {
  ASSUMED_LIST_SIZE,
  DEFAULT_LIMITS,
  type GraphQLLimits,
  documentLimitErrors,
  estimateCost,
  exceedsSize,
  prepareRequest
} from "./limits.js";

/** What an internal failure may hold and no client may read */
const INTERNAL = "connect ECONNREFUSED 10.1.2.3:5432 (user=app) at /srv/app/lib/store.js:42";

/** Calls of the resolvers, by field */
const calls: Record<string, number> = {};

/**
 * Count a call of a resolver
 * @param name - the field
 */
function called(name: string): void {
  calls[name] = (calls[name] ?? 0) + 1;
}

/**
 * A schema shaped like the generated one: lists behind a `query` argument, a relation, a plain list, a union
 * @returns the schema
 */
function schema(): GraphQLSchema {
  const tag = new GraphQLObjectType({ name: "Tag", fields: { label: { type: GraphQLString } } });
  const comment = new GraphQLObjectType({ name: "Comment", fields: { text: { type: GraphQLString } } });
  const comments = new GraphQLObjectType({
    name: "CommentQueryResult",
    fields: { results: { type: new GraphQLList(comment) } }
  });
  const post = new GraphQLObjectType({
    name: "Post",
    fields: {
      title: { type: GraphQLString },
      tags: { type: new GraphQLList(tag) },
      comments: { type: comments, args: { query: { type: GraphQLString } } }
    }
  });
  const posts = new GraphQLObjectType({
    name: "PostQueryResult",
    fields: { results: { type: new GraphQLList(post) }, continuationToken: { type: GraphQLString } }
  });
  const any = new GraphQLUnionType({ name: "Anything", types: [post, tag], resolveType: () => "Tag" });
  const odd = new GraphQLScalarType({
    name: "Odd",
    parseValue: value => {
      if (Number(value) % 2 === 0) throw new TypeError("Odd expects an odd number");
      return value;
    }
  });
  return new GraphQLSchema({
    query: new GraphQLObjectType({
      name: "Query",
      fields: {
        Posts: {
          type: posts,
          args: { query: { type: GraphQLString } },
          resolve: () => (called("Posts"), { results: [{ title: "one" }] })
        },
        hello: { type: GraphQLString, resolve: () => (called("hello"), "world") },
        big: { type: GraphQLString, resolve: () => "x".repeat(5000) },
        thing: { type: any, resolve: () => ({ label: "a" }) },
        odd: { type: GraphQLString, args: { value: { type: odd } }, resolve: () => "odd" },
        internal: {
          type: GraphQLString,
          resolve: () => {
            throw new Error(INTERNAL);
          }
        },
        refused: {
          type: GraphQLString,
          resolve: () => {
            throw new WebdaError.BadRequest("The value is refused");
          }
        }
      }
    }),
    mutation: new GraphQLObjectType({
      name: "Mutation",
      fields: { touch: { type: GraphQLInt, resolve: () => (called("touch"), 1) } }
    }),
    subscription: new GraphQLObjectType({
      name: "Subscription",
      fields: {
        ticks: {
          type: GraphQLString,
          args: { fail: { type: GraphQLString } },
          subscribe: async function* ticks(_source, args) {
            yield { ticks: "one" };
            if (args.fail === "throw") throw new Error(INTERNAL);
            yield { ticks: "x".repeat(5000) };
          }
        }
      }
    })
  });
}

/**
 * The limits of a test
 * @param limits - the limits to change
 * @returns the default limits with these
 */
function limitsWith(limits: Partial<GraphQLLimits> = {}): GraphQLLimits {
  return { ...DEFAULT_LIMITS, ...limits };
}

/**
 * A service double serving the test schema
 * @param parameters - parameters to set over the defaults
 * @returns the service and what it logged
 */
function service(parameters: Partial<GraphQLParameters> = {}): { svc: GraphQLService; logs: any[][] } {
  const svc: GraphQLService = Object.create(GraphQLService.prototype);
  const logs: any[][] = [];
  (svc as any).log = (...args: any[]) => logs.push(args);
  (svc as any).parameters = Object.assign(new GraphQLParameters().load({}), { introspection: false }, parameters);
  svc.schema = schema();
  (svc as any).createHandlers();
  return { svc, logs };
}

/**
 * Send a request to the HTTP handler of a service
 * @param svc - the service
 * @param body - the body of the request
 * @returns the answer
 */
async function post(svc: GraphQLService, body: any): Promise<any> {
  const [text] = await svc.handler!({
    url: "/graphql",
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
    raw: undefined,
    context: {}
  });
  return JSON.parse(text as string);
}

/**
 * Run one operation on a WebSocket of a service
 * @param svc - the service
 * @param payload - the payload of the `subscribe` message
 * @returns the messages the server sent for it
 */
async function socket(svc: GraphQLService, payload: any): Promise<any[]> {
  const sent: any[] = [];
  let receive: (data: string) => Promise<void>;
  const closed = svc.wsHandler.opened(
    {
      protocol: "graphql-transport-ws",
      send: async data => {
        sent.push(JSON.parse(data));
      },
      close: (code, reason) => {
        sent.push({ type: "close", code, reason });
      },
      onMessage: cb => {
        receive = cb;
      }
    },
    <any>{}
  );
  await receive!(JSON.stringify({ type: "connection_init" }));
  await receive!(JSON.stringify({ type: "subscribe", id: "1", payload }));
  await closed(1000, "done");
  return sent.slice(1);
}

/**
 * A query selecting the same field under many aliases
 * @param count - the number of aliases
 * @param field - the field
 * @returns the query
 */
function aliased(count: number, field: string = "hello"): string {
  return `{ ${Array.from({ length: count }, (_, i) => `a${i}: ${field}`).join(" ")} }`;
}

describe("GraphQL request limits", () => {
  it("refuses a request over a limit before it runs, over HTTP and over a WebSocket", async () => {
    const { svc } = service();
    const refused: [string, any, RegExp][] = [
      ["aliases", { query: aliased(101) }, /more aliases than the limit of 100/],
      ["aliased mutation", { query: `mutation ${aliased(101, "touch")}` }, /more aliases than the limit of 100/],
      ["fields", { query: `{ ${"hello ".repeat(1001)} }` }, /more fields than the limit of 1000/],
      ["depth", { query: `{ ${"a { ".repeat(20)} b ${"} ".repeat(20)} }` }, /nested deeper than the limit of 20/],
      [
        "operations",
        { query: Array.from({ length: 11 }, (_, i) => `query q${i} { hello }`).join(" "), operationName: "q0" },
        /defines 11 operations: the limit is 10/
      ],
      ["size", { query: `{ hello ${"#".repeat(100_000)}\n }` }, /longer than the limit of 100000 characters/],
      [
        "cost",
        { query: `{ Posts { results { ${Array.from({ length: 101 }, (_, i) => `t${i}: title`).join(" ")} } } }` },
        /more aliases/
      ],
      [
        "cost of a page",
        { query: `{ Posts { results { tags { label } more: tags { label } ${"title ".repeat(80)} } } }` },
        /may return more values than the limit of 100000/
      ],
      ["introspection", { query: "{ __schema { types { name } } }" }, /introspection has been disabled/],
      ["introspection of a type", { query: `{ __type(name: "Post") { name } }` }, /introspection has been disabled/]
    ];
    for (const key of Object.keys(calls)) delete calls[key];
    for (const [name, body, message] of refused) {
      const answer = await post(svc, body);
      assert.strictEqual(answer.data, undefined, name);
      assert.match(answer.errors[0].message, message, name);
      const messages = await socket(svc, body);
      assert.deepStrictEqual(
        messages.map(m => m.type),
        ["error"],
        name
      );
      assert.match(messages[0].payload[0].message, message, name);
    }
    assert.deepStrictEqual(calls, {}, "no resolver ran");
    // The same requests within the limits run
    assert.deepStrictEqual((await post(svc, { query: aliased(100) })).data.a99, "world");
    assert.deepStrictEqual((await post(svc, { query: `{ Posts(query: "LIMIT 10") { results { title } } }` })).data, {
      Posts: { results: [{ title: "one" }] }
    });
    assert.deepStrictEqual(
      (await socket(svc, { query: "{ hello }" })).map(m => m.type),
      ["next", "complete"]
    );
  });

  it("counts a list with the page size of its query", () => {
    const s = schema();
    const cost = (query: string, variables?: any, relationPage?: number) =>
      estimateCost(s, parse(query), variables, { relationPage });
    // Posts + results + one title per item
    assert.strictEqual(cost(`{ Posts(query: "LIMIT 5") { results { title } } }`), 2 + 5);
    assert.strictEqual(cost(`{ Posts { results { title } } }`), 2 + 1000);
    assert.strictEqual(cost(`{ Posts(query: null) { results { title } } }`), 2 + 1000);
    assert.strictEqual(cost(`{ Posts(query: "LIMIT 5000") { results { title } } }`), 2 + 1 + 1000);
    assert.strictEqual(cost(`{ Posts(query: "title = ") { results { title } } }`), 2 + 1000);
    // A variable is read from the request; unknown, it is the largest page
    const withVariable = `query ($q: String) { Posts(query: $q) { results { title } } }`;
    assert.strictEqual(cost(withVariable, { q: "title = 'a' LIMIT 3" }), 2 + 1 + 3);
    assert.strictEqual(cost(withVariable, {}), 2 + 1000);
    assert.strictEqual(cost(withVariable), 2 + 1000);
    assert.strictEqual(cost(withVariable, "not an object"), 2 + 1000);
    // Any other list
    assert.strictEqual(
      cost(`{ Posts(query: "LIMIT 2") { results { tags { label } } } }`),
      2 + 2 * (1 + ASSUMED_LIST_SIZE)
    );
    // The query of a relation: its own page, or what the service lets a relation return
    const nested = `{ Posts(query: "LIMIT 2") { results { comments(query: "LIMIT 50") { results { text } } } } }`;
    assert.strictEqual(cost(nested), 2 + 2 * (2 + 50));
    assert.strictEqual(cost(nested, undefined, 10), 2 + 2 * (2 + 10));
    // Fragments and inline fragments count where they are spread
    assert.strictEqual(
      cost(`{ Posts(query: "LIMIT 4") { ...page } } fragment page on PostQueryResult { results { ...post } }
        fragment post on Post { title ... { title } ... on Post { title } }`),
      2 + 4 * 3
    );
    assert.strictEqual(cost(`{ thing { __typename ... on Tag { label } } hello }`), 4);
    // Introspection, a mutation, all the operations of a document
    assert.strictEqual(cost(`{ __schema { types { name } } __type(name: "Post") { name } }`), 2 + 10 + 2);
    assert.strictEqual(cost(`mutation { touch }`), 1);
    assert.strictEqual(cost(`query a { hello } query b { hello big } fragment unused on Query { hello }`), 3);
    // What the validation refuses counts for nothing instead of looping
    assert.strictEqual(cost(`{ ...loop } fragment loop on Query { hello ...loop ...missing }`), 1);
    assert.strictEqual(cost(`{ unknown { hello } }`), 1);
  });

  it("bounds the work of the estimate, whatever the document", () => {
    const s = schema();
    const parsed = vi.spyOn(WebdaQL.QueryValidator.prototype, "getLimit");
    const selected = vi.spyOn(s, "getType");
    const limits = limitsWith({ aliases: 1000 });
    const prepare = (query: string, variables?: any, more: Partial<GraphQLLimits> = {}) => {
      parsed.mockClear();
      selected.mockClear();
      const res = prepareRequest(s, { query, variables }, { limits: { ...limits, ...more }, introspection: true });
      return Array.isArray(res) ? res[0].message : "accepted";
    };
    const posts = (count: number, argument: (i: number) => string) =>
      Array.from({ length: count }, (_, i) => `p${i}: Posts(query: ${argument(i)}) { continuationToken }`).join(" ");
    try {
      // One value is read once, wherever it comes from
      const text = "title = 'abc' LIMIT 3";
      assert.strictEqual(prepare(`query ($q: String) { ${posts(300, () => "$q")} }`, { q: text }), "accepted");
      assert.strictEqual(parsed.mock.calls.length, 1);
      assert.strictEqual(prepare(`{ ${posts(300, i => `"${text}${i % 2}"`)} }`), "accepted");
      assert.strictEqual(parsed.mock.calls.length, 2);
      // A long value is refused unread: a literal, a variable, the default of a variable
      const long = "a".repeat(10_001);
      const tooLong = "A `query` argument is longer than the limit of 10000 characters";
      assert.strictEqual(prepare(`{ ${posts(1, () => `"${long}"`)} }`), tooLong);
      assert.strictEqual(prepare(`query ($q: String) { ${posts(1, () => "$q")} }`, { q: long }), tooLong);
      assert.strictEqual(prepare(`query ($q: String = "${long}") { ${posts(1, () => "$q")} }`), tooLong);
      assert.strictEqual(parsed.mock.calls.length, 0);
      // All the filters share one budget of characters, wherever they are used
      const variables = Object.fromEntries(
        Array.from({ length: 400 }, (_, i) => [`v${i}`, `title = '${"a".repeat(9000)}${i}'`])
      );
      const names = Object.keys(variables);
      const many = `query (${names.map(n => `$${n}: String`).join(" ")}) { ${posts(400, i => `$${names[i]}`)} }`;
      const tooMany = "The `query` arguments are longer than the limit of 100000 characters in total";
      assert.strictEqual(prepare(many, variables), tooMany);
      assert.strictEqual(parsed.mock.calls.length, 11);
      // Ten operations have no more than one: 5 MB of variables, of which 11 values are read
      const large = Object.fromEntries(names.slice(0, 250).map(n => [n, `${variables[n]} ${" ".repeat(10)}`]));
      const operations = Array.from(
        { length: 10 },
        (_, o) => `query o${o}(${names.slice(o * 25, o * 25 + 25).map(n => `$${n}: String`)}) {
          ${posts(25, i => `$${names[o * 25 + i]}`)} }`
      ).join(" ");
      assert.strictEqual(prepare(operations, large), tooMany);
      assert.strictEqual(parsed.mock.calls.length, 11);
      const spreads = Array.from({ length: 10 }, (_, o) => `query o${o}($v0: String) { ...f ...f }`).join(" ");
      const fragment = "fragment f on Query { Posts(query: $v0) { continuationToken } }";
      assert.strictEqual(prepare(`${spreads} ${fragment}`, variables), tooMany);
      assert.strictEqual(parsed.mock.calls.length, 1);
      // The length counts in the cost too, once per object it is read for
      const nested = `query ($q: String) { Posts { results { comments(query: $q) { continuationToken: __typename } } } }`;
      assert.match(prepare(nested, { q: variables.v0 }), /may return more values than the limit of 100000/);
      // What selects no field counts as work too
      const chain = `${"... on Query { ".repeat(50)} hello ${"} ".repeat(50)}`;
      const spread = `{ ${"...chain ".repeat(900)} } fragment chain on Query { ${chain} }`;
      assert.match(prepare(spread, undefined, { cost: 5000 }), /may return more values than the limit of 5000/);
      const estimated = selected.mock.calls.length;
      assert.strictEqual(prepare(spread), "accepted");
      assert.ok(selected.mock.calls.length > estimated + 30_000, "the estimate stopped at its budget");
    } finally {
      parsed.mockRestore();
      selected.mockRestore();
    }
  });

  it("refuses a document nested beyond the call stack", () => {
    for (const depth of [500, 1000, 2000, 3000, 5000, 6500]) {
      const query = `{ ${"...{".repeat(depth)} hello ${"}".repeat(depth)} }`;
      const res = prepareRequest(schema(), { query }, { limits: DEFAULT_LIMITS, introspection: true });
      if (Array.isArray(res)) assert.match(res[0].message, /nested deeper than the limit of 20/);
    }
  });

  it("refuses a filter nested beyond the call stack", () => {
    const parsed = vi.spyOn(WebdaQL.QueryValidator.prototype, "getLimit").mockImplementation(() => {
      throw new RangeError("Maximum call stack size exceeded");
    });
    try {
      const res = prepareRequest(
        schema(),
        { query: `{ Posts(query: "((a = 1))") { continuationToken } }` },
        {
          limits: DEFAULT_LIMITS,
          introspection: true
        }
      );
      assert.strictEqual((res as any)[0].message, "A `query` argument is nested too deep");
    } finally {
      parsed.mockRestore();
    }
  });

  it("refuses a body over the limit without parsing it", async () => {
    const { svc } = service({ limits: limitsWith({ requestSize: 1000 }) });
    const given: unknown[] = [];
    const read = (text: string, headers: Record<string, string> = {}) =>
      (svc as any).readRequest({
        getHttpContext: () => new HttpContext("localhost", "POST", "/graphql", "http", 80, headers),
        getRawInputAsString: async (...args: unknown[]) => {
          given.push(args);
          return text;
        }
      });
    assert.deepStrictEqual(await read(`{"query":"{ hello }"}`), { query: "{ hello }" });
    // The limit of the server still applies: it is not replaced by this one
    assert.deepStrictEqual(given.splice(0), [[]]);
    // Announced too large: not even read
    await assert.rejects(
      () => read("{}", { "content-length": "1001" }),
      (err: any) => err.getResponseCode() === 413
    );
    assert.deepStrictEqual(given, []);
    const parse = vi.spyOn(JSON, "parse");
    try {
      // Bytes, not characters
      await assert.rejects(
        () => read(`{"query":"${"é".repeat(600)}"}`),
        (err: any) => err.getResponseCode() === 413
      );
      assert.strictEqual(parse.mock.calls.length, 0);
    } finally {
      parse.mockRestore();
    }
    // A body holds one request: a list of them is not executed
    assert.match((await post(service().svc, [{ query: "{ hello }" }, { query: "{ hello }" }])).errors[0].message, /./);
  });

  it("reads the default of a variable", () => {
    const query = `query ($q: String = "LIMIT 5") { Posts(query: $q) { results { title } } }`;
    const cost = (variables?: any) => estimateCost(schema(), parse(query), variables);
    assert.strictEqual(cost(), 2 + 5);
    assert.strictEqual(cost({ q: "LIMIT 7" }), 2 + 7);
    assert.strictEqual(cost({ q: null }), 2 + 1000);
  });

  it("measures a document with its fragments expanded", () => {
    const errors = (query: string, limits: Partial<GraphQLLimits>) =>
      documentLimitErrors(parse(query), limitsWith(limits)).map(e => e.message);
    const spread = `{ ...f ...f ... { ...f } } fragment f on Query { a: hello b: hello }`;
    // 6 fields where spread, 2 more as written in the fragment
    assert.deepStrictEqual(errors(spread, { fields: 8, aliases: 8 }), []);
    assert.deepStrictEqual(errors(spread, { fields: 7 }), ["The query selects more fields than the limit of 7"]);
    assert.deepStrictEqual(errors(spread, { aliases: 7 }), ["The query uses more aliases than the limit of 7"]);
    // A fragment nobody spreads is validated all the same
    assert.strictEqual(errors(`{ hello } fragment f on Query { ${"hello ".repeat(20)} }`, { fields: 20 }).length, 1);
    // A cycle and an unknown fragment are left to the validation
    assert.deepStrictEqual(errors(`{ ...f ...g } fragment f on Query { hello ...f }`, { fields: 3 }), []);
    assert.deepStrictEqual(errors(`{ a { ...f } } fragment f on A { b { c } }`, { depth: 3 }), []);
    assert.deepStrictEqual(errors(`{ a { ...f } } fragment f on A { b { c } }`, { depth: 2 }), [
      "The query is nested deeper than the limit of 2"
    ]);
    // Deeper than the walk itself can follow
    const leaf: any = { kind: Kind.SELECTION_SET, selections: [] };
    let set = leaf;
    for (let i = 0; i < 200_000; i++) {
      set = { kind: Kind.SELECTION_SET, selections: [{ kind: Kind.FIELD, name: { value: "a" }, selectionSet: set }] };
    }
    const deep: any = {
      kind: Kind.DOCUMENT,
      definitions: [{ kind: Kind.OPERATION_DEFINITION, selectionSet: set }, { kind: Kind.SCHEMA_DEFINITION }]
    };
    assert.deepStrictEqual(
      documentLimitErrors(deep, limitsWith()).map(e => e.message),
      ["The query is nested deeper than the limit of 20"]
    );
  });

  it("prepares a request", () => {
    const s = schema();
    const options = { limits: limitsWith({ querySize: 10_000_000 }), introspection: true };
    const prepared: any = prepareRequest(s, { query: "query q { hello }", operationName: "q", variables: {} }, options);
    assert.strictEqual(prepared.operationName, "q");
    assert.deepStrictEqual(prepared.variableValues, {});
    assert.strictEqual(prepared.hideSuggestions, false);
    const anonymous: any = prepareRequest(s, { query: "{ hello }", operationName: 12, variables: null }, options);
    assert.strictEqual(anonymous.operationName, undefined);
    assert.strictEqual(anonymous.variableValues, undefined);
    const messages = (request: any, introspection = true) =>
      (prepareRequest(s, request, { ...options, introspection }) as any[]).map(e => e.message);
    assert.deepStrictEqual(messages({}), ["Missing query"]);
    assert.match(messages({ query: "{ hello" })[0], /Syntax Error/);
    assert.deepStrictEqual(messages({ query: "{a".repeat(200_000) }), [
      "The query is nested deeper than the limit of 20"
    ]);
    // The names of the schema are only suggested to who may introspect it
    assert.match(messages({ query: "{ helo }" })[0], /Did you mean "hello"/);
    assert.deepStrictEqual(messages({ query: "{ helo }" }, false), ['Cannot query field "helo" on type "Query".']);
    // The query every introspection client sends fits in the default limits
    assert.ok(
      !Array.isArray(prepareRequest(s, { query: getIntrospectionQuery() }, { ...options, limits: limitsWith() }))
    );
  });

  it("tells a value larger than a size without serializing it", () => {
    const value = { a: "é".repeat(10), b: [1, true, null, { c: new Date(0) }] };
    const size = Buffer.byteLength(JSON.stringify(value));
    assert.strictEqual(exceedsSize(value, size + 10), false);
    assert.strictEqual(exceedsSize(value, size - 30), true);
    assert.strictEqual(exceedsSize(["x".repeat(100), "never read"], 50), true);
    assert.strictEqual(exceedsSize({ a: "x".repeat(100), b: "never read" }, 50), true);
    assert.strictEqual(exceedsSize({ toJSON: () => "x".repeat(100) }, 50), true);
    assert.strictEqual(exceedsSize("short", 50), false);
  });
});

describe("GraphQL responses", () => {
  it("answers an error larger than the response limit", async () => {
    const { svc } = service({ limits: limitsWith({ responseSize: 2000 }) });
    const answer = await post(svc, { query: "{ big }" });
    assert.deepStrictEqual(answer, {
      errors: [
        {
          message: "The response is larger than the limit of 2000 bytes",
          extensions: { code: "RESPONSE_TOO_LARGE" }
        }
      ]
    });
    assert.deepStrictEqual((await socket(svc, { query: "{ big }" }))[0].payload, answer);
    // Each event of a subscription is a response
    const events = await socket(svc, { query: "subscription { ticks }" });
    assert.deepStrictEqual(
      events.map(m => m.type),
      ["next", "next", "complete"]
    );
    assert.deepStrictEqual(events[0].payload, { data: { ticks: "one" } });
    assert.deepStrictEqual(events[1].payload, answer);
  });

  it("keeps the message of an internal error on the server", async () => {
    const { svc } = service();
    const logged: any[][] = [];
    const listener = (msg: any) => {
      if (msg.type === "log") logged.push(msg.log.args);
    };
    useWorkerOutput().on("message", listener);
    try {
      for (const run of [
        () => post(svc, { query: "{ internal hello }" }),
        async () => (await socket(svc, { query: "{ internal hello }" }))[0].payload
      ]) {
        const answer = await run();
        assert.deepStrictEqual(answer.data, { internal: null, hello: "world" });
        assert.strictEqual(JSON.stringify(answer).includes("ECONNREFUSED"), false);
        const [error] = answer.errors;
        assert.strictEqual(error.message, "Internal server error");
        assert.strictEqual(error.extensions.code, "INTERNAL_SERVER_ERROR");
        assert.deepStrictEqual(error.path, ["internal"]);
        // The id sent to the client finds the error in the log
        const entry = logged.find(args => String(args[0]).includes(error.extensions.id));
        assert.ok(entry, "logged with its id");
        assert.strictEqual(entry[1].message, INTERNAL);
      }
      // An error thrown while a subscription runs
      const events = await socket(svc, { query: `subscription { ticks(fail: "throw") }` });
      assert.deepStrictEqual(
        events.map(m => m.type),
        ["next", "error"]
      );
      assert.strictEqual(events[1].payload[0].message, "Internal server error");
      assert.strictEqual(JSON.stringify(events).includes("ECONNREFUSED"), false);
    } finally {
      useWorkerOutput().removeListener("message", listener);
    }
    // What the framework marks as an answer to the client is kept, as over REST
    const refused = await post(svc, { query: "{ refused }" });
    assert.strictEqual(refused.errors[0].message, "The value is refused");
    assert.strictEqual(refused.errors[0].extensions.code, "BAD_USER_INPUT");
    // What GraphQL says of the request is kept: validation, and an input its scalar refuses
    assert.match((await post(svc, { query: "{ nope }" })).errors[0].message, /Cannot query field "nope"/);
    const coerced = await post(svc, { query: "query ($v: Odd) { odd(value: $v) }", variables: { v: 2 } });
    assert.match(coerced.errors[0].message, /Odd expects an odd number/);
    const literal = await post(svc, { query: "{ odd(value: 2) }" });
    assert.match(literal.errors[0].message, /Odd expects an odd number/);
  });

  it("hides the error of a query, its total and a relation", async () => {
    /** Rows whose store fails */
    class Row extends OwnerModel {
      static Metadata: any = {
        ...OwnerModel.Metadata,
        Schemas: { Output: { properties: { uuid: { type: "string" } } } }
      };
    }
    Row.registerSerializer();
    registerRepository(User as any, new MemoryRepository(User as any, ["uuid"]) as any);
    const repository: any = new MemoryRepository(Row, ["uuid"]);
    registerRepository(Row, repository);
    const svc: GraphQLService = Object.create(GraphQLService.prototype);
    (svc as any).log = () => {};
    (svc as any).countOperation = () => {};
    (svc as any).modelsMap = {};
    const result = svc.getGraphQLQueryResult(
      new GraphQLObjectType({ name: "Row", fields: { uuid: { type: GraphQLString } } })
    );
    const s = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: "Query",
        fields: {
          Rows: {
            type: result,
            args: { query: { type: GraphQLString, defaultValue: "" } },
            resolve: (_, args, context) => svc.queryModel(Row, args.query, context)
          },
          Related: {
            type: result,
            args: { query: { type: GraphQLString, defaultValue: "" } },
            resolve: (_, args, context) => svc.queryRelated({ getQuery: q => q }, Row, args.query, context)
          }
        }
      })
    });
    const run = async (source: string) => {
      const res: any = await graphql({ schema: s, source, contextValue: { getCurrentUserId: () => "alice" } });
      return res.errors.map((e: any) => [e.message, e.extensions.code]);
    };
    const fail = () => Promise.reject(new Error(INTERNAL));
    const count = (Row as any).count;
    (Row as any).count = fail;
    try {
      assert.deepStrictEqual(await run("{ Rows { total { value } } }"), [
        ["Internal server error", "INTERNAL_SERVER_ERROR"]
      ]);
    } finally {
      (Row as any).count = count;
    }
    repository.query = fail;
    assert.deepStrictEqual(await run("{ Rows { results { uuid } } }"), [
      ["Internal server error", "INTERNAL_SERVER_ERROR"]
    ]);
    assert.deepStrictEqual(await run("{ Related { results { uuid } } }"), [
      ["Internal server error", "INTERNAL_SERVER_ERROR"]
    ]);
  });
});

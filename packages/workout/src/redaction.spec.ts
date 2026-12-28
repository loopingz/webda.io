import { describe, it, expect, afterEach, vi } from "vitest";
import { inspect } from "util";
import {
  escapeControlCharacters,
  hasControlCharacters,
  isUnsafePattern,
  luhn,
  Redactor,
  toRedactor,
  useRedactor
} from "./redaction.js";
import { useLogWithContext, useWorkerOutput, WorkerLog, WorkerMessage, WorkerOutput } from "./core.js";
import { MemoryLogger } from "./loggers/memory.js";
import { ConsoleLogger, formatLogArgument } from "./loggers/console.js";

const CARD = "4111 1111 1111 1111";
const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc_DEF-123";

describe("Redactor strings", () => {
  const redactor = new Redactor();

  it("leaves ordinary strings alone", () => {
    for (const text of [
      "short",
      "Request completed in 12ms",
      "GET /api/users/42 200",
      "order 1234567890123456 at 1766822400000",
      "Basic authentication required, Bearer token missing",
      "version=1.2.3 and a: 'b'",
      "ASIA and AKIA and AIza are not keys, gh_ either, xox- neither, k_live_ too",
      "eyJ.not.a.token and https://example.com/a@b",
      "-----BEGIN CERTIFICATE-----",
      "déjà vu, naïve café"
    ]) {
      expect(redactor.redactString(text)).toBe(text);
    }
  });

  it("finds payment card numbers that pass the Luhn check", () => {
    expect(redactor.redactString(`card ${CARD}, 4111-1111-1111-1111, 4111111111111111`)).toBe(
      "card [REDACTED:card], [REDACTED:card], [REDACTED:card]"
    );
    expect(redactor.redactString("amex 378282246310005 here")).toBe("amex [REDACTED:card] here");
    // Right check digit, but no card starts with 1 or 9
    expect(redactor.redactString("id 1234567812345670")).toBe("id 1234567812345670");
    expect(redactor.redactString("id 9234567812345672")).toBe("id 9234567812345672");
    expect(redactor.redactString("id 4111111111111112")).toBe("id 4111111111111112");
    expect(new Redactor({ keepCardLast4: true }).redactString(`card ${CARD}`)).toBe("card [REDACTED:card:1111]");
    expect(luhn("4111111111111111")).toBe(true);
    expect(luhn("4111111111111112")).toBe(false);
  });

  it("finds social security numbers in the ranges that are issued", () => {
    expect(redactor.redactString("ssn 123-45-6789 or 123 45 6789")).toBe("ssn [REDACTED:ssn] or [REDACTED:ssn]");
    for (const invalid of ["000-12-3456", "666-12-3456", "900-12-3456", "123-00-4567", "123-45-0000", "123-45 6789"]) {
      expect(redactor.redactString(`ssn ${invalid}`)).toBe(`ssn ${invalid}`);
    }
    expect(redactor.redactString("number 123456789")).toBe("number 123456789");
    const bare = new Redactor({ patterns: { ssnBare: true } });
    expect(bare.redactString("number 123456789")).toBe("number [REDACTED:ssn]");
    expect(bare.redactString("number 000456789")).toBe("number 000456789");
  });

  it("finds tokens and credentials", () => {
    expect(redactor.redactString(`token ${JWT} end`)).toBe("token [REDACTED:jwt] end");
    expect(redactor.redactString("Authorization: Bearer abc123DEF456, Basic dXNlcjpwYXNz")).toBe(
      "Authorization: Bearer [REDACTED:credential], Basic [REDACTED:credential]"
    );
    expect(redactor.redactString("postgres://user:hunter2@db.local:5432/x")).toBe(
      "postgres://user:[REDACTED:credential]@db.local:5432/x"
    );
    expect(redactor.redactString("https://example.com/a?reset_token=abc&x=1&api-key=zzz#h")).toBe(
      "https://example.com/a?reset_token=[REDACTED:secret]&x=1&api-key=[REDACTED:secret]#h"
    );
    expect(redactor.redactString("-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY----- after")).toBe(
      "[REDACTED:private-key] after"
    );
    expect(redactor.redactString("cut -----BEGIN PRIVATE KEY-----\nMIIabc")).toBe("cut [REDACTED:private-key]");
    expect(redactor.redactString("aws AKIAIOSFODNN7EXAMPLE")).toBe("aws [REDACTED:aws-key]");
    expect(redactor.redactString(`gh ghp_${"a".repeat(36)} github_pat_${"b".repeat(30)}`)).toBe(
      "gh [REDACTED:github-token] [REDACTED:github-token]"
    );
    expect(redactor.redactString("slack xoxb-1234567890-abcdef")).toBe("slack [REDACTED:slack-token]");
    expect(redactor.redactString(`stripe sk_live_${"a".repeat(24)}`)).toBe("stripe [REDACTED:stripe-key]");
    expect(redactor.redactString(`google AIza${"a".repeat(35)}`)).toBe("google [REDACTED:google-key]");
  });

  it("finds the values of sensitive keys written in a string", () => {
    expect(redactor.redactString(`body {"login":"a","password":"hun\\"ter2","n":1}`)).toBe(
      `body {"login":"a","password":"[REDACTED:secret]","n":1}`
    );
    expect(redactor.redactString("{ password: 'x y', card: '1' } secret=abc123 name=bob")).toBe(
      "{ password: '[REDACTED:secret]', card: '[REDACTED:card]' } secret=[REDACTED:secret] name=bob"
    );
  });

  it("has opt-in patterns", () => {
    const optIn = new Redactor({ patterns: { iban: true, email: true, phone: true, entropy: true } });
    expect(optIn.redactString("iban GB82 WEST 1234 5698 7654 32 x")).toBe("iban [REDACTED:iban] x");
    expect(optIn.redactString("iban GB83 WEST 1234 5698 7654 32 x")).toBe("iban GB83 WEST 1234 5698 7654 32 x");
    expect(optIn.redactString("iban GB82WEST12345 not one")).toBe("iban GB82WEST12345 not one");
    expect(optIn.redactString("mail john.doe@example.com now")).toBe("mail [REDACTED:email] now");
    expect(optIn.redactString("call +33 6 12 34 56 78 or (555) 123-4567")).toBe(
      "call [REDACTED:phone] or [REDACTED:phone]"
    );
    expect(optIn.redactString("key 9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c3d2e1f0a")).toBe("key [REDACTED:token]");
    expect(optIn.redactString(`word ${"a".repeat(40)} ${"ab1".repeat(14)}`)).toBe(
      `word ${"a".repeat(40)} ${"ab1".repeat(14)}`
    );
    expect(redactor.redactString("mail john.doe@example.com now")).toBe("mail john.doe@example.com now");
  });

  it("turns a built-in pattern off", () => {
    const noCard = new Redactor({ patterns: { card: false } });
    expect(noCard.redactString(`card ${CARD} ssn 123-45-6789`)).toBe(`card ${CARD} ssn [REDACTED:ssn]`);
  });

  it("runs custom patterns on pieces of bounded length", () => {
    const custom = new Redactor({
      patterns: { employee: "EMP-\\d{6}", badge: { pattern: "badge-[a-z]+", flags: "i", replacement: "<badge>" } },
      customPatternMaxLength: 32
    });
    expect(custom.redactString("id EMP-123456 BADGE-abc")).toBe("id [REDACTED:employee] <badge>");
    // A match across two pieces is missed: the cap is what bounds the cost
    expect(custom.redactString(`${"x".repeat(28)} EMP-123456`)).toBe(`${"x".repeat(28)} EMP-123456`);
    expect(() => new Redactor({ patterns: { bad: "(a+)+$" } })).toThrow(/unbounded/);
    expect(() => new Redactor({ patterns: { bad: "(" } })).toThrow();
  });

  it("detects patterns that can explode", () => {
    for (const unsafe of ["(a+)+", "(a*)*b", "(?:\\d+|x)*", "((a+)b)+", "(a{2,})+", "(a+){3,}"]) {
      expect(isUnsafePattern(unsafe)).toBe(true);
    }
    for (const safe of ["EMP-\\d{6}", "(ab)+", "(a+)", "[(a+)]+", "\\(a+\\)+", "(a{2,5})+", "a+b*", "(a|b)c)+"]) {
      expect(isUnsafePattern(safe)).toBe(false);
    }
  });

  it("cuts long strings", () => {
    const small = new Redactor({ maxStringLength: 20 });
    expect(small.redactString("x".repeat(30))).toBe(`${"x".repeat(20)}… [10 more characters]`);
  });

  it("reads hostile strings once", () => {
    const hostile: string[] = [
      "1".repeat(4e5),
      "1 ".repeat(2e5),
      "-eyJ".repeat(1e5),
      "eyJ".repeat(1e5),
      "Bearer ".repeat(5e4),
      "Basic " + " ".repeat(4e5),
      "a://".repeat(1e5),
      "a.".repeat(2e5),
      "a=".repeat(2e5),
      '"a":"'.repeat(8e4),
      "a:'".repeat(1e5),
      'a:"' + "\\".repeat(4e5),
      "-----BEGIN PRIVATE KEY-----".repeat(15000),
      "AKIA".repeat(1e5),
      "ghp_".repeat(1e5),
      "a@".repeat(2e5),
      "+1".repeat(2e5),
      "GB12".repeat(1e5),
      "123-45-".repeat(6e4),
      " ".repeat(4e5)
    ];
    const all = new Redactor({
      maxStringLength: 1e6,
      patterns: { ssnBare: true, entropy: true, iban: true, email: true, phone: true }
    });
    const start = process.hrtime.bigint();
    for (const text of hostile) {
      all.redactString(text);
    }
    // A quadratic pattern needs minutes for one of these, a linear one milliseconds
    expect(Number(process.hrtime.bigint() - start) / 1e9).toBeLessThan(30);
  });

  it("can be turned off", () => {
    const off = toRedactor(false);
    expect(off.enabled).toBe(false);
    expect(off.redactString(`card ${CARD}`)).toBe(`card ${CARD}`);
    const args = [{ password: "x" }];
    expect(off.redactArgs(args)).toBe(args);
    expect(toRedactor(redactor)).toBe(redactor);
  });
});

describe("Redactor keys", () => {
  it("recognises sensitive keys without case or separators", () => {
    const redactor = new Redactor({ keys: ["Employee-Id"], allowKeys: ["session"] });
    for (const key of [
      "password",
      "PASSWD",
      "client_secret",
      "access_token",
      "refreshToken",
      "Authorization",
      "Set-Cookie",
      "x-api-key",
      "api key",
      "private.key",
      "X-Amz-Signature",
      "employee_id"
    ]) {
      expect(redactor.getKeyKind(key)).toBe("secret");
    }
    expect(redactor.getKeyKind("card")).toBe("card");
    expect(redactor.getKeyKind("creditCardNumber")).toBe("card");
    expect(redactor.getKeyKind("SSN")).toBe("ssn");
    for (const key of ["session", "name", "keyboard", "author", "x".repeat(65) + "password"]) {
      expect(redactor.getKeyKind(key)).toBeUndefined();
    }
    expect(new Redactor().getKeyKind("session")).toBe("secret");
  });

  it("forgets the keys it has seen when there are too many", () => {
    const redactor = new Redactor();
    for (let i = 0; i < 5001; i++) {
      redactor.getKeyKind(`key${i}`);
    }
    expect(redactor.getKeyKind("password")).toBe("secret");
  });

  it("replaces the value of a sensitive key whatever its depth", () => {
    const redactor = new Redactor({ keys: ["employeeId"] });
    const input = {
      user: "bob",
      password: "hunter2",
      empty: { password: "", token: null, secret: undefined, session: true },
      nested: { list: [{ Authorization: "Bearer x", accept: "*/*" }], token: { a: 1 }, pin: 1234, tokens: 12 },
      employeeId: 42,
      big: 12n,
      cvv: 12n
    };
    expect(redactor.redact(input)).toEqual({
      user: "bob",
      password: "[REDACTED:secret]",
      empty: { password: "", token: null, secret: undefined, session: true },
      nested: {
        list: [{ Authorization: "[REDACTED:secret]", accept: "*/*" }],
        token: "[REDACTED:secret]",
        pin: "[REDACTED:secret]",
        tokens: 12
      },
      employeeId: "[REDACTED:secret]",
      big: 12n,
      cvv: "[REDACTED:card]"
    });
    expect(input.password).toBe("hunter2");
  });
});

describe("Redactor values", () => {
  const redactor = new Redactor();

  it("returns what holds nothing sensitive as it is", () => {
    const shared = { c: "fine" };
    const value = { a: 1, b: ["x", shared, shared], d: new Date(0), r: /x/, f: () => 1, n: null, u: undefined };
    expect(redactor.redact(value)).toBe(value);
    const args = ["text", value, 12, 1766822400000, 1.5e15, Symbol.for("x")];
    expect(redactor.redactArgs(args)).toBe(args);
  });

  it("finds card numbers written as numbers", () => {
    expect(redactor.redactArgs([4111111111111111, 4111111111111111n, 4111111111111112, 12345678901234567890n])).toEqual(
      ["[REDACTED:card]", "[REDACTED:card]", 4111111111111112, 12345678901234567890n]
    );
  });

  it("filters errors and keeps their class", () => {
    class MyError extends Error {
      token = "tok";
      code = 5;
    }
    const cause = new Error(`card ${CARD}`);
    const error = new MyError("failed for postgres://u:secretpw@h/db", { cause });
    const safe = redactor.redact(error);
    expect(safe).not.toBe(error);
    expect(safe).toBeInstanceOf(MyError);
    expect(safe.message).toBe("failed for postgres://u:[REDACTED:credential]@h/db");
    expect(safe.stack).toContain("[REDACTED:credential]");
    expect(safe.stack).not.toContain("secretpw");
    expect(safe.token).toBe("[REDACTED:secret]");
    expect(safe.code).toBe(5);
    expect((safe.cause as Error).message).toBe("card [REDACTED:card]");
    expect(inspect(safe)).not.toMatch(/secretpw|4111|tok'/);
    expect(error.message).toContain("secretpw");

    const plain = new Error("nothing here");
    expect(redactor.redact(plain)).toBe(plain);

    const aggregate = new AggregateError([new Error("password=abc")], "many");
    expect(redactor.redact(aggregate).errors[0].message).toBe("password=[REDACTED:secret]");

    const onlyProperty = Object.assign(new Error("x"), { password: "p" });
    expect(redactor.redact(onlyProperty).password).toBe("[REDACTED:secret]");
  });

  it("summarises binary data", () => {
    expect(redactor.redact({ a: Buffer.from("secret"), b: new Uint8Array(3), c: new ArrayBuffer(2) })).toEqual({
      a: "[Buffer: 6 bytes]",
      b: "[Uint8Array: 3 bytes]",
      c: "[ArrayBuffer: 2 bytes]"
    });
    const floats = new Float64Array(2);
    expect(redactor.redact(floats)).toBe(floats);
  });

  it("filters maps, sets, URLs and headers", () => {
    const map = new Map<any, any>([
      ["password", "x"],
      ["a", CARD],
      [1, "b"]
    ]);
    const safeMap = redactor.redact(map);
    expect([...safeMap.entries()]).toEqual([
      ["password", "[REDACTED:secret]"],
      ["a", "[REDACTED:card]"],
      [1, "b"]
    ]);
    const cleanMap = new Map([["a", "b"]]);
    expect(redactor.redact(cleanMap)).toBe(cleanMap);

    expect([...redactor.redact(new Set(["123-45-6789", "x"]))]).toEqual(["[REDACTED:ssn]", "x"]);
    const cleanSet = new Set(["x"]);
    expect(redactor.redact(cleanSet)).toBe(cleanSet);

    expect(redactor.redact(new URL("https://u:p@h/x?token=1"))).toBe(
      "https://u:[REDACTED:credential]@h/x?token=[REDACTED:secret]"
    );
    expect(redactor.redact(new URLSearchParams({ password: "a", b: "c" }))).toBe("password=[REDACTED:secret]&b=c");
    expect(redactor.redact(new Headers({ authorization: "Bearer x", accept: "*/*" }))).toEqual({
      authorization: "[REDACTED:secret]",
      accept: "*/*"
    });
  });

  it("copies a class instance under its name, without its methods", () => {
    class Account {
      name = "n";
      password = "p";
      /**
       * @returns nothing useful
       */
      method() {
        return this.password;
      }
    }
    const safe = redactor.redact(new Account());
    expect(inspect(safe)).toBe("Account { name: 'n', password: '[REDACTED:secret]' }");
    expect(JSON.stringify(safe)).toBe('{"name":"n","password":"[REDACTED:secret]"}');
    expect((safe as any).method).toBeUndefined();
    expect(inspect(redactor.redact(new Account()))).toContain("Account");
    const clean = new (class Clean {
      a = 1;
    })();
    expect(redactor.redact(clean)).toBe(clean);
    const noProto = Object.assign(Object.create(null), { password: "p" });
    expect(Object.getPrototypeOf(redactor.redact(noProto))).toBeNull();
    const unnamed = Object.create({
      /**
       * @returns never
       */
      get constructor(): any {
        throw new Error("no");
      }
    });
    unnamed.password = "p";
    expect(redactor.redact(unnamed).password).toBe("[REDACTED:secret]");
  });

  it("reads a getter once and survives one that throws", () => {
    let calls = 0;
    const value = {
      a: 1,
      /**
       * @returns a counter
       */
      get counted() {
        return ++calls;
      },
      /**
       * @returns never
       */
      get boom(): string {
        throw new Error("no");
      }
    };
    const safe = redactor.redact(value);
    expect(JSON.stringify(safe)).toBe('{"a":1,"counted":1,"boom":"[Getter threw]"}');
    expect(inspect(safe)).toContain("counted: 1");
    expect(calls).toBe(1);
    class WithGetter {
      a = 1;
      /**
       * @returns never
       */
      get boom(): string {
        throw new Error("no");
      }
    }
    const instance = new WithGetter();
    expect(redactor.redact(instance)).toBe(instance);
  });

  it("uses the JSON form of an object that has one", () => {
    class Model {
      hidden = "h";
      /**
       * @returns what is serialised
       */
      toJSON(): any {
        return { id: 1, password: "p" };
      }
    }
    expect(inspect(redactor.redact(new Model()))).toBe("Model { id: 1, password: '[REDACTED:secret]' }");
    expect(redactor.redact({ toJSON: () => `card ${CARD}` })).toBe("card [REDACTED:card]");
    expect(redactor.redact({ toJSON: () => [CARD] })).toEqual(["[REDACTED:card]"]);
    expect(redactor.redact({ toJSON: () => null })).toBeNull();
    expect(
      redactor.redact({
        a: {
          toJSON: () => {
            throw new Error("no");
          }
        }
      })
    ).toEqual({ a: "[REDACTED:error]" });
  });

  it("stops on circular references", () => {
    const value: any = { a: 1, password: "p" };
    value.self = value;
    value.list = [value];
    expect(redactor.redact(value)).toEqual({
      a: 1,
      password: "[REDACTED:secret]",
      self: "[Circular]",
      list: ["[Circular]"]
    });
  });

  it("bounds its work on large objects", () => {
    const small = new Redactor({ maxDepth: 2, maxKeys: 3, maxNodes: 12 });
    expect(small.redact({ a: { b: { c: { d: 1 } } } })).toEqual({ a: { b: { c: "[Truncated: too deep]" } } });
    expect(small.redact({ a: 1, b: 2, c: 3, d: 4, e: 5 })).toEqual({ a: 1, b: 2, c: 3, "…": "[2 more keys]" });
    expect(small.redact([1, 2, 3, 4, 5])).toEqual([1, 2, 3, "[2 more items]"]);
    expect([
      ...small
        .redact(
          new Map([
            [1, 1],
            [2, 2],
            [3, 3],
            [4, 4]
          ])
        )
        .entries()
    ]).toEqual([
      [1, 1],
      [2, 2],
      [3, 3],
      ["…", "[1 more entries]"]
    ]);
    const wide = Array.from({ length: 20 }, () => ({}));
    const safe = small.redactArgs(wide);
    expect(safe.filter(v => v === "[Truncated: record too large]").length).toBe(8);
  });

  it("never throws", () => {
    const failing = new Redactor();
    (failing as any).walk = () => {
      throw new Error("bug");
    };
    expect(failing.redactArgs(["a", { b: 1 }])).toEqual(["[REDACTED:error] this record could not be filtered"]);
    expect(failing.redact("a")).toBe("[REDACTED:error] this record could not be filtered");
    const proxy = new Proxy(
      {},
      {
        /**
         * @returns never
         */
        ownKeys() {
          throw new Error("no");
        }
      }
    );
    expect(redactor.redact({ proxy })).toEqual({ proxy: "[REDACTED:error]" });
  });
});

describe("escapeControlCharacters", () => {
  it("writes control characters out", () => {
    expect(escapeControlCharacters("plain\ttext")).toBe("plain\ttext");
    expect(escapeControlCharacters("a\r\nb\u001b[2Kc\u0000\u009b\u2028")).toBe("a\\r\\nb\\x1b[2Kc\\x00\\x9b\\u2028");
    expect(escapeControlCharacters("a\r\nb\u001b", true)).toBe("a\\r\nb\\x1b");
    expect(escapeControlCharacters("a\nb", true)).toBe("a\nb");
    expect(hasControlCharacters("plain\ttext")).toBe(false);
    expect(hasControlCharacters("a\nb")).toBe(true);
  });
});

describe("Redaction of log records", () => {
  afterEach(() => {
    useRedactor(new Redactor());
  });

  it("filters every record before a logger reads it", () => {
    const output = new WorkerOutput();
    const memory = new MemoryLogger(output, "INFO");
    const body = { login: "bob", password: "hunter2" };
    output.log("INFO", `card ${CARD}`, body, new Error(`bad token ${JWT}`));
    output.logWithContext("WARN", { class: "Svc", authorization: "Bearer abc" }, "ssn 123-45-6789");
    const logs = memory.getLogs();
    expect(logs[0].log!.args[0]).toBe("card [REDACTED:card]");
    expect(logs[0].log!.args[1]).toEqual({ login: "bob", password: "[REDACTED:secret]" });
    expect(logs[0].log!.args[2].message).toBe("bad token [REDACTED:jwt]");
    expect(logs[1].context).toEqual({ class: "Svc", authorization: "[REDACTED:secret]" });
    const serialized = JSON.stringify(logs) + inspect(logs, { depth: 6 }) + logs.map(l => ConsoleLogger.format(l));
    expect(serialized).not.toMatch(/hunter2|4111|eyJ|Bearer abc|123-45-6789/);
    expect(body.password).toBe("hunter2");
    // What goes to a parent process is filtered too, and stays so when it is read back
    const forwarded = WorkerMessage.fromJSON(JSON.stringify(logs[1]));
    expect(forwarded.context).toEqual({ class: "Svc", authorization: "[REDACTED:secret]" });
    expect(forwarded.log!.args).toEqual(["ssn [REDACTED:ssn]"]);
  });

  it("does not filter a record that no logger prints", () => {
    const output = new WorkerOutput();
    const redactor = new Redactor();
    const spy = vi.spyOn(redactor, "redactArgs");
    output.setRedaction(redactor);
    const memory = new MemoryLogger(output, "INFO");
    output.log("DEBUG", { password: "x" });
    output.logWithContext("DEBUG", { token: "x" }, "x");
    expect(spy).not.toHaveBeenCalled();
    output.log("INFO", { password: "x" });
    const log = memory.getLogs()[0].log!;
    expect(log.args).toBe(log.args);
    expect(spy).toHaveBeenCalledTimes(1);
    log.args = [`card ${CARD}`];
    expect(log.args).toEqual(["card [REDACTED:card]"]);
    expect(inspect(log)).toBe("{ level: 'INFO', args: [ 'card [REDACTED:card]' ] }");
  });

  it("is configured by output, or for every output", () => {
    const output = new WorkerOutput();
    const memory = new MemoryLogger(output, "INFO");
    output.setRedaction({ keys: ["employee"], patterns: { card: false } });
    output.log("INFO", { employee: "e1" }, `card ${CARD}`);
    expect(memory.getLogs()[0].log!.args).toEqual([{ employee: "[REDACTED:secret]" }, `card ${CARD}`]);
    output.setRedaction(false);
    output.log("INFO", { password: "p" });
    expect(memory.getLogs()[1].log!.args).toEqual([{ password: "p" }]);

    const other = new WorkerOutput();
    const otherMemory = new MemoryLogger(other, "INFO");
    expect(useRedactor({ keys: ["employee"] })).toBe(useRedactor());
    other.log("INFO", { employee: "e1" });
    expect(otherMemory.getLogs()[0].log!.args).toEqual([{ employee: "[REDACTED:secret]" }]);
    useRedactor(false);
    expect(new WorkerLog("INFO", { password: "p" }).args).toEqual([{ password: "p" }]);
  });

  it("filters the context of a message without a record and of the global output", () => {
    const message = new WorkerMessage("title.set", undefined, { context: { token: "t" } });
    expect(message.context).toEqual({ token: "[REDACTED:secret]" });
    expect(JSON.parse(JSON.stringify(message)).context).toEqual({ token: "[REDACTED:secret]" });
    expect(JSON.parse(JSON.stringify(new WorkerMessage("title.set"))).context).toBeUndefined();
    const memory = new MemoryLogger(useWorkerOutput(), "INFO");
    useLogWithContext("INFO", { password: "p" }, "x");
    expect(memory.getLogs()[0].context).toEqual({ password: "[REDACTED:secret]" });
    memory.close();
  });

  it("filters the arguments of a bunyan logger before they are formatted", () => {
    const output = new WorkerOutput();
    const memory = new MemoryLogger(output, "INFO");
    output.getBunyanLogger().info("login %j for %s", { password: "hunter2" }, "bob");
    expect(memory.getLogs()[0].log!.args).toEqual(['login {"password":"[REDACTED:secret]"} for bob']);
  });

  it("filters a record forwarded by another process with the filter of the output", () => {
    const output = new WorkerOutput();
    output.setRedaction({ keys: ["employee"] });
    const memory = new MemoryLogger(output, "INFO");
    const message = new WorkerMessage("log", undefined, {
      context: { class: "Child" },
      log: new WorkerLog("INFO", { employee: "e1" }).setRedactor(new Redactor({ enabled: false }))
    });
    message.pid = process.pid + 1;
    output.forwardEvent(JSON.stringify(message));
    output.forwardEvent(JSON.stringify(new WorkerMessage("group.open", undefined, { pid: process.pid + 1 })));
    expect(memory.getLogs()[0].log!.args).toEqual([{ employee: "[REDACTED:secret]" }]);
    expect(memory.getLogs()[0].context).toEqual({ class: "Child" });
  });
});

describe("formatLogArgument", () => {
  it("makes control characters visible and marks continuation lines", () => {
    expect(formatLogArgument("a\r\n2026-01-01T00:00:00.000Z [ INFO] forged \u001b[2K")).toBe(
      "a\\r\n  | 2026-01-01T00:00:00.000Z [ INFO] forged \\x1b[2K"
    );
    expect(formatLogArgument("a\r\nb\u001b", true)).toBe("a\\r\nb\\x1b");
    expect(formatLogArgument(undefined)).toBe("undefined");
    expect(formatLogArgument(null)).toBe("null");
    expect(formatLogArgument(12)).toBe("12");
    expect(formatLogArgument(Symbol("a\nb"))).toBe("Symbol(a\\nb)");
    expect(formatLogArgument({ a: "x\ny\u001b" })).toBe("{ a: 'x\\ny\\x1B' }");
    const error = new Error("first\n2026 [ INFO] forged\u001b", { cause: new Error("inner\nline") });
    const text = formatLogArgument(error);
    expect(text).toContain("first\\n2026 [ INFO] forged\\x1b");
    expect(text).toContain("inner\\nline");
    expect(text).toContain("\n    at ");
    expect(formatLogArgument(new Error("single line"))).toContain("Error: single line\n");
    const hostile = {
      /**
       * @returns never
       */
      [Symbol.for("nodejs.util.inspect.custom")]() {
        throw new Error("no");
      }
    };
    expect(formatLogArgument(hostile)).toBe("[Object that cannot be inspected]");
  });
});

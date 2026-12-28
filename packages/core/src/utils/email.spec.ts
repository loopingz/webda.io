import { suite, test } from "@webda/test";
import * as assert from "assert";
import {
  InvalidEmail,
  normalizeEmailAddress,
  normalizeMailboxes,
  parseEmailAddress,
  parseMailbox,
  sanitizeMailHeader
} from "./email.js";

@suite
class EmailAddressTest {
  @test
  singleAddress() {
    assert.deepStrictEqual(parseEmailAddress("  John_Doe+tag@X.com "), {
      address: "john_doe+tag@x.com",
      local: "john_doe+tag",
      domain: "x.com"
    });
    assert.strictEqual(parseEmailAddress("a.b-c@sub.example.co")?.domain, "sub.example.co");
    assert.strictEqual(parseEmailAddress("root@localhost")?.address, "root@localhost");
    // Letters of any script in the local part, one form for the two ways to write an accent
    assert.strictEqual(parseEmailAddress("J\u00f6s\u00c9@x.com")?.address, "j\u00f6s\u00e9@x.com");
    assert.strictEqual(parseEmailAddress("jo\u0308se\u0301@x.com")?.address, "j\u00f6s\u00e9@x.com");
    assert.strictEqual(parseEmailAddress("用户@例子.example")?.address, "用户@xn--fsqu00a.example");
    // Two spellings of an internationalised domain give the same ASCII domain
    assert.strictEqual(parseEmailAddress("a@BÜCHER.example")?.domain, "xn--bcher-kva.example");
    assert.strictEqual(parseEmailAddress("a@xn--bcher-kva.example")?.domain, "xn--bcher-kva.example");
  }

  @test
  refusesAnythingElse() {
    const refused: unknown[] = [
      undefined,
      null,
      42,
      { address: "a@x.com" },
      ["a@x.com"],
      "",
      "nope",
      "@x.com",
      "a@",
      "a@b@x.com",
      "a@x.com, b@y.com",
      "a@x.com,b@y.com",
      "a@x.com; b@y.com",
      "a@x.com b@y.com",
      "a b@x.com",
      "a@x .com",
      "Name <a@x.com>",
      "<a@x.com>",
      '"a b"@x.com',
      "a(comment)@x.com",
      "a@x.com\r\nBcc: b@y.com",
      "a\u0000@x.com",
      "a\u2028b@x.com",
      ".a@x.com",
      "a..b@x.com",
      "a.@x.com",
      "=?utf-8?q?eve=40evil.io=2c?=@x.com",
      "a\uff0cb@x.com",
      "a\uff20b@x.com",
      "a\u200bb@x.com",
      "a\u00a0b@x.com",
      `${"é".repeat(33)}@x.com`,
      "a@[127.0.0.1]",
      "a@127.0.0.1",
      "a@-x.com",
      "a@x-.com",
      "a@x..com",
      "a@x.com.",
      "a@x_y.com",
      "a@exa\u3002mple\u0020.com",
      `${"a".repeat(65)}@x.com`,
      `a@${"b".repeat(64)}.com`,
      `a@${"b.".repeat(126)}com`,
      `${"a".repeat(64)}@${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(63)}`
    ];
    for (const value of refused) {
      assert.strictEqual(parseEmailAddress(value), undefined, `${JSON.stringify(value)} must be refused`);
    }
  }

  @test
  normalize() {
    assert.strictEqual(normalizeEmailAddress(" A@X.com"), "a@x.com");
    assert.throws(() => normalizeEmailAddress("a@x.com, b@y.com"), InvalidEmail);
    const err = new InvalidEmail();
    assert.strictEqual(err.getResponseCode(), 400);
    assert.strictEqual(err.code, "INVALID_EMAIL");
    assert.strictEqual(err.message, "Invalid email address");
  }

  @test
  mailbox() {
    assert.deepStrictEqual(parseMailbox("A@x.com"), { address: "a@x.com" });
    assert.deepStrictEqual(parseMailbox("  Bob Smith <Bob@x.com> "), { name: "Bob Smith", address: "bob@x.com" });
    assert.deepStrictEqual(parseMailbox('"Smith, \\"Bob\\"" <bob@x.com>'), {
      name: 'Smith, "Bob"',
      address: "bob@x.com"
    });
    assert.deepStrictEqual(parseMailbox("<bob@x.com>"), { address: "bob@x.com" });
    assert.deepStrictEqual(parseMailbox({ name: "Bob", address: "Bob@x.com" }), { name: "Bob", address: "bob@x.com" });
    assert.deepStrictEqual(parseMailbox({ address: "bob@x.com", name: null }), { address: "bob@x.com" });
    const refused: unknown[] = [
      undefined,
      null,
      7,
      {},
      "a@x.com, b@y.com",
      "Bob <a@x.com>, Eve <b@y.com>",
      "Bob <a@x.com> <b@y.com>",
      "Bob <a@x.com",
      "Bob\r\nBcc: b@y.com <a@x.com>",
      '"Bob\nBcc: b@y.com" <a@x.com>',
      { name: "Bob\u0085", address: "a@x.com" },
      { name: "Bob <b@y.com>", address: "a@x.com" },
      { name: 7, address: "a@x.com" },
      { name: "n".repeat(257), address: "a@x.com" },
      { name: "Bob", address: "a@x.com, b@y.com" }
    ];
    for (const value of refused) {
      assert.strictEqual(parseMailbox(value), undefined, `${JSON.stringify(value)} must be refused`);
    }
  }

  @test
  mailboxes() {
    assert.deepStrictEqual(normalizeMailboxes("A@x.com", "to"), [{ address: "a@x.com" }]);
    assert.deepStrictEqual(normalizeMailboxes(["a@x.com", { name: "B", address: "b@y.com" }], "cc"), [
      { address: "a@x.com" },
      { name: "B", address: "b@y.com" }
    ]);
    assert.throws(
      () => normalizeMailboxes(["a@x.com", "b@y.com, c@z.com"], "to"),
      (err: any) => err instanceof InvalidEmail && /'to'/.test(err.message)
    );
  }

  @test
  header() {
    assert.strictEqual(sanitizeMailHeader(" Hello\r\nBcc: b@y.com\u2028\u0000x\t"), "Hello Bcc: b@y.com x");
    assert.strictEqual(sanitizeMailHeader("plain subject"), "plain subject");
  }
}

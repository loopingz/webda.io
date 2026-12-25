import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { serialize, serializeRaw } from "@webda/serialize";
import { track } from "@webda/utils";
import { Email, type EmailProviderRule, InvalidEmail } from "./email.js";
import type { DTO, SelfDTO, SelfSerialized } from "./types.js";

/** An address of exactly `length` characters, with a 64 characters local part */
function address(length: number): string {
  const domain = ["b".repeat(63), "c".repeat(63)].join(".");
  return `${"a".repeat(64)}@${domain}.${"d".repeat(length - 64 - 1 - domain.length - 1)}`;
}

// Type level: an Email is a string once it leaves the application
const dto: SelfDTO<Email | undefined> = "x";
const serialized: SelfSerialized<Email[]> = ["x"];
const single: DTO<Email> = "x";

@suite
class EmailTest {
  @test
  normalises() {
    const e = new Email("  Jane+CI@Example.COM ");
    assert.strictEqual(e.valid, true);
    assert.strictEqual(e.toString(), "jane+ci@example.com");
    assert.strictEqual(e.canonical, "jane@example.com");
    assert.strictEqual(e.local, "jane+ci");
    assert.strictEqual(e.domain, "example.com");
    assert.strictEqual(JSON.stringify({ e }), '{"e":"jane+ci@example.com"}');
    assert.strictEqual(`${e}`, "jane+ci@example.com");
    const copy = new Email(e);
    assert.strictEqual(copy.toString(), e.toString());
    assert.strictEqual(copy.equals(e), true);
  }

  @test
  validTable() {
    for (const value of [
      "a@b.co",
      "first.last@sub.example.org",
      "o'brien@example.ie",
      "a_b-c%d@x-y.io",
      "x@xn--bcher-kva.example",
      "!#$%&'*+-/=?^_`{|}~@example.com",
      `${"a".repeat(64)}@b.co`,
      `a@${"b".repeat(63)}.co`,
      address(254)
    ]) {
      assert.strictEqual(Email.isValid(value), true, value);
      assert.strictEqual(new Email(value).valid, true, value);
    }
    assert.strictEqual(address(254).length, 254);
  }

  @test
  invalidTable() {
    for (const value of [
      "",
      " ",
      "a",
      "a@",
      "@b.co",
      "a@b",
      "a@@b.co",
      "a b@c.co",
      "a@b c.co",
      ".a@b.co",
      "a.@b.co",
      "a..b@c.co",
      "a@-b.co",
      "a@b-.co",
      "a@b.123",
      "a@[127.0.0.1]",
      '"a b"@c.co',
      "a(comment)@b.co",
      "a@b..co",
      "a@b.co.",
      "+tag@x.com",
      "...@gmail.com",
      `${"a".repeat(65)}@b.co`,
      `a@${"b".repeat(64)}.co`,
      address(255),
      "a\n@b.co",
      "a\u0000@b.co",
      // Kelvin sign: lowercases to an ASCII "k", it must not pass for one
      "\u212Aate@b.co",
      "jos\u00e9@b.co"
    ]) {
      assert.strictEqual(Email.isValid(value), false, JSON.stringify(value));
      assert.throws(() => new Email(value), InvalidEmail, JSON.stringify(value));
    }
    for (const value of [1, null, undefined, {}]) {
      assert.strictEqual(Email.isValid(value), false, String(value));
      assert.throws(() => new Email(value as any), InvalidEmail);
    }
  }

  @test
  providers() {
    assert.strictEqual(Email.canonical("J.Doe+ci@googlemail.com"), "jdoe@gmail.com");
    assert.strictEqual(Email.canonical("j.d_oe+x@pm.me"), "jdoe@pm.me");
    assert.strictEqual(Email.canonical("j.d_oe@protonmail.ch"), "jdoe@protonmail.ch");
    assert.notStrictEqual(Email.canonical("j.doe@proton.me"), Email.canonical("j.doe@protonmail.com"));
    assert.strictEqual(Email.canonical("j-doe@proton.me"), "j-doe@proton.me");
    assert.strictEqual(Email.canonical("j_doe@gmail.com"), "j_doe@gmail.com");
    assert.strictEqual(Email.canonical("j.doe@outlook.com"), "j.doe@outlook.com");
    assert.strictEqual(Email.canonical("a.b@mail.gmail.com"), "a.b@mail.gmail.com");
    assert.strictEqual(Email.canonical(new Email("J.Doe@gmail.com")), "jdoe@gmail.com");
    // The stored address keeps the provider-ignored characters
    assert.strictEqual(new Email("J.Doe+ci@googlemail.com").toString(), "j.doe+ci@googlemail.com");
    assert.throws(() => Email.canonical("nope"), InvalidEmail);
    assert.throws(() => Email.lenient(() => Email.canonical("nope")), InvalidEmail);
    assert.throws(() => Email.canonical(Email.lenient(() => new Email("nope"))), InvalidEmail);
  }

  @test
  registerProvider() {
    try {
      Email.registerProvider({ domains: ["Corp.test"], ignore: ".", canonicalDomain: undefined });
      assert.strictEqual(Email.canonical("a.b@corp.test"), "ab@corp.test");
      Email.registerProvider({ domains: ["alias.test"], ignore: "", canonicalDomain: "Corp.test" });
      assert.strictEqual(Email.canonical("ab@alias.test"), "ab@corp.test");
    } finally {
      Email.registerProvider({ domains: ["corp.test", "alias.test"], ignore: "" });
    }
    assert.strictEqual(Email.canonical("a.b@corp.test"), "a.b@corp.test");
    assert.strictEqual(Email.canonical("ab@alias.test"), "ab@alias.test");
  }

  @test
  equality() {
    assert.strictEqual(new Email("Jane+a@x.com").equals("jane@X.com"), true);
    assert.strictEqual(Email.equals("j.doe@gmail.com", "jdoe+z@googlemail.com"), true);
    assert.strictEqual(Email.equals(new Email("a@b.co"), new Email("A@b.co")), true);
    assert.strictEqual(Email.equals("a@b.co", "c@b.co"), false);
    for (const other of [undefined, null, "nope"]) {
      assert.strictEqual(new Email("a@b.co").equals(other), false, String(other));
      assert.strictEqual(Email.equals("a@b.co", other), false, String(other));
      assert.strictEqual(Email.equals(other, "a@b.co"), false, String(other));
    }
    assert.strictEqual(Email.equals(undefined, undefined), false);
    assert.strictEqual(Email.equals("nope", "nope"), false);
  }

  @test
  lenient() {
    const e = Email.lenient(() => new Email("Not An Email"));
    assert.strictEqual(e.valid, false);
    assert.strictEqual(e.toJSON(), "Not An Email");
    assert.strictEqual(e.toString(), "Not An Email");
    assert.strictEqual(e.canonical, "not an email");
    assert.strictEqual(e.local, "");
    assert.strictEqual(e.domain, "");
    assert.strictEqual(e.equals(e), false);
    assert.throws(() => new Email(e), InvalidEmail);

    const number = Email.lenient(() => new Email(12 as any));
    assert.strictEqual(number.valid, false);
    // The stored value is kept as it is, its string form is for reading
    assert.strictEqual(number.toJSON(), 12);
    assert.strictEqual(number.toString(), "12");
    assert.strictEqual(Email.lenient(() => new Email(number)).toJSON(), 12);
    assert.strictEqual(Email.lenient(() => new Email(" A@B.co ")).toString(), "a@b.co");
    // Not valid even when its string form reads as an address
    const list = Email.lenient(() => new Email(["a@b.co"] as any));
    assert.strictEqual(list.valid, false);
    assert.strictEqual(list.equals("a@b.co"), false);
    assert.strictEqual(Email.equals("a@b.co", list), false);
    assert.throws(() => Email.canonical(list), InvalidEmail);

    assert.throws(() =>
      Email.lenient(() => {
        throw new Error("x");
      })
    );
    assert.throws(() => new Email("bad"), InvalidEmail);

    Email.lenient(() => {
      Email.lenient(() => new Email("bad"));
      assert.strictEqual(new Email("bad").valid, false);
    });
    assert.throws(() => new Email("bad"), InvalidEmail);
  }

  @test
  canonicalFormMustBeAnAddress() {
    try {
      Email.registerProvider({ domains: ["corp-underscore.test"], ignore: "_" });
      for (const value of ["a.+x@b.com", "a._.b@corp-underscore.test"]) {
        assert.strictEqual(Email.isValid(value), false, value);
        assert.throws(() => new Email(value), InvalidEmail, value);
        assert.strictEqual(Email.lenient(() => new Email(value)).valid, false, value);
      }
    } finally {
      Email.registerProvider({ domains: ["corp-underscore.test"], ignore: "" });
    }
  }

  @test
  lenientNeverThrows() {
    for (const value of [JSON.parse('{"toString":1}'), Object.create(null), JSON.parse('[{"toString":1}]')]) {
      const e = Email.lenient(() => new Email(value));
      assert.strictEqual(e.valid, false);
      assert.strictEqual(typeof e.toString(), "string");
      assert.strictEqual(typeof e.canonical, "string");
      assert.throws(() => new Email(value), InvalidEmail);
    }
  }

  @test
  invalidInstanceStaysInvalid() {
    // Its string form reads as an address
    const list = Email.lenient(() => new Email(["a@b.co"] as any));
    assert.throws(() => new Email(list), InvalidEmail);
    const copy = Email.lenient(() => new Email(list));
    assert.strictEqual(copy.valid, false);
    assert.strictEqual(copy.toString(), list.toString());
  }

  @test
  serializedAsItsStringAtAnyDepth() {
    const e = new Email("A@b.co");
    const number = Email.lenient(() => new Email(42 as any));
    assert.strictEqual(serialize(e), '"a@b.co"');
    // No serializer metadata, and no reference when the same instance appears twice
    assert.deepStrictEqual(serializeRaw({ list: [e, e, number], nested: { email: e }, again: e }), {
      $serializer: { list: { type: "array" }, type: "object" },
      value: { list: ["a@b.co", "a@b.co", 42], nested: { email: "a@b.co" }, again: "a@b.co" }
    });
  }

  @test
  subclassSerializedAsItsString() {
    class Work extends Email {}
    class Office extends Work {}
    const work = new Work("A@b.co");
    assert.strictEqual(serialize(work), '"a@b.co"');
    assert.deepStrictEqual(serializeRaw({ list: [work, new Office("C@b.co")], work }), {
      $serializer: { list: { type: "array" }, type: "object" },
      value: { list: ["a@b.co", "c@b.co"], work: "a@b.co" }
    });
  }

  @test
  errorMessage() {
    const input = "x".repeat(300);
    assert.throws(
      () => new Email(input),
      (err: InvalidEmail) => {
        assert.ok(err instanceof InvalidEmail);
        assert.ok(err.message.length < 140, err.message);
        assert.ok(!err.message.includes("x".repeat(81)));
        assert.strictEqual(err.code, "INVALID_EMAIL");
        assert.strictEqual(err.getCode(), "INVALID_EMAIL");
        assert.strictEqual(err.getResponseCode(), 400);
        return true;
      }
    );
  }

  @test
  errorMessageEscapesControlCharacters() {
    for (const [input, excerpt] of [
      ["a\nb", "a\\u000ab"],
      ["a\r\u001b[31m\u0085\u2028b", "a\\u000d\\u001b[31m\\u0085\\u2028b"],
      ["+tag@x.com", "+tag@x.com"],
      ['jos\u00e9 "x"', 'jos\u00e9 "x"']
    ]) {
      assert.strictEqual(new InvalidEmail(input).message, `Invalid e-mail address: ${excerpt}`);
    }
  }

  @test
  worksBehindAProxy() {
    const email = new Email("J.Doe+a@gmail.com");
    for (const [name, proxy] of [
      ["track", track({ email }).email],
      ["Proxy", new Proxy(email, {})]
    ] as const) {
      assert.strictEqual(proxy.toString(), "j.doe+a@gmail.com", name);
      assert.strictEqual(`${proxy}`, "j.doe+a@gmail.com", name);
      assert.strictEqual(JSON.stringify({ proxy }), '{"proxy":"j.doe+a@gmail.com"}', name);
      assert.strictEqual(proxy.valid, true, name);
      assert.strictEqual(proxy.local, "j.doe+a", name);
      assert.strictEqual(proxy.domain, "gmail.com", name);
      assert.strictEqual(proxy.canonical, "jdoe@gmail.com", name);
      assert.strictEqual(proxy.equals("jdoe@googlemail.com"), true, name);
      assert.strictEqual(email.equals(proxy), true, name);
      assert.strictEqual(Email.canonical(proxy), "jdoe@gmail.com", name);
      assert.strictEqual(new Email(proxy).toString(), "j.doe+a@gmail.com", name);
      assert.throws(() => proxy.set("c@d.co"), /Email is immutable/, name);
    }
    assert.strictEqual(JSON.stringify(track({ email })), '{"email":"j.doe+a@gmail.com"}');
  }

  @test
  invalidInstanceWorksBehindAProxy() {
    for (const value of ["Not An Email", 12, ["a@b.co"], { a: { b: 1 } }]) {
      const email = Email.lenient(() => new Email(value as any));
      for (const proxy of [track({ email }).email, new Proxy(email, {})]) {
        assert.strictEqual(proxy.valid, false);
        assert.strictEqual(proxy.toString(), String(value));
        assert.strictEqual(JSON.stringify(proxy), JSON.stringify(value));
        assert.strictEqual(proxy.equals(proxy), false);
      }
    }
  }

  @test
  stateIsHiddenAndReadOnly() {
    for (const email of [new Email("a@b.co"), Email.lenient(() => new Email("nope"))]) {
      const before = [email.toString(), email.toJSON(), email.local, email.domain];
      assert.deepStrictEqual(Object.keys(email), ["valid"]);
      assert.deepStrictEqual(Object.getOwnPropertyNames(email), ["valid"]);
      assert.deepStrictEqual(Object.getOwnPropertySymbols({ ...email }), []);
      const slots = Object.getOwnPropertySymbols(email);
      for (const target of [email, track({ email }).email]) {
        for (const slot of slots) {
          assert.throws(() => ((target as any)[slot] = "x@y.zz"), TypeError);
        }
      }
      assert.deepStrictEqual([email.toString(), email.toJSON(), email.local, email.domain], before);
    }
  }

  @test
  registerProviderRefusesAnInvalidRule() {
    const valid = { domains: ["rule.test"], ignore: "." };
    for (const [field, rules] of Object.entries({
      domains: [undefined, "rule.test", [], [""], ["localhost"], ["a b.test"], ["rule.test", "x@y.test"], [12]],
      canonicalDomain: ["", "not a domain", "localhost", "a@b.test", null, 12],
      ignore: [undefined, null, 12, [".", "_"], " ", "@", "A", "\u00e9"]
    })) {
      for (const value of rules) {
        assert.throws(
          () => Email.registerProvider({ ...valid, [field]: value } as unknown as EmailProviderRule),
          (err: Error) => err.constructor === Error && err.message.includes(`'${field}'`),
          `${field}: ${JSON.stringify(value)}`
        );
      }
    }
    // Nothing of a refused rule is registered
    assert.strictEqual(Email.canonical("a.b@rule.test"), "a.b@rule.test");
  }

  @test
  ruleRegisteredAfterTheAddress() {
    const email = new Email("_._+x@late.test");
    const other = new Email("a_b@late.test");
    assert.strictEqual(email.canonical, "_._@late.test");
    try {
      Email.registerProvider({ domains: ["late.test"], ignore: "._" });
      // Nothing is left of the local part: the address stands for itself
      assert.strictEqual(email.valid, true);
      assert.strictEqual(email.canonical, "_._+x@late.test");
      assert.strictEqual(Email.canonical(email), "_._+x@late.test");
      assert.strictEqual(email.equals(email), true);
      assert.strictEqual(email.equals(other), false);
      assert.strictEqual(other.canonical, "ab@late.test");
      // Refused from now on
      assert.strictEqual(Email.isValid("_._+x@late.test"), false);
    } finally {
      Email.registerProvider({ domains: ["late.test"], ignore: "" });
    }
  }

  @test
  set() {
    const e = new Email("a@b.co");
    assert.throws(() => e.set("c@d.co"), /Email is immutable/);
    assert.strictEqual(e.toString(), "a@b.co");
  }

  @test
  typeLevel() {
    assert.deepStrictEqual([dto, ...serialized, single], ["x", "x", "x"]);
  }
}

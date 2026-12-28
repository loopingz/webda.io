import { suite, test } from "@webda/test";
import * as assert from "assert";
import { RegExpStringValidator, RegExpValidator } from "./index.js";

@suite
class RegExpStringValidatorTest {
  @test
  async validate() {
    const validator = new RegExpStringValidator(["test1", "regex:test[2-3]+", "regex:^itest[4-5]b$", "test[1-9]+"]);

    assert.ok(validator.validate("test1"));
    assert.ok(validator.validate("test[1-9]+"));
    assert.ok(validator.validate("test2"));
    assert.ok(validator.validate("test23"));
    assert.ok(validator.validate("itest4b"));
    assert.ok(validator.validate("itest5b"));
    // ^ should be added to the regex
    assert.ok(!validator.validate("test"));
    assert.ok(!validator.validate("stest2"));
    assert.ok(!validator.validate("test2b"));
    assert.ok(!validator.validate("test6"));
  }

  @test
  async validateSingleString() {
    // Test with single string instead of array
    const validator = new RegExpStringValidator("test1");
    assert.ok(validator.validate("test1"));
    assert.ok(!validator.validate("test2"));

    // Test with single regex string
    const regexValidator = new RegExpStringValidator("regex:test[0-9]+");
    assert.ok(regexValidator.validate("test123"));
    assert.ok(!regexValidator.validate("test"));
  }

  @test
  async regExpValidatorSingleString() {
    const validator = new RegExpValidator("test[0-9]+");
    assert.ok(validator.validate("test12"));
    assert.ok(!validator.validate("atest12"));
  }

  @test
  alternatives() {
    for (const pattern of ["https://a\\.com|https://b\\.com", "^https://a\\.com|https://b\\.com$"]) {
      const validator = new RegExpValidator(pattern);
      assert.ok(validator.validate("https://a.com"));
      assert.ok(validator.validate("https://b.com"));
      assert.ok(!validator.validate("https://a.com.example.org"));
      assert.ok(!validator.validate("xhttps://b.com"));
    }
    // An escaped dollar is a character, not the end of the pattern
    assert.ok(!new RegExpValidator("cost\\$").validate("cost$ and more"));
    assert.ok(new RegExpValidator("cost\\$").validate("cost$"));
  }
}

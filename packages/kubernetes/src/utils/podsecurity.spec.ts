import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { looksLikeSecret } from "./podsecurity.js";

@suite
class PodSecurityTest {
  @test
  secrets() {
    for (const name of [
      "DB_PASSWORD",
      "PASSWORD",
      "GITHUB_TOKEN",
      "clientSecret",
      "AWS_SECRET_ACCESS_KEY",
      "API_KEY",
      "STRIPE_APIKEY",
      "SMTP_PASS"
    ]) {
      assert.ok(looksLikeSecret(name, "x"), name);
    }
    for (const name of ["NODE_ENV", "DB_PASSWORD_FILE", "TOKEN_TTL", "MONKEY", "COMPASS", "CACHE_KEY"]) {
      assert.ok(!looksLikeSecret(name, "x"), name);
    }
    assert.ok(!looksLikeSecret("DB_PASSWORD", ""));
    assert.ok(looksLikeSecret("DATABASE_URL", "postgres://app:pass@db:5432/app"));
    assert.ok(looksLikeSecret("REDIS", "redis://:pass@cache"));
    assert.ok(looksLikeSecret("DATABASE_URL", "postgres://app:pa:ss@db:5432/app"));
    assert.ok(!looksLikeSecret("DATABASE_URL", "postgres://app@db:5432/app"));
  }
}

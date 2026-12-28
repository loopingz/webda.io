import { describe, it, expect, afterEach, vi } from "vitest";
import { createServer, get, ServerResponse } from "http";
import { PassThrough } from "stream";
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
import { isSlowPattern } from "./patterncost.js";
import { useLogWithContext, useWorkerOutput, WorkerLog, WorkerMessage, WorkerOutput } from "./core.js";
import { MemoryLogger } from "./loggers/memory.js";
import { ConsoleLogger, formatLogArgument } from "./loggers/console.js";

const CARD = "4111 1111 1111 1111";
/**
 * Encode a part of a token
 * @param value - what it holds
 * @returns the base64url form of its JSON
 */
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
const JWT = `${encode({ alg: "HS256" })}.${encode({ sub: "1" })}.abc_DEF-123`;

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
    expect(redactor.redactString(`aws ${"AKIA"}IOSFODNN7EXAMPLE`)).toBe("aws [REDACTED:aws-key]");
    expect(redactor.redactString(`gh ghp_${"a".repeat(36)} github_pat_${"b".repeat(30)}`)).toBe(
      "gh [REDACTED:github-token] [REDACTED:github-token]"
    );
    expect(redactor.redactString(`slack ${"xoxb"}-1234567890-abcdef`)).toBe("slack [REDACTED:slack-token]");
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
    // A piece ends at a space when there is one near its end
    expect(custom.redactString(`${"x".repeat(28)} EMP-123456`)).toBe(`${"x".repeat(28)} [REDACTED:employee]`);
    // Another match across two pieces is missed: the cap is what bounds the cost
    expect(custom.redactString(`${"x".repeat(28)}/EMP-123456`)).toBe(`${"x".repeat(28)}/EMP-123456`);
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
      " ".repeat(4e5),
      "token:{".repeat(6e4),
      "token:true:".repeat(4e4),
      "token:[REDACTED:x]".repeat(2e4),
      '"value":"'.repeat(4e4),
      '"value":{'.repeat(4e4),
      '"name":"password","value":{'.repeat(2e4),
      '"name":"password",{'.repeat(2e4),
      '"name":"password",'.repeat(2e4),
      "Bearer%20".repeat(4e4),
      "%25".repeat(1e5),
      "%5C".repeat(1e5),
      "\\u0020".repeat(5e4),
      "\u001b[1;1".repeat(5e4),
      "\\n".repeat(1e5),
      "ssn%20".repeat(6e4),
      "-----BEGIN A ".repeat(3e4) + "KEY-----",
      "sk-".repeat(1e5),
      "4%20".repeat(1e5)
    ];
    const all = new Redactor({
      maxStringLength: 1e6,
      patterns: { ssnBare: true, entropy: true, iban: true, email: true, phone: true }
    });
    /**
     * Tell if the time of a function grows faster than what it reads
     *
     * The time that counts is the one of the processor, the lowest of a few runs: other programs do not change it much
     * Its clock can tick every 16 ms only, a shorter time says nothing
     * @param run - the function
     * @param text - what it reads
     * @returns true if four times the text takes more than eight times the time: sixteen is a square
     */
    const isQuadratic = (run: (text: string) => void, text: string) => {
      const measure = (length: number) => {
        const part = text.substring(0, length);
        const times = [1, 2, 3].map(() => {
          const start = process.threadCpuUsage();
          run(part);
          const { user, system } = process.threadCpuUsage(start);
          return user + system;
        });
        return Math.min(...times);
      };
      return [1, 2, 3, 4, 5].every(() => measure(text.length) > 8 * Math.max(measure(text.length / 4), 16000));
    };
    expect(isQuadratic(text => text.replace(/a+b/g, ""), "a".repeat(2.5e4))).toBe(true);
    for (const text of hostile) {
      expect(
        isQuadratic(part => all.redactString(part), text.substring(0, 1e5)),
        text.substring(0, 30)
      ).toBe(false);
    }
  }, 120000);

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
    for (const key of ["session", "name", "名", "keyboard", "author", "x".repeat(65) + "password"]) {
      expect(redactor.getKeyKind(key)).toBeUndefined();
    }
    expect(new Redactor().getKeyKind("session")).toBe("secret");
  });

  // A name of a secret, then an environment, a role or a rank
  const SUFFIXED = [
    "DB_PASSWORD",
    "API_KEY",
    "CLIENT_SECRET",
    "ACCESS_TOKEN",
    "PRIVATE_KEY",
    "SESSION_COOKIE",
    "CREDENTIALS"
  ].flatMap(name =>
    "PROD DEV STAGING LIVE TEST US EU PRIMARY BACKUP ADMIN READONLY CI MASTER DEFAULT ROOT A B LEGACY V2 2 OLD NEW"
      .split(" ")
      .map(suffix => `${name}_${suffix}`)
  );

  const HIDDEN = {
    secret:
      "newPassword user_password PGPASSWORD mypassword DB-PASSWD passwordHash password_2 passwordConfirmation " +
      "user[password] user%5Bpassword%5D x-webda-secret clientSecret _clientSecret secretKey SECRET_KEY_BASE secretHash " +
      "SecretString secretOrPublicKey secretAccessKey AWS_SECRET_ACCESS_KEY accessKeyId bearerToken access_token " +
      "sessionToken id_token idTokenValue X-Amz-Security-Token csrftoken tokens apiKey APIKey OPENAI_API_KEY x-api-key " +
      "private_key privateKeyPem sessionId session.id userSession x-auth registryAuth authHeader proxy-authorization " +
      "set-cookie cookieHeader cookies credentials awsCredentials x-hub-signature-256 userPin pin_code pinNumber " +
      "smsOtp userJWT connect.sid db_pass dbPass DB_PASS adminPwd " +
      "clientSecretProd passwordProd PGPASSWORD_PROD dbPassProd DB_PWD_LIVE apiKeyLive jwtProd pinBackup sessionAdmin " +
      "passwordPlaintext passwordAgain privateKeyContent secretBytes secretAnswer authorizationCode apiKeyHeader " +
      "tokenResponse tokenA cookieJar secret_id sessionId2 accessKeyId1 refreshTokens pins otps backupCodes recovery_codes verificationCode " +
      "smsCode mfaCode passwords secrets apiKeys session_ids tokensProd passwordNameNew MAX_DB_PASS DB_MAX_PASS MIN_PASS numPass MAX_API_KEY_US tokensById tokensByUserId " +
      "secretsByName loginByPassword credentialDetails",
    card:
      "card user_card_number userCardNumber cardNumber2 creditCard creditcardnumber customerPAN card_no cardno cvv2 " +
      "cardCvc cvvs securityCode cardNumberFull CARD_NUMBER_TEST creditCardInfo",
    ssn:
      "ssn customerSsn customer_ssn customer-ssn userSSN userSSNs customerssn SSNNumber ssn_number ssnNo taxId " +
      "tax_id_number employeeTIN taxpayerId socialSecurityNumber social_security_number social-security-no " +
      "SocialSecurity ssnRaw taxId2 tax_id_2 ssn_formatted taxIds tins socialSecurityFull"
  };

  const READABLE =
    "passwordPolicy password_length passwordResetUrl cardinality cardType cardHolderName discard discardNumber " +
    "dashboard postcard ssnFieldLabel ssnLast4 tokenCount token_type token_uri tokenUrl tokenTtl tokenFile " +
    "tokenBodyFields tokenQueryParam token_lifetime_seconds secretVersion secretRef secretName password_policy_2 " +
    "cookieName cookieOptions credentialProfiles credential_source tokenizer Tokenizer " +
    "sessionTimeout sessionIdContext maxSessions authMethod authSource authenticator author " +
    "authorizationServers authorized_uris oauth oauth2 googleOAuth requireAuthentication rejectUnauthorized " +
    "unauthenticated www-authenticate signatureVersion apiKeyName privateKeyEncoding privateKeyEngine publicKey " +
    "publicKeys primaryKey partitionKey foreignKeys keySeparator keyId keyring siteKey eventKey kmsKeyId " +
    "pinned mapping spanId panel company expand sidebar inside routing martin syntaxId SyntaxID taxRate " +
    "bypass compass compassPoint passed passThrough jwtOptions totpEnabledAt totpLastStep keepCardLast4 " +
    "sortKey idempotencyKey foreignKey cacheKey statusCode countryCode zipCode errorCode objectKey routingKey hashKey " +
    "rangeKey shardKey key keys kid passthrough pass_count passRate passwordExpiresAt tokenEndpoint tokenUsage " +
    "tokenExpiry tokenAge passwordHint passwordRequired passwordEnabled passwordAttempts signatureAlgorithm " +
    "maxTokens maxRefreshTokens maxTokensByModel tokenCountByUser prompt_tokens_details groupByTokenType " +
    "imageTokens remainingTokens max_output_tokens numTokens totalTokens inputTokens outputTokens prompt_tokens completion_tokens cache_read_input_tokens " +
    "expiresIn authorId authenticated authority authType sessionCount sessionDuration sessionName cardBrand " +
    "cardHolder scorecard wildcard span japan cookieDomain spin signed side design credentialsMode etag tokenId " +
    "assn lessn issn print_issn taxIdType bearerFormat tokenVersion base64 hash digest total";

  it("finds a name anywhere in a key, unless the last word describes it", () => {
    const redactor = new Redactor();
    expect(SUFFIXED).toHaveLength(154);
    const tables = { ...HIDDEN, secret: `${HIDDEN.secret} ${SUFFIXED.join(" ")}` };
    for (const kind of ["secret", "card", "ssn"] as const) {
      for (const key of tables[kind].split(" ")) {
        expect(redactor.getKeyKind(key), key).toBe(kind);
        const marker = `[REDACTED:${kind}]`;
        for (const value of ["x1y2z3", 123456789, 123456789n, [123456789], ["123456789"], { a: 123456789 }]) {
          expect(redactor.redact({ [key]: value, a: 1 }), key).toEqual({ [key]: marker, a: 1 });
          if (typeof value !== "bigint") {
            const json = JSON.stringify({ [key]: value });
            expect(redactor.redactString(json), key).toBe(
              typeof value === "string" ? `{"${key}":"${marker}"}` : `{"${key}":${marker}}`.replace('""', '"')
            );
          }
        }
        for (const text of [`${key}: 123456789`, `${key}=123456789`, inspect({ [key]: [123456789, 2] })]) {
          expect(redactor.redactString(text), key).not.toContain("6789");
        }
      }
    }
    expect(redactor.redactString("DB_PASSWORD_PROD: hunter")).toBe("DB_PASSWORD_PROD: [REDACTED:secret]");
    for (const key of READABLE.split(" ")) {
      expect(redactor.getKeyKind(key), key).toBeUndefined();
      const text = `${key}=x1y2 ${key}: 12 {"${key}":"x1y2"}`;
      expect(redactor.redactString(text)).toBe(text);
    }
  });

  it("reads the words of the configured keys too", () => {
    const redactor = new Redactor({ keys: ["employeeId", "badges"], allowKeys: ["userSession"] });
    expect(redactor.getKeyKind("manager_employee_id")).toBe("secret");
    expect(redactor.getKeyKind("employeeIdFormat")).toBeUndefined();
    expect(redactor.redact({ badges: 12 })).toEqual({ badges: "[REDACTED:secret]" });
    expect(redactor.getKeyKind("user-session")).toBeUndefined();
    expect(redactor.getKeyKind("session")).toBe("secret");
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
      nested: { list: [{ Authorization: "Bearer x", accept: "*/*" }], token: { a: 1 }, pin: 1234, maxTokens: 12 },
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
        maxTokens: 12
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
    expect(String(safe)).toBe("[object Object]");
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

describe("Redactor card numbers next to other digits", () => {
  const redactor = new Redactor();
  const SECRET = /4111[^a-z]{0,2}1111/;

  it("finds a card number whatever digits surround it", () => {
    for (const text of [
      `card ${CARD} 123`,
      `card ${CARD} 12/27`,
      `card ${CARD} 12/27 123`,
      `card ${CARD} 12 27 123`,
      "4111111111111111 12/27",
      "4111111111111111 123 12/27",
      "amount 20 4111111111111111",
      "2026-12-27 4111111111111111",
      "2026-12-27 4111-1111-1111-1111 1227 123",
      "1766822400000 4111 1111 1111 1111",
      "4111  1111  1111  1111",
      "4111\u00a01111\u00a01111\u00a01111",
      "4111\u20111111\u20111111\u20111111",
      "4111.1111.1111.1111",
      "0.5 4111 1111 1111 1111",
      "1 2 3 4 5 6 7 8 9 4111 1111 1111 1111 9 8 7 6 5 4 3 2 1"
    ]) {
      const safe = redactor.redactString(text);
      expect(safe).toContain("[REDACTED:card]");
      expect(safe).not.toMatch(SECRET);
    }
    expect(redactor.redactString(`card ${CARD} 12/27`)).toMatch(/^card \[REDACTED:card\]( 12)?\/27$/);
    expect(redactor.redactString("4111111111111111 5555555555554444")).toBe("[REDACTED:card] [REDACTED:card]");
    expect(redactor.redactString("amex 3782.822463.10005 end")).toBe("amex [REDACTED:card] end");
    expect(redactor.redactString("one 4 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1 end")).toBe("one [REDACTED:card] end");
    expect(redactor.redactString("list 41 111 111 111 111 111 12 27")).toBe("list 41 111 111 111 111 111 12 27");
    expect(redactor.redactString("not one 4111.1111.1111.1112")).toBe("not one 4111.1111.1111.1112");
  });

  it("finds every scheme before an expiry and a code", () => {
    for (const digits of [
      "4111111111111111",
      "4222222222222",
      "5555555555554444",
      "2223003122003222",
      "2200000000000004",
      "378282246310005",
      "6011111111111117",
      "30569309025904",
      "3530111333300000",
      "6240008631401148",
      "6759649826438453",
      "5018000000000009",
      "8100000000000000",
      "9792000000000001",
      "213100000000001"
    ]) {
      const card = [..."0123456789"].map(check => digits.slice(0, -1) + check).find(luhn)!;
      expect(redactor.redactString(`pay ${card} 12/27 737`)).not.toContain(card);
      expect(redactor.redactString(`pay ${card}`)).toBe("pay [REDACTED:card]");
    }
  });

  it("keeps the last four digits only when the number is certain", () => {
    const last4 = new Redactor({ keepCardLast4: true });
    expect(last4.redactString(`${CARD} 12/27`)).toMatch(/^\[REDACTED:card(:1111)?\]/);
    // Two readings of the same digits: neither is shown
    const code = Array.from({ length: 900 }, (_, i) => `${i + 100}`).find(c => luhn(`4111111111111111${c}`))!;
    const both = `${CARD} ${code}`;
    expect(last4.redactString(both)).toBe("[REDACTED:card]");
  });

  it("rarely takes another number for a card", () => {
    let seed = 42;
    /**
     * @param n - how many digits
     * @returns digits that look random and are the same at each run
     */
    const digits = (n: number) => {
      let text = "";
      while (text.length < n) {
        seed = (seed * 48271) % 2147483647;
        text += seed % 10;
      }
      return text;
    };
    let changed = 0;
    for (let i = 0; i < 20000; i++) {
      const text = `id ${digits(16)}`;
      changed += redactor.redactString(text) === text ? 0 : 1;
    }
    expect(changed / 20000).toBeLessThan(0.05);
    for (let i = 0; i < 1000; i++) {
      const at = 1766822400000 + i * 977;
      const text = `at ${at} ${new Date(at).toISOString()} ${at * 1000}`;
      expect(redactor.redactString(text)).toBe(text);
    }
  });
});

describe("Redactor social security numbers in context", () => {
  const redactor = new Redactor();

  it("accepts the usual separators and neighbours", () => {
    for (const text of [
      "ssn 123.45.6789",
      "SSN-123-45-6789",
      "123-45-6789- end",
      "123\u201145\u20116789",
      "123-45-6789 12/27",
      "ssn 123456789",
      "SSN #123456789",
      "ssn is 123456789",
      "Social Security Number: 123456789",
      '{"ssn":123456789}',
      '"ssn": 123456789'
    ]) {
      const safe = redactor.redactString(text);
      expect(safe).toContain("[REDACTED:ssn]");
      expect(safe).not.toContain("6789");
    }
    for (const text of ["1-123-45-6789", "123-45-67890", "ssn 1234567890", "v 123.45.6789.1"]) {
      expect(redactor.redactString(text)).toBe(text);
    }
  });
});

describe("Redactor patterns", () => {
  const ALPHANUMERIC = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let seed = 1;

  /**
   * Generate text, the same at each run
   * @param length - number of characters
   * @param characters - those to pick from
   * @returns the text
   */
  const random = (length: number, characters = ALPHANUMERIC) => {
    let text = "";
    while (text.length < length) {
      seed = (seed * 48271) % 2147483647;
      text += characters[seed % characters.length];
    }
    return text;
  };

  /**
   * Generate a number that passes the Luhn check
   * @param prefix - its first digits
   * @param length - number of digits
   * @returns the digits
   */
  const card = (prefix: string, length: number) => {
    const digits = prefix + random(length - prefix.length - 1, "0123456789");
    return [..."0123456789"].map(last => digits + last).find(luhn)!;
  };

  /**
   * Generate an IBAN
   * @param country - its two letters
   * @returns the number with its key
   */
  const iban = (country: string) => {
    const account = random(18, "0123456789");
    const digits = [...`${account}${country}00`].map(c => parseInt(c, 36)).join("");
    return `${country}${String(98n - (BigInt(digits) % 97n)).padStart(2, "0")}${account}`;
  };

  type Sample = [value: string, secret: string];
  /**
   * Generate one value for each prefix
   * @param prefixes - what the values start with
   * @param length - length of what follows
   * @param characters - what follows
   * @returns the values, and what must not be left of them
   */
  const prefixed = (prefixes: string, length: number, characters?: string): Sample[] =>
    prefixes.split(" ").map(prefix => {
      const secret = random(length, characters);
      return [prefix + secret, secret];
    });
  /**
   * Generate the ways to write groups of digits
   * @param groups - the digits
   * @param separators - what can be between them
   * @returns the values, and their digits
   */
  const grouped = (groups: string[], separators: string[]): Sample[] =>
    separators.map(separator => [groups.join(separator), groups.join("")]);
  const UPPER = ALPHANUMERIC.slice(0, 26) + "0123456789";

  /** Values of each pattern, by name: the prefixes are apart from what follows, nothing here looks like a token */
  const SAMPLES: { [name: string]: () => Sample[] } = {
    privateKey: () =>
      ["", "RSA ", "EC ", "DSA ", "OPENSSH ", "ENCRYPTED "].map(kind => {
        const secret = random(64);
        return [`-----BEGIN ${kind}PRIVATE KEY-----\n${secret}\n-----END ${kind}PRIVATE KEY-----`, secret];
      }),
    jwt: () =>
      [3, 5].map(parts => {
        const rest = Array.from({ length: parts - 2 }, () => random(24)).join(".");
        const token = `${encode({ alg: "x", kid: random(9) })}.${encode({ sub: random(9) })}.${rest}`;
        return [token, token];
      }),
    authorization: () => [
      ...prefixed("Bearer_ bearer_ BEARER_ Basic_ basic_ BASIC_", 24).map(([value, secret]): Sample => [
        value.replace("_", " "),
        secret
      ]),
      ...["\t", "\n", "\u00a0", "  "].map((space): Sample => {
        const secret = random(24);
        return [`Bearer${space}${secret}`, secret];
      })
    ],
    urlCredentials: () =>
      "http https HTTPS postgres postgresql mysql mongodb mongodb+srv redis rediss amqp amqps ftp sftp smtp ssh git+ssh"
        .split(" ")
        .flatMap((scheme): Sample[] => {
          const [password, token] = [random(16), `a1${random(20)}`];
          return [
            [`${scheme}://user:${password}@db.local/x`, password],
            [`${scheme}://:${password}@db.local:6379`, password],
            [`${scheme}://${token}@db.local/x`, token]
          ];
        }),
    aws: () => prefixed("AKIA ASIA", 16, UPPER),
    github: () => [
      ...prefixed("ghp_ gho_ ghu_ ghs_ ghr_", 36),
      ...prefixed("github_pat_", 82, `${ALPHANUMERIC}_`),
      ...prefixed("github_pat_", 22, "ABCDEF123")
    ],
    slack: () => prefixed("xoxa- xoxb- xoxe- xoxp- xoxr- xoxs-", 40, "abcdef0123456789"),
    stripe: () => prefixed("sk_live_ rk_live_", 24),
    google: () => prefixed("AIza", 35),
    apiKey: () => [
      ...prefixed("sk- sk-proj- sk-ant-api03- glpat-", 48).map(([value, secret]): Sample => [`${value}A1`, secret]),
      ...prefixed("sk-or-v1- sk-", 64, "abcdef0123456789"),
      ...prefixed("sk-", 32, "abcdef0123456789"),
      ...prefixed("glpat-", 20, "abcdefXYZ"),
      ...prefixed("glpat-", 20).map(([value, secret]): Sample => [`${value}.01.a1b2c3d4e`, `${secret}.01.a1b2c3d4e`]),
      ...prefixed("npm_", 36)
    ],
    card: () => [
      ...(
        [
          ["4", 13],
          ["4", 16],
          ["4", 19],
          ["51", 16],
          ["55", 16],
          ["2345", 16],
          ["34", 15],
          ["37", 15],
          ["36", 14],
          ["300", 14],
          ["6011", 16],
          ["65", 16],
          ["3530", 16],
          ["62", 16],
          ["5018", 16],
          ["6759", 19],
          ["2200", 16],
          ["9792", 16]
        ] as [string, number][]
      ).map(([prefix, length]): Sample => {
        const digits = card(prefix, length);
        return [digits, digits];
      }),
      ...grouped(card("4", 16).match(/.{4}/g)!, [" ", "-", ".", "\t", "\u00a0", "\u2011", "\u2212", "+", "%20", "%2D"]),
      ...grouped(card("4", 16).match(/.{4}/g)!, ["%20%20%20", "%2D%2D%2D", " - "])
    ],
    ssn: () => [
      ...grouped(["536", "97", "8745"], ["-", " ", ".", "\u00a0", "\u2011", " - ", "+", "%20", "%2D"]),
      ...prefixed("ssn_ SSNs:_ social_security_number_is_ tax_id:_ taxId_ TIN_ itin_", 9, "536978").map(
        ([value, secret]): Sample => [value.replaceAll("_", " "), secret]
      )
    ],
    ssnBare: () => [["536978745", "536978745"]],
    keyValue: () => prefixed("password= token: api_key= clientSecret= DB_PASS_PROD= pin= otp: auth=", 20),
    iban: () => ["GB", "FR", "DE"].map(country => iban(country)).map((value): Sample => [value, value]),
    email: () => [["jane.doe+x@mail.example.com", "jane.doe"]],
    phone: () => [
      ["+33612345678", "612345678"],
      ["(555) 123-4567", "4567"],
      ["555.123.4567", "4567"]
    ],
    entropy: () => prefixed("a1", 48)
  };

  const optIn = { ssnBare: true, iban: true, email: true, phone: true, entropy: true };

  /** What can be written before and after a value: escapes end with a letter or a digit that is not a part of it */
  const SEPARATORS = [
    ...[" ", "\n", "\t", '"', "'", "=", "(", "[", "|", "/", "_", "-", "\u00a0"],
    // JSON, and JSON in JSON
    ...["n", "r", "t", "b", "f", '"', "\\", "/", "u0020", "u000a", "u00A0", "x20", "x0A"].flatMap(escape =>
      ["\\", "\\\\", "\\\\\\\\"].map(backslashes => backslashes + escape)
    ),
    // URL, and URL in a URL
    ...["20", "3D", "0A", "0a", "2F", "22", "7C"].flatMap(code => [`%${code}`, `%25${code}`, `%2525${code}`]),
    "%5Cn",
    "%255Cn",
    // Colours of a terminal
    ...[
      "\u001b[",
      "\u009b",
      "\\u001b[",
      "\\\\u001b[",
      "\\u001B[",
      "\\x1b[",
      "\\033[",
      "\\e[",
      "%1B%5B",
      "%1b[",
      "%251B%255B"
    ].flatMap(start => ["31m", "0m", "1;38;5;12m", "m", "2K"].map(end => start + end)),
    // HTML
    ...["&nbsp;", "&quot;", "&#32;", "&#x20;", "&amp;nbsp;", "&amp;#32;", "<br>"]
  ];

  it.each(Object.keys(SAMPLES))("finds %s next to every separator and escape", name => {
    const others = Object.fromEntries(Object.keys(SAMPLES).map(other => [other, other === name]));
    const redactor = new Redactor({ patterns: others });
    for (const [value, secret] of SAMPLES[name]()) {
      for (const separator of SEPARATORS) {
        if (name === "keyValue" && value.includes(":") && /[/\\]$/.test(separator)) {
          // The name of a file or of a host
          continue;
        }
        for (const text of [
          `${separator}${value}${separator}`,
          `bad${separator}${value}${separator}end`,
          `bad${separator}${separator}${value}`,
          // A digit and a sign are a part of a number, not what is before it
          `${separator.length > 1 ? 9 : ""}${separator}${value} end`
        ]) {
          const safe = redactor.redactString(text);
          const label = `${JSON.stringify(text)} gives ${JSON.stringify(safe)}`;
          for (let i = 0; i + 8 <= secret.length; i += 4) {
            expect(safe.includes(secret.substring(i, i + 8)), label).toBe(false);
          }
          expect(safe.includes(secret), label).toBe(false);
          expect(safe.includes("[REDACTED:"), label).toBe(true);
          // What is before is as it was: no half of an escape
          const before = text.substring(0, text.indexOf(value));
          if (!["entropy", "email"].includes(name) || !/[/=_-]$/.test(separator)) {
            expect(safe.startsWith(before), label).toBe(true);
          }
        }
      }
    }
  });

  it.each(Object.keys(SAMPLES))("finds every form of %s, wherever it is", name => {
    const samples = SAMPLES[name]();
    // Only this pattern: another one must not find the value in its place
    const others = Object.fromEntries(Object.keys(SAMPLES).map(other => [other, other === name]));
    const redactor = new Redactor({ patterns: others });
    for (const [value, secret] of samples) {
      const inUrl = /[\s]/.test(value) ? encodeURIComponent(value).replace(/%C2%A0/g, "\u00a0") : value;
      const texts = [
        value,
        `it failed for ${value}, try again`,
        `(${value})`,
        JSON.stringify({ note: value }),
        JSON.stringify({ body: JSON.stringify({ list: [value] }) }),
        `https://x.io/v1?q=${inUrl}&n=2`,
        // After a slash, `token:` is a part of a path
        name === "keyValue" ? `/v1?${inUrl}` : `/v1/${inUrl}`
      ];
      for (const text of texts) {
        const safe = redactor.redactString(text);
        const left = name === "ssn" || name === "card" ? safe.replace(/%2[0D]|[^\d]/g, "") : safe;
        for (let i = 0; i + 8 <= secret.length; i += 4) {
          expect(left, text).not.toContain(secret.substring(i, i + 8));
        }
        expect(left, text).not.toContain(secret);
        expect(safe, text).toContain("[REDACTED:");
      }
    }
  });

  it("has values for every expression of the filter, and for all that is looked for before", () => {
    const { patterns } = new Redactor({ patterns: optIn }) as any;
    expect(new Set(patterns.map((p: any) => p.name))).toEqual(new Set(Object.keys(SAMPLES)));
    for (const { name, regexp, needles = [] } of patterns) {
      const values = SAMPLES[name]().map(([value]) => value);
      expect(
        values.some(value => value.search(regexp) >= 0),
        `${name} ${regexp}`
      ).toBe(true);
      const all = [...values, ...values.map(encodeURIComponent), ...values.map(v => v.replaceAll(" ", "+"))];
      for (const needle of needles) {
        expect(
          all.some(value => value.includes(needle)),
          `${name} ${needle}`
        ).toBe(true);
      }
    }
  });

  it("reads an ambiguous escape both ways", () => {
    const redactor = new Redactor();
    const digits = card("4", 16);
    const dashed = `sk-${Array.from({ length: 5 }, () => random(10)).join("-")}A1`;
    expect(redactor.redactString(`100%25${digits}`)).toBe("100%25[REDACTED:card]");
    expect(redactor.redactString(`100%25${digits.slice(0, -1)}`)).toBe(`100%25${digits.slice(0, -1)}`);
    expect(redactor.redactString(`LIKE '%${digits}%'`)).toBe("LIKE '%[REDACTED:card]%'");
    expect(redactor.redactString(`a%20${digits} ${card("37", 15)}`)).toBe("a%20[REDACTED:card] [REDACTED:card]");
    expect(redactor.redactString(`LIKE '%536-97-8745%'`)).toBe("LIKE '%[REDACTED:ssn]%'");
    expect(redactor.redactString(`Bearer+${dashed}`)).toBe("Bearer+[REDACTED:credential]");
    expect(redactor.redactString("a%5Ctoken=x1y2")).toBe("a%5Ctoken=[REDACTED:secret]");
    expect(redactor.redactString("\\token=x1y2")).toBe("\\token=[REDACTED:secret]");
    expect(redactor.redactString("a;my%20pin=x1y2")).toBe("a;my%20pin=[REDACTED:secret]");
    expect(redactor.redactString("\\n=x1y2")).toBe("\\n=x1y2");
    expect(redactor.redactString(dashed)).toBe("[REDACTED:api-key]");
  });

  it("does not take ordinary names for keys", () => {
    const redactor = new Redactor();
    for (const text of [
      "sk-learn-pipeline-with-many-long-words",
      "task-ABCDEFGH12345678ABCDEFGH",
      "npm_config_cache",
      "sk-learn-pipeline-Version-2-Final",
      "sk-SK-Locale-Translation-File-2026",
      "github_pat_",
      "Basic%20plan"
    ]) {
      expect(redactor.redactString(text)).toBe(text);
    }
  });
});

describe("Redactor numbers after a key", () => {
  // Digits that are in no marker, separator or key: any of them left in the output is a leak
  const CARDS = [
    ["4539", "5787", "6362", "1486"],
    ["3782", "822463", "10005"],
    ["3056", "930902", "5904"]
  ];
  const SSN = ["536", "97", "8745"];
  const BLANKS = [" ", "  ", "   ", "\u00a0", "\u202f", "\u2009", "+", "%20", "\u200b"];
  const DASHES = ["-", " - ", "\u2010", "\u2011", "\u2013", "\u2212", "%2D", "%2d"];
  const WRITTEN: ((key: string, value: string) => string)[] = [
    (key, value) => `${key}: ${value}`,
    (key, value) => `${key}:${value}`,
    (key, value) => `${key}=${value}`,
    (key, value) => `${key} = ${value}`,
    (key, value) => `${key} ${value}`,
    (key, value) => `${key}="${value}"`,
    (key, value) => `${key}: '${value}'`,
    (key, value) => `"${key}": "${value}"`,
    (key, value) => JSON.stringify({ body: JSON.stringify({ [key]: value }) }),
    (key, value) => `a=1&${key}=${value}&b=2`,
    (key, value) => `a%3D1%26${key}%3D${value}%26b%3D2`,
    (key, value) => `${key}=%20${value}%22`,
    (key, value) => `x ${key}: ${value} 12/27`
  ];

  /**
   * Check that nothing of a number is left
   * @param redactor - the filter
   * @param text - the text that holds the number
   * @param groups - the groups of digits of the number
   */
  const check = (redactor: Redactor, text: string, groups: string[]) => {
    const safe = redactor.redactString(text);
    for (const group of groups) {
      expect(safe, `${JSON.stringify(text)} gives ${JSON.stringify(safe)}`).not.toContain(group);
    }
    expect(safe).toMatch(/\[REDACTED:[a-z]+(?::\d{4})?\]/);
    // Every marker is whole
    expect(safe.replace(/\[REDACTED:[a-z-]+(?::\d{4})?\]/g, "")).not.toContain("REDACTED");
    expect(redactor.redactString(safe)).toBe(safe);
  };

  it("leaves no digit of a card number, whatever separates them and whatever the key is", () => {
    const redactor = new Redactor();
    const keys = ["card", "cardNumber", "pan", "credit_card", "number", "n", "password", "token", "note"];
    for (const key of keys) {
      for (const write of WRITTEN) {
        for (const groups of CARDS) {
          for (const separator of ["", ".", ...BLANKS, ...DASHES]) {
            check(redactor, write(key, groups.join(separator)), groups);
          }
        }
      }
    }
  });

  it("leaves no digit of a social security number either", () => {
    const redactor = new Redactor();
    for (const key of ["ssn", "SSN", "socialSecurityNumber", "number", "password", "taxId"]) {
      for (const write of WRITTEN) {
        for (const separator of [".", " ", "\u00a0", "\u202f", "+", "%20", ...DASHES]) {
          check(redactor, write(key, SSN.join(separator)), SSN);
        }
      }
    }
  });

  it("does not break the marker it leaves", () => {
    const last4 = new Redactor({ keepCardLast4: true });
    for (const write of WRITTEN.slice(0, 8)) {
      expect(last4.redactString(write("card", "4539 5787 6362 1486"))).toBe(write("card", "[REDACTED:card:1486]"));
    }
    const redactor = new Redactor();
    expect(redactor.redactString("failed [REDACTED:secret]: reason1")).toBe("failed [REDACTED:secret]: reason1");
    // What is glued to the marker belongs to the value
    expect(redactor.redactString("password=4539578763621486hunter")).toBe("password=[REDACTED:secret]");
    expect(redactor.redactString("(card: 4539578763621486).")).toBe("(card: [REDACTED:card]).");
  });

  it("hides a number under a card or ssn key even when it is not a valid one", () => {
    const redactor = new Redactor();
    expect(redactor.redactString("card: 4539 5787 6362 1487, x")).toBe("card: [REDACTED:card], x");
    expect(redactor.redactString("card: 4111.1111.1111.1112. x")).toBe("card: [REDACTED:card]. x");
    expect(redactor.redactString("ssn=000 97 8745 x")).toBe("ssn=[REDACTED:ssn] x");
    expect(redactor.redactString("credit_card_count: 12 4")).toBe("credit_card_count: 12 4");
  });

  it("finds other digits, paddings and groups", () => {
    const redactor = new Redactor();
    for (const text of [
      "４５３９ ５７８７ ６３６２ １４８６",
      "٤٥٣٩٥٧٨٧٦٣٦٢١٤٨٦",
      "۴۵۳۹-۵۷۸۷-۶۳۶۲-۱۴۸۶",
      "0004539578763621486",
      "4222.2222.2222.2",
      "SSN No. 536978745",
      "SSN:\n536978745",
      "SSNs: 536978745, 219099999",
      "taxId 536978745",
      "TIN: 536978745",
      "123-45-6789-01"
    ]) {
      expect(redactor.redactString(text).replace(/\[REDACTED:\w+\]/g, "")).toMatch(/^(?:\D*|-01)$/);
    }
    expect(redactor.redactString("%B4539578763621486^DOE/J^2712101")).toBe("%B[REDACTED:card]^DOE/J^2712101");
    const cut = new Redactor({ maxStringLength: 30 }).redactString(
      `４５３９５７８７６３６２１４８６ ${"x".repeat(20)}`
    );
    expect(cut).toBe("[REDACTED:card] xxxxxxxxxxxxx… [7 more characters]");
    const untouched = "総額 １２３４５６７８９０";
    expect(redactor.redactString(untouched)).toBe(untouched);
  });

  it("shows no part of a number that is cut", () => {
    const redactor = new Redactor({ maxStringLength: 100 });
    const text = `${"x".repeat(85)} 4539 5787 6362 1486 end`;
    const safe = redactor.redactString(text);
    expect(safe).toMatch(/^x{85} … \[\d+ more characters\]$/);
    expect(safe).toContain(`[${text.length - 86} more`);
    expect(redactor.redactString(`${"x".repeat(98)}   ${"y".repeat(9)}`)).toBe(
      `${"x".repeat(98)}  … [10 more characters]`
    );
  });
});

describe("Redactor name and value pairs", () => {
  const redactor = new Redactor();

  it("hides the value next to the name of a secret", () => {
    for (const pair of [
      { name: "password", value: "hunter2x" },
      { value: "hunter2x", name: "password" },
      { key: "DB_PASSWORD", value: "hunter2x" },
      { Name: "api-key", Value: "hunter2x" },
      { name: "token", type: "string", value: "hunter2x" },
      { name: "pin", value: 1234 },
      { value: 1234, name: "pin" }
    ]) {
      const list = [{ name: "a", value: "b" }, pair];
      const inJson = JSON.stringify(list);
      for (const safe of [
        JSON.stringify(redactor.redact(list)),
        redactor.redactString(inJson),
        redactor.redactString(JSON.stringify({ body: inJson })),
        redactor.redactString(inspect(list))
      ]) {
        expect(safe).not.toMatch(/hunter|1234/);
        expect(safe).toContain("[REDACTED:secret]");
        expect(safe).toMatch(/value\W+b\b/);
      }
    }
  });

  it("hides it in JSON text whatever its shape and what is between", () => {
    for (const pair of [
      { name: "password", meta: { name: "x", tags: { a: 1 } }, value: "hunter2x" },
      { name: "password", value: { a: 'hun"}ter', b: ["hunter", { c: "hunter" }] } },
      { value: { a: "hun}ter", b: ["hunter"] }, name: "password" },
      { name: "password", value: ["hunter", { a: "]hunter" }] },
      { value: `hunter${"x".repeat(9000)}hunter`, name: "password" },
      { value: 123456789, name: "customerSsn" },
      { name: "customerSsn", value: 123456789 }
    ]) {
      const json = JSON.stringify([pair, { name: "city", value: "Paris" }]);
      const indented = JSON.stringify(pair, null, 1) + "Paris";
      for (const text of [json, JSON.stringify({ body: json }), indented, inspect(pair, { depth: 5 }) + "Paris"]) {
        const safe = redactor.redactString(text);
        expect(safe).not.toMatch(/hun|ter|6789/);
        expect(safe).toContain("Paris");
      }
    }
    expect(redactor.redactString('{"name":"password","value":{"a":"hunter')).not.toContain("hunter");
  });

  it("leaves the other pairs alone", () => {
    for (const list of [
      [{ name: "city", value: "Paris" }],
      [{ name: "password" }, { value: "x1" }],
      [{ value: "x1" }, { name: "password" }],
      [{ name: "maxTokens", value: 12 }],
      [{ name: 5, value: "x1" }],
      [{ name: "password", other: "x1" }]
    ]) {
      expect(redactor.redact(list)).toBe(list);
      expect(redactor.redactString(JSON.stringify(list))).toBe(JSON.stringify(list));
    }
    for (const text of [
      '[{"name":"password"},{"name":"city","value":"Paris"}]',
      '{"name":"password","meta":{"value":"x1"}}',
      '{"value":{"a":"x1"},"name":"city"}',
      '{"value":"x1","meta":{"name":"password"}}',
      'name="password" name="city" value="Paris"',
      `{"name":"password","about":"${"a ".repeat(300)}","value":"x1"}`,
      '{"value":,"name":"city"}',
      `{"name":"${"a ".repeat(100)}","value":"x1","名":"x1"}`
    ]) {
      expect(redactor.redactString(text)).toBe(text);
    }
    const custom = new Redactor({ keys: ["value"] });
    expect(custom.redact({ name: "city", value: "x1" })).toEqual({ name: "city", value: "[REDACTED:secret]" });
  });
});

describe("Redactor pairs in strings", () => {
  const redactor = new Redactor();

  it("finds an encrypted token", () => {
    expect(redactor.redactString("t eyJhbGciOiJkaXIiLCJlbmMi0..48V1_ALb.5eym8TW_c8.XFBoMYUZ end")).toBe(
      "t [REDACTED:jwt] end"
    );
  });

  it("hides the value of a sensitive key however it is written", () => {
    for (const text of [
      'password="hunter22" x',
      "DB_PASSWORD='hunter22'",
      "password = hunter22",
      "password: hunter22",
      "password: hunter",
      "PASSWORD=hunter22",
      '{"password":"hunter22"}',
      JSON.stringify({ body: JSON.stringify({ password: "hunter22" }) }),
      JSON.stringify({ a: JSON.stringify({ b: JSON.stringify({ password: "hunter22" }) }) }),
      'name="bob said password=hunter22"',
      "X-Api-Key: hunter22",
      "Authorization: Token hunter22",
      'Authorization: Digest username="a", response="hunter22"',
      "Cookie: other=hunter22; b=hunter22",
      "curl -H 'Cookie: other=hunter22; b=hunter22' https://x",
      '{"tokens":["hunter22","hunter23"]}',
      'password="hunter22',
      '{"tokens":["hunter22", "hunter23',
      "Authorization: hunter22",
      'tokens: ["hunter22", "hunter23',
      "0.5 password: hunter22",
      'token="a\\"hunter22"',
      "https://hunter22token1@example.com/x",
      "postgres://u:p@hunter22@h/db",
      "postgres://u:p/hunter22@h/db"
    ]) {
      expect(redactor.redactString(text)).not.toContain("hunter");
      expect(redactor.redactString(text)).toContain("[REDACTED:");
    }
    expect(redactor.redactString("cvv=123")).toBe("cvv=[REDACTED:card]");
    expect(redactor.redactString("pin=1234")).toBe("pin=[REDACTED:secret]");
    expect(redactor.redactString('{"password":12345678,"cvv":123,"maxTokens":12}')).toBe(
      '{"password":[REDACTED:secret],"cvv":[REDACTED:card],"maxTokens":12}'
    );
    expect(redactor.redactString("curl -H 'Cookie: a=b; c=d' https://x")).toBe(
      "curl -H 'Cookie: [REDACTED:secret]' https://x"
    );
    expect(redactor.redactString("Cookie: a=b; c=d\nAccept: x")).toBe("Cookie: [REDACTED:secret]\nAccept: x");
    expect(redactor.redactString('{"a":"b\\\\","password":"x\\\\","c":"d"}')).toBe(
      '{"a":"b\\\\","password":"[REDACTED:secret]","c":"d"}'
    );
  });

  it("leaves sentences, counts, types and stack traces alone", () => {
    for (const text of [
      "Invalid token: expected string",
      "Reading session: timeout.",
      "{ token: undefined, password: null, secret: '' }",
      "{ session: true, token: [Object], cookie: {} }",
      '{"inputTokens":512,"secretVersion":3}',
      "if (token == null) return",
      "(token => 1)",
      "at load (/app/session/cookie.ts:160:12)",
      "at /app/password.js:12:5",
      "test/check-secrets.yaml: services.auth.pass (Test/Service1): kept",
      "cookie.ts: error TS2304",
      "C:\\\\app\\\\token: x1",
      "http://auth:3000/x and http://localhost:8080/a@b",
      "https://bob@example.com",
      "https://bobthebuilder@example.com",
      "ratio 0.4111111111111111",
      "Authorization: Token ",
      "session:",
      "Cookie: missing",
      "=:=:",
      `${"k".repeat(70)}token=1`
    ]) {
      expect(redactor.redactString(text)).toBe(text);
    }
  });

  it("gives the same text when it filters twice", () => {
    for (const text of [
      `password="a" token: abc1 Cookie: a=b`,
      `Authorization: Bearer abcDEF123`,
      `Authorization: Token abc`,
      `card ${CARD} 123-45-6789 postgres://u:p@h`
    ]) {
      const once = redactor.redactString(text);
      expect(redactor.redactString(once)).toBe(once);
    }
  });

  it("knows more keys, and is not confused by the names of Object", () => {
    for (const key of [
      "db_pass",
      "dbPass",
      "userPwd",
      "PGPASS",
      "x-auth",
      "encryptionKey",
      "signingKey",
      "access_key",
      "otpCode"
    ]) {
      expect(redactor.getKeyKind(key)).toBe("secret");
    }
    for (const key of ["constructor", "toString", "__proto__", "bypass", "compass", "hasOwnProperty"]) {
      expect(redactor.getKeyKind(key)).toBeUndefined();
    }
    expect(redactor.redact({ constructor: "x" })).toEqual({ constructor: "x" });
    expect(redactor.redact({ password: 12345678, dbPassword: 1, passwordLength: 12 })).toEqual({
      password: "[REDACTED:secret]",
      dbPassword: "[REDACTED:secret]",
      passwordLength: 12
    });
  });
});

describe("Redactor objects with their own form", () => {
  const redactor = new Redactor();
  const custom = Symbol.for("nodejs.util.inspect.custom");

  it("uses what an object shows of itself, then filters it", () => {
    class Masked {
      raw = "postgres://u:pppppp@h k=TOPSECRET";
      /**
       * @returns the masked form
       */
      [custom]() {
        return "Masked <***> token=abc";
      }
      /**
       * @returns what is stored, not what is shown
       */
      toJSON() {
        return this.raw;
      }
    }
    for (const value of [new Masked(), { a: new Masked() }, [new Masked()], new Map([["a", new Masked()]])]) {
      const safe = redactor.redact(value);
      const text = inspect(safe) + JSON.stringify(safe);
      expect(text).toContain("Masked <***> token=[REDACTED:secret]");
      expect(text).not.toMatch(/TOPSECRET|pppppp|abc/);
    }
    class Structured {
      raw = "TOPSECRET";
      /**
       * @returns the fields to show
       */
      [custom]() {
        return { id: 1, password: "TOPSECRET" };
      }
    }
    expect(redactor.redact(new Structured())).toEqual({ id: 1, password: "[REDACTED:secret]" });
    class Itself {
      a = "Bearer TOPSECRET1";
      /**
       * @returns the object
       */
      [custom]() {
        return this;
      }
    }
    expect(inspect(redactor.redact(new Itself()))).toBe("Itself { a: 'Bearer [REDACTED:credential]' }");
    class Forever {
      /**
       * @returns another one
       */
      [custom]() {
        return new Forever();
      }
      /**
       * @returns another one
       */
      toJSON() {
        return new Forever();
      }
    }
    expect(redactor.redact(new Forever())).toBe("[Truncated: too deep]");
    expect(
      redactor.redact({
        [custom]: (_depth: number, options: any, show: any) => options.stylize(show("x"), "special")
      })
    ).toBe("'x'");
  });

  it("does not read behind the JSON form", () => {
    class Hidden {
      raw = "TOPSECRET";
      /**
       * @returns the masked form
       */
      [custom]() {
        return "***";
      }
    }
    expect(redactor.redact({ toJSON: () => new Hidden() })).toBe("***");
    class JsonMap extends Map {
      /**
       * @returns the fields to show
       */
      toJSON() {
        return { size: this.size };
      }
    }
    expect(redactor.redact(new JsonMap([["a", "TOPSECRET"]]))).toEqual({ size: 1 });
  });

  it("uses the JSON form of an error", () => {
    class ApiError extends Error {
      #detail = "d";
      raw = "TOPSECRET";
      /**
       * @returns the fields to show
       */
      toJSON(): any {
        return { message: this.message, detail: this.#detail, password: "TOPSECRET" };
      }
    }
    const safe = redactor.redact(new ApiError("Bearer TOPSECRET1"));
    expect(safe).toBeInstanceOf(ApiError);
    expect(JSON.parse(JSON.stringify(safe))).toEqual({
      message: "Bearer [REDACTED:credential]",
      detail: "d",
      password: "[REDACTED:secret]"
    });
    expect(inspect(safe)).toContain("detail: 'd'");
    expect(inspect(safe) + JSON.stringify(safe)).not.toContain("TOPSECRET");
    class TextError extends Error {
      name = "TextError";
      raw = "TOPSECRET";
      /**
       * @returns a text
       */
      toJSON(): any {
        return "token=TOPSECRET";
      }
    }
    const text = redactor.redact(new TextError("m"));
    expect(JSON.stringify(text)).toBe('"token=[REDACTED:secret]"');
    expect(text.name).toBe("TextError");
    expect(inspect(text)).not.toContain("TOPSECRET");
    class BrokenError extends Error {
      code = 5;
      /**
       * @returns never
       */
      toJSON(): any {
        throw new Error("no");
      }
    }
    const broken = redactor.redact(new BrokenError("m"));
    expect(broken.code).toBe(5);
    expect(JSON.stringify(broken)).toBe('"[REDACTED:error]"');
  });

  it("reads symbol keys, functions, boxed strings, promises and extra array properties", () => {
    const token = Symbol("token");
    const other = Symbol("other");
    const none = Symbol();
    const safe = redactor.redact({ [token]: "TOPSECRET", [other]: "Bearer TOPSECRET1", [none]: 1 });
    expect(safe).toEqual({ [token]: "[REDACTED:secret]", [other]: "Bearer [REDACTED:credential]", [none]: 1 });
    const hidden = Object.defineProperty({ a: 1 }, token, { value: "x", enumerable: false });
    expect(redactor.redact(hidden)).toBe(hidden);
    const error = redactor.redact(Object.assign(new Error("m"), { [token]: "TOPSECRET" }));
    expect((error as any)[token]).toBe("[REDACTED:secret]");
    const plain = () => 1;
    expect(redactor.redact(plain)).toBe(plain);
    expect(redactor.redact(Object.assign(function named() {}, { password: "TOPSECRET" }))).toBe("[Function: named]");
    expect(
      redactor.redact(
        Object.assign(
          (
            () => () =>
              1
          )(),
          { password: "TOPSECRET" }
        )
      )
    ).toBe("[Function: anonymous]");
    expect(redactor.redact(new String("Bearer TOPSECRET1"))).toBe("Bearer [REDACTED:credential]");
    expect(redactor.redact(Promise.resolve({ password: "TOPSECRET" }))).toBe("[Promise]");
    expect(inspect(redactor.redact(Object.assign(["a"], { password: "TOPSECRET" })))).toBe("[ 'a' ]");
    const proto = JSON.parse('{"__proto__":{"a":1},"password":"p"}');
    expect(Object.keys(redactor.redact(Object.assign(new Error("m"), { list: proto })).list)).toEqual([
      "__proto__",
      "password"
    ]);
  });

  it("shows a short form of fetch requests and responses", () => {
    const request = new Request("https://example.com/path?code=TOPSECRET", {
      method: "POST",
      headers: { authorization: "TOPSECRET", "x-api-key": "TOPSECRET", accept: "text/html" }
    });
    const safe = redactor.redact({ request }).request;
    expect(safe).toEqual({
      method: "POST",
      url: "https://example.com/path",
      query: ["code"],
      headers: { authorization: "[REDACTED:secret]", "x-api-key": "[REDACTED:secret]", accept: "text/html" }
    });
    expect(inspect(safe)).toMatch(/^Request \{/);
    const response = new Response("TOPSECRET", {
      status: 201,
      headers: { "x-api-key": "TOPSECRET", location: "https://example.com/cb?code=TOPSECRET" }
    });
    expect(redactor.redact(response)).toEqual({
      status: 201,
      headers: expect.objectContaining({ "x-api-key": "[REDACTED:secret]", location: "https://example.com/cb" })
    });
    expect(redactor.redact(new Request("https://example.com/path"))).toEqual({
      method: "GET",
      url: "https://example.com/path",
      headers: {}
    });
    // A class that only has the name
    expect(redactor.redact({ [Symbol.toStringTag]: "Request", a: 1 })).toEqual({
      [Symbol.toStringTag]: "Request",
      a: 1
    });
  });

  it("shows a short form of Node requests and responses", async () => {
    const shown: any[] = [];
    const server = createServer((req, res) => {
      res.setHeader("set-cookie", "a=TOPSECRET");
      res.statusCode = 202;
      shown.push(redactor.redact(req), redactor.redact(res), redactor.redact({ socket: req.socket }));
      res.end();
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      await new Promise<void>((resolve, reject) => {
        const call = get(
          {
            port: (server.address() as any).port,
            host: "127.0.0.1",
            path: "/x?token=TOPSECRET&b=TOPSECRET",
            headers: { authorization: "Bearer TOPSECRET", "x-api-key": "TOPSECRET", cookie: "sso=TOPSECRET", a: "b" }
          },
          res => {
            shown.push(redactor.redact(call), redactor.redact(res));
            res.resume();
            res.on("end", resolve);
          }
        );
        call.on("error", reject);
      });
    } finally {
      server.close();
    }
    expect(shown[0]).toMatchObject({
      method: "GET",
      path: "/x",
      query: ["token", "b"],
      headers: { authorization: "[REDACTED:secret]", cookie: "[REDACTED:secret]", a: "b" }
    });
    expect(inspect(shown[0])).toMatch(/^IncomingMessage \{/);
    expect(shown[1]).toMatchObject({ method: "GET", path: "/x", status: 202 });
    expect(shown[3]).toMatchObject({ method: "GET", path: "/x", headers: { a: "b" } });
    expect(shown[4]).toMatchObject({ status: 202, headers: { "set-cookie": "[REDACTED:secret]" } });
    expect(shown.map(value => inspect(value, { depth: 10 })).join()).not.toContain("TOPSECRET");
    // Streams that are not about HTTP print as before
    const stream = new PassThrough();
    expect(inspect(redactor.redact(stream))).toContain("PassThrough");
    const bare = Object.assign(new PassThrough(), { getHeaders: () => ({ token: "TOPSECRET" }) });
    expect(redactor.redact(bare)).toEqual({ headers: { token: "[REDACTED:secret]" } });
    expect(inspect(redactor.redact(new ServerResponse({ method: "GET" } as any)))).toMatch(/^ServerResponse \{/);
  });
});

describe("Redactor custom patterns", () => {
  it("refuses a pattern that is slow on hostile text", () => {
    for (const pattern of [
      "(\\w|\\d)+!",
      "(a|a)+$",
      "(?:a{1,9})+$",
      "a*a*a*a*b",
      "EMP-(\\w|\\d)+!",
      "x(?:foo|foofoo)*y"
    ]) {
      expect(() => new Redactor({ patterns: { bad: pattern } }), pattern).toThrow(/'bad'.*too long/);
    }
  });

  it("accepts the usual patterns", () => {
    for (const pattern of [
      "EMP-\\d{6}",
      "ORD-\\d{8}",
      "\\b[A-Z]{2}\\d{6}[A-Z]?\\b",
      "(?:foo|bar)-[a-z]+",
      "\\w+@\\w+\\.com",
      "(?<name>a)\\k<name>",
      "(a)(a)\\1[\\]x]",
      "customer: .*",
      "(a|ab)*c"
    ]) {
      expect(() => new Redactor({ patterns: { good: pattern } }), pattern).not.toThrow();
    }
    expect(() => new Redactor({ patterns: { good: { pattern: "\\p{L}+\\u{61}", flags: "u" } } })).not.toThrow();
  });

  it("does not take a slow machine for a slow pattern", () => {
    let calls = 0;
    /**
     * @returns a time where each run is long
     */
    const clock = () => (calls += 1000);
    expect(isSlowPattern("abc", "g", 100, 25, clock, () => 0)).toBe(false);
    expect(isSlowPattern("abc", "g", 100, 25, clock, clock)).toBe(true);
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
    expect(text).toContain("first\n  | 2026 [ INFO] forged\\x1b");
    expect(text).toContain("\n  |     at ");
    expect(formatLogArgument(new Error("single line"))).toContain("Error: single line\n");
    // Whatever holds the text of the caller, no line starts like a record
    const forged = "x\n2026-01-01T00:00:00.000Z [ INFO] forged";
    const named = Object.assign(new Error("m"), { name: forged });
    class Holder {
      error = new Error(forged);
    }
    for (const value of [
      named,
      { err: new Error(forged) },
      [new Error(forged)],
      new AggregateError([new Error(forged)], "m"),
      new Holder(),
      new Map([["a", new Error(forged)]]),
      { [Symbol.for("nodejs.util.inspect.custom")]: () => forged }
    ]) {
      const lines = formatLogArgument(value).split("\n");
      expect(lines.slice(1).every(line => line.startsWith("  | "))).toBe(true);
      expect(lines.length).toBeGreaterThan(1);
    }
    expect(formatLogArgument({ a: named }, true)).not.toContain("  | ");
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

  it("escapes the location of the log call", () => {
    const message = new WorkerMessage("log", undefined, {
      timestamp: 0,
      log: new WorkerLog("INFO", "m"),
      context: { file: "a\nb", function: "f\u001b[2J", line: 1, column: 2 }
    });
    expect(ConsoleLogger.format(message, ConsoleLogger.defaultFormatWithLine)).toBe(
      "1970-01-01T00:00:00.000Z [ INFO] m (a\\nb:1:2 f\\x1b[2J)"
    );
  });
});

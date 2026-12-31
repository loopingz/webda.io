import { suite, test } from "@webda/test";
import * as assert from "assert";
import * as WebdaQL from "./query.js";
import { CharStreams, CommonTokenStream } from "antlr4ts";
import { ParseTreeWalker } from "antlr4ts/tree/index.js";
import { WebdaQLLexer } from "./WebdaQLLexer.js";
import { WebdaQLParser } from "./WebdaQLParser.js";
import type { WebdaQLParserListener } from "./WebdaQLParserListener.js";

const targets = [
  {
    test: {
      attr1: "plop"
    },
    attr2: "OK",
    attr3: 13,
    attr4: "ok",
    attr5: ["test", "plip"]
  }
];

@suite
class QueryTest {
  @test
  dev() {
    const queryMap: Record<string, string | boolean | null> = {
      "a = 1 AND b = 2 AND c = 3 AND d = 4": "a = 1 AND b = 2 AND c = 3 AND d = 4",
      "a = 1 AND (b = 2 AND c = 3) AND d = 4": "a = 1 AND b = 2 AND c = 3 AND d = 4",
      "a = 1 AND ((b = 2 AND c = 3) AND d = 4)": "a = 1 AND b = 2 AND c = 3 AND d = 4",
      "a = 1 AND ((b = 2 OR c = 3) AND d = 4)": "a = 1 AND ( b = 2 OR c = 3 ) AND d = 4",
      "a = 1 AND (b = 2) AND c = 3 AND d = 4": "a = 1 AND b = 2 AND c = 3 AND d = 4",
      "a = 1 OR b = 2 OR c = 3 OR d = 4": "a = 1 OR b = 2 OR c = 3 OR d = 4",
      'a = 1 AND (b = 2 OR c = 3) AND d = "plop"': 'a = 1 AND ( b = 2 OR c = 3 ) AND d = "plop"',
      "a = 1 OR b = TRUE AND c = FALSE OR d = 'plop'": 'a = 1 OR ( b = TRUE AND c = FALSE ) OR d = "plop"',
      "test.attr1 = 'plop'": true,
      "test.attr1 = 'plop2'": false,
      "test.attr1 = 'plop' AND attr2 IN ['TEST', TRUE, 3]": 'test.attr1 = "plop" AND attr2 IN ["TEST", TRUE, 3]',
      "(test.attr1 = 'plop' AND attr2 IN ['TEST', 'OK']) OR attr3 <= 12": null,
      "test.attr1 = 'plop' AND attr2 IN ['TEST', 'OK'] OR attr3 <= 12 AND attr4 = 'ok'": null,
      "test.attr1 = 'plop' AND (attr2 IN ['TEST', 'OK'] OR attr3 <= 12) AND attr4 = 'ok'": null,
      "test.attr1 = 'plop' AND attr2 IN ['TEST', 'OK'] AND attr3 <= 12 AND attr4 = 'ok'": null,
      "a = 1 OR b = 2": null,
      "a = 1 AND b = 2 OR c = 3 AND d = 4": null,
      "a = 1 AND b = 2 OR c = 3 AND d = 4 OR e = 5 AND f = 6": null,
      "a = 1 AND (b = 2 OR (c = 3 AND (d = 4 OR e = 5))) AND f = 6": null,
      "": true,
      'test.attr1 LIKE "pl_p"': true,
      'test.attr1 LIKE "pl__p"': false,
      'attr3 LIKE "1_"': true,
      "attr3 >= 12": true,
      "attr3 <= 12": false,
      "attr3 != 12": true,
      "attr3 > 12": true,
      "attr3 < 13": false,
      "attr5 CONTAINS 'test'": true,
      "attr5 CONTAINS 'test2'": false,
      'test.attr1 LIKE "pl%"': true,
      "a = 1 AND b=2 OR a=1 AND b=3": "( a = 1 AND b = 2 ) OR ( a = 1 AND b = 3 )",
      "a = 1 ORDER BY a": null,
      "a = 1 ORDER BY a DESC, b ASC": null,
      "(attr3 >= 12)": true
    };
    for (const query in queryMap) {
      const validator = new WebdaQL.QueryValidator(query);
      assert.strictEqual(validator.displayTree().replace(/\s/g, ""), query.replace(/\s/g, ""));
      if (typeof queryMap[query] === "string") {
        assert.strictEqual(
          validator.getExpression().toString(),
          queryMap[query],
          `Failed optimization of query: ${query} => ${validator.getExpression().toString()}`
        );
      } else if (typeof queryMap[query] === "boolean") {
        assert.strictEqual(validator.eval(targets[0]), queryMap[query], `Failed query: ${query}`);
      } else {
        console.log("QUERY", query);
        console.log("OPTIMIZED QUERY", validator.getExpression().toString(), "=>", validator.eval(targets[0]));
      }
    }
  }

  @test
  prependQuery() {
    // merge method is tested through the prependQuery helper

    const strictEqual = (arg1: string, arg2: string) => {
      // Ensure it is parsable
      new WebdaQL.QueryValidator(arg1);
      assert.deepStrictEqual(arg1, arg2);
    };
    strictEqual(WebdaQL.PrependCondition("", "test='plop'"), 'test = "plop"');
    strictEqual(WebdaQL.PrependCondition("test='plop'", ""), 'test = "plop"');
    strictEqual(WebdaQL.PrependCondition("test='plip'", "test='plop'"), 'test = "plip" AND test = "plop"');

    strictEqual(WebdaQL.PrependCondition("ORDER BY test", "test='plop'"), 'test = "plop" ORDER BY test ASC');
    strictEqual(
      WebdaQL.PrependCondition("ORDER BY test LIMIT 100", "test='plop'"),
      'test = "plop" ORDER BY test ASC LIMIT 100'
    );
    strictEqual(
      WebdaQL.PrependCondition("ORDER BY test DESC LIMIT 100", "test='plop'"),
      'test = "plop" ORDER BY test DESC LIMIT 100'
    );
    strictEqual(
      WebdaQL.PrependCondition("test='plip' ORDER BY test ASC LIMIT 100", "test='plop'"),
      'test = "plip" AND test = "plop" ORDER BY test ASC LIMIT 100'
    );
    strictEqual(
      WebdaQL.PrependCondition("test='plip' LIMIT 100", "test='plop'"),
      'test = "plip" AND test = "plop" LIMIT 100'
    );
    strictEqual(
      WebdaQL.PrependCondition("test='plip' OFFSET 'test'", "test='plop'"),
      'test = "plip" AND test = "plop" OFFSET "test"'
    );
    strictEqual(
      WebdaQL.PrependCondition("test='ORDER BY plop' OFFSET 'test'", "test='plop'"),
      'test = "ORDER BY plop" AND test = "plop" OFFSET "test"'
    );
    strictEqual(
      WebdaQL.PrependCondition('test="ORDER BY plop" LIMIT 100', "test='plop'"),
      'test = "ORDER BY plop" AND test = "plop" LIMIT 100'
    );
    // Composed ORDER BY
    strictEqual(
      WebdaQL.PrependCondition('test="plop" ORDER BY ab ASC LIMIT 100', "ORDER BY forced DESC"),
      'test = "plop" ORDER BY forced DESC, ab ASC LIMIT 100'
    );
    // Opposite ORDER BY
    strictEqual(
      WebdaQL.PrependCondition('test="plop" ORDER BY forced ASC LIMIT 100', "ORDER BY forced DESC"),
      'test = "plop" ORDER BY forced DESC LIMIT 100'
    );
    // Overwrite LIMIT
    strictEqual(
      WebdaQL.PrependCondition('test="plop" ORDER BY forced ASC LIMIT 100', "LIMIT 5"),
      'test = "plop" ORDER BY forced ASC LIMIT 5'
    );
    // Overwrite OFFSET
    strictEqual(WebdaQL.PrependCondition('OFFSET "test"', "OFFSET 'plop'"), 'OFFSET "plop"');
    strictEqual(WebdaQL.PrependCondition('plop = "ok"', "OFFSET 'plop'"), 'plop = "ok" OFFSET "plop"');
  }

  @test
  likePatternsKeepEveryOtherCharacterLiteral() {
    const like = (pattern: string, value: string) =>
      new WebdaQL.ComparisonExpression("LIKE", "v", pattern).eval({ v: value });
    for (const literal of [
      "a.b",
      "a+b",
      "a)b",
      "a]b",
      "a|b",
      "a$b",
      "a^b",
      "a{b",
      "a\\b",
      "a\\",
      "a*b",
      "a?b",
      "a[b"
    ]) {
      // A lone backslash is itself; the literal is its own and only match
      assert.ok(like(literal, literal), literal);
      assert.ok(!like(literal, "unrelated"), literal);
      assert.ok(!like(literal, `x${literal}`), literal);
      assert.ok(!like(literal, `${literal}x`), literal);
    }
    assert.ok(!like("a.b", "axb"));
    assert.ok(like("a__b", "axyb"));
    assert.ok(like("a%%b", "axyzb"));
    assert.ok(like("100\\%", "100%"));
    assert.ok(!like("100\\%", "1000"));
    assert.ok(like("t\\_est", "t_est"));
    assert.ok(!like("t\\_est", "txest"));
    assert.ok(like("t\\eest", "t\\eest"));
  }

  @test
  simple() {
    assert.strictEqual(new WebdaQL.QueryValidator("test.attr1 = 'plop'").eval(targets[0]), true);
    assert.strictEqual(new WebdaQL.QueryValidator("test.attr1 = 'plop2'").eval(targets[0]), false);
  }

  @test
  contains() {
    assert.strictEqual(new WebdaQL.QueryValidator("test.attr1 CONTAINS 'plop2'").eval(targets[0]), false);
  }

  @test
  andQuery() {
    assert.strictEqual(
      new WebdaQL.QueryValidator("test.attr1 = 'plop' AND attr2 IN ['TEST', 'OK']").eval(targets[0]),
      true
    );
  }

  @test
  orQuery() {
    new WebdaQL.QueryValidator("(test.attr1 = 'plop' AND attr2 IN ['TEST', 'OK']) OR attr3 <= 12").eval(targets[0]);
  }

  @test
  multipleQuery() {
    new WebdaQL.QueryValidator("test.attr1 = 'plop' AND attr2 IN ['TEST', 'OK'] OR attr3 <= 12 AND attr4 = 'ok'").eval(
      targets[0]
    );
    new WebdaQL.QueryValidator("test.attr1 = 'plop' AND attr2 IN ['TEST', 'OK'] AND attr3 <= 12 AND attr4 = 'ok'").eval(
      targets[0]
    );
  }

  @test
  unsanitize() {
    assert.strictEqual(WebdaQL.unsanitize("test.attr1 &lt; 12 AND attr2 &gt; 13"), "test.attr1 < 12 AND attr2 > 13");
  }

  @test
  limitOffset() {
    let val = new WebdaQL.QueryValidator('LIMIT 10 OFFSET "pl"');
    // getQuery
    val.getQuery();
    assert.strictEqual(val.getLimit(), 10);
    assert.strictEqual(val.getOffset(), "pl");
    val = new WebdaQL.QueryValidator('OFFSET "pl2"');
    assert.strictEqual(val.getLimit(), 1000);
    assert.strictEqual(val.getOffset(), "pl2");
  }

  @test
  badQuery() {
    assert.throws(() => new WebdaQL.QueryValidator("test lo 'plop'").eval(targets[0]));
  }

  @test
  setters() {
    let target: any = {};
    new WebdaQL.SetterValidator('i = 10 AND j = "12"').eval(target);
    assert.strictEqual(target.i, 10);
    assert.strictEqual(target.j, "12");
    target = {};
    new WebdaQL.SetterValidator("").eval(target);
    assert.strictEqual(Object.keys(target).length, 0);
    new WebdaQL.SetterValidator('test.i = 10 AND j.k.l = "12"').eval(target);
    assert.strictEqual(target.test.i, 10);
    assert.strictEqual(target.j.k.l, "12");
    target = {};
    new WebdaQL.SetterValidator("test.__proto__.test = 10").eval(target);
    assert.strictEqual(target.__proto__.test, undefined);
    assert.throws(() => new WebdaQL.SetterValidator('i = 10 OR j = "12"').eval(target), SyntaxError);
    assert.throws(() => new WebdaQL.SetterValidator('i > 10 AND j = "12"').eval(target), SyntaxError);
  }

  @test
  parse() {
    // Basic query with filter, order, limit, offset
    const query = WebdaQL.parse("status = 'active' AND age > 18 ORDER BY name DESC LIMIT 50 OFFSET 'token123'");
    assert.ok(query.filter instanceof WebdaQL.AndExpression);
    assert.strictEqual(query.limit, 50);
    assert.strictEqual(query.continuationToken, "token123");
    assert.deepStrictEqual(query.orderBy, [{ field: "name", direction: "DESC" }]);
    // toString returns the original parse tree reconstruction
    assert.ok(query.toString().includes("status"));

    // Empty query
    const empty = WebdaQL.parse("");
    assert.ok(empty.filter instanceof WebdaQL.AndExpression);
    assert.strictEqual((empty.filter as WebdaQL.AndExpression).children.length, 0);

    // Filter-only query
    const simple = WebdaQL.parse("x = 1");
    assert.ok(simple.filter.eval({ x: 1 }));
    assert.ok(!simple.filter.eval({ x: 2 }));
  }

  @test
  partialValidator() {
    const validator = new WebdaQL.PartialValidator("attr1 = 'plop' AND attr2 = 'ok'");
    assert.ok(validator.eval({ attr1: "plop" }));
    assert.ok(validator.wasPartialMatch());
    assert.ok(!validator.eval({ attr1: "plop" }, false));
    assert.ok(!validator.eval({ attr1: "plop2" }));
    assert.ok(
      new WebdaQL.PartialValidator(
        "attr1 = 'plop' AND attr2 LIKE '?ok' AND attr3 IN ['test'] AND attr4 CONTAINS 'plop'"
      ).eval({ attr1: "plop" })
    );
  }

  @test
  mergeTypeMismatch() {
    // AND filter merged with OR type — should wrap in OrExpression
    const v1 = new WebdaQL.QueryValidator("a = 1 AND b = 2");
    v1.merge("c = 3", "OR");
    const expr1 = v1.getExpression();
    assert.ok(expr1 instanceof WebdaQL.OrExpression);

    // OR filter merged with AND type — should wrap in AndExpression
    const v2 = new WebdaQL.QueryValidator("a = 1 OR b = 2");
    v2.merge("c = 3", "AND");
    const expr2 = v2.getExpression();
    assert.ok(expr2 instanceof WebdaQL.AndExpression);
  }

  @test
  getOffsetFallback() {
    // Query without OFFSET should return ""
    const v = new WebdaQL.QueryValidator("a = 1");
    assert.strictEqual(v.getOffset(), "");

    // Query with OFFSET
    const v2 = new WebdaQL.QueryValidator('OFFSET "tok"');
    assert.strictEqual(v2.getOffset(), "tok");
  }

  @test
  expressionToString() {
    // Test toString at different depths
    const v = new WebdaQL.QueryValidator("a = 1 AND (b = 2 OR c = 3)");
    const str = v.getExpression().toString();
    assert.ok(str.includes("a = 1"));

    // Empty AND/OR toString
    const emptyAnd = new WebdaQL.AndExpression([]);
    assert.strictEqual(emptyAnd.toString(), "");
    assert.strictEqual(emptyAnd.eval({}), true);

    const emptyOr = new WebdaQL.OrExpression([]);
    assert.strictEqual(emptyOr.toString(), "");
    assert.strictEqual(emptyOr.eval({}), true);

    // Test ComparisonExpression toString with various operators
    const comp = new WebdaQL.ComparisonExpression("!=", "field", "test");
    assert.strictEqual(comp.toString(), 'field != "test"');

    // Boolean values in toString
    const boolComp = new WebdaQL.ComparisonExpression("=", "field", true);
    assert.strictEqual(boolComp.toString(), "field = TRUE");

    // Array values in toString
    const arrComp = new WebdaQL.ComparisonExpression("IN", "field", ["a", 1, true]);
    assert.ok(arrComp.toString().includes("IN"));
  }

  @test
  hasCondition() {
    const v1 = new WebdaQL.QueryValidator("a = 1");
    assert.ok(v1.hasCondition());

    const v2 = new WebdaQL.QueryValidator("");
    assert.ok(!v2.hasCondition());

    const v3 = new WebdaQL.QueryValidator("ORDER BY a");
    assert.ok(!v3.hasCondition());
  }

  @test
  queryValidatorToString() {
    const v = new WebdaQL.QueryValidator("a = 1 ORDER BY b LIMIT 10");
    const str = v.toString();
    assert.ok(str.includes("a = 1"));
    assert.ok(str.includes("ORDER BY"));
    assert.ok(str.includes("LIMIT 10"));
  }

  @test
  complexQueries() {
    // Nested parentheses
    new WebdaQL.QueryValidator("(a = 1 OR b = 2) AND (c = 3 OR d = 4)").eval({ a: 1, c: 3 });

    // Multiple IN values
    const v = new WebdaQL.QueryValidator("field IN ['a', 'b', 'c', 'd']");
    assert.ok(v.eval({ field: "b" }));
    assert.ok(!v.eval({ field: "e" }));

    // Multiple ORDER BY
    const v2 = new WebdaQL.QueryValidator("a = 1 ORDER BY x DESC, y ASC, z DESC");
    assert.strictEqual(v2.toString().includes("ORDER BY"), true);

    // LIMIT + OFFSET + ORDER BY together
    const v3 = new WebdaQL.QueryValidator('a = 1 ORDER BY b LIMIT 5 OFFSET "page2"');
    assert.strictEqual(v3.getOffset(), "page2");

    // Numeric comparisons
    assert.ok(new WebdaQL.QueryValidator("x > 5").eval({ x: 10 }));
    assert.ok(new WebdaQL.QueryValidator("x >= 10").eval({ x: 10 }));
    assert.ok(new WebdaQL.QueryValidator("x < 10").eval({ x: 5 }));
    assert.ok(new WebdaQL.QueryValidator("x <= 10").eval({ x: 10 }));

    // FALSE boolean
    assert.ok(new WebdaQL.QueryValidator("x = FALSE").eval({ x: false }));
  }

  @test
  containsNonArray() {
    // CONTAINS on non-array should return false
    assert.ok(!new WebdaQL.QueryValidator("x CONTAINS 'a'").eval({ x: "hello" }));
    assert.ok(!new WebdaQL.QueryValidator("x CONTAINS 'a'").eval({ x: 42 }));
    // An object stored as a list is compared as the list
    const links = { toJSON: () => ["a", "b"] };
    assert.ok(new WebdaQL.QueryValidator("x CONTAINS 'a'").eval({ x: links }));
    assert.ok(!new WebdaQL.QueryValidator("x CONTAINS 'c'").eval({ x: links }));
    assert.ok(!new WebdaQL.QueryValidator("x CONTAINS 'a'").eval({ x: { toJSON: () => "a" } }));
    assert.ok(!new WebdaQL.QueryValidator("x CONTAINS 'a'").eval({ x: { a: 1 } }));
  }

  @test
  likeOnNonString() {
    // LIKE on numeric value should toString and match
    assert.ok(new WebdaQL.QueryValidator("x LIKE '1%'").eval({ x: 123 }));
  }

  @test
  likeOnMissingAttribute() {
    // A missing or null attribute never matches instead of throwing
    assert.ok(!new WebdaQL.QueryValidator("x LIKE '%a%'").eval({}));
    assert.ok(!new WebdaQL.QueryValidator("x LIKE '%a%'").eval({ x: null }));
    assert.ok(new WebdaQL.QueryValidator("x LIKE '%a%' OR y LIKE '%a%'").eval({ y: "abc" }));
  }

  @test
  quotedLiterals() {
    // Doubled quotes (what escapeValue produces) and backslash-escaped quotes are unescaped
    assert.ok(new WebdaQL.QueryValidator("k = 'it''s'").eval({ k: "it's" }));
    assert.ok(new WebdaQL.QueryValidator('k = "say ""hi"""').eval({ k: 'say "hi"' }));
    assert.ok(new WebdaQL.QueryValidator("k = 'it\\'s'").eval({ k: "it's" }));
    assert.strictEqual(WebdaQL.unescapeStringLiteral("'a''b'"), "a'b");
    // Backslash handling
    assert.ok(new WebdaQL.QueryValidator("k = 'a\\\\b'").eval({ k: "a\\b" }));
    assert.strictEqual(WebdaQL.unescapeStringLiteral("'a\\\\''b'"), "a\\'b");
    // LIKE escapes are not touched
    assert.ok(new WebdaQL.QueryValidator("k LIKE '100\\%'").eval({ k: "100%" }));
    assert.ok(!new WebdaQL.QueryValidator("k LIKE '100\\%'").eval({ k: "1000" }));
  }

  @test
  lexerIntrospection() {
    const lexer = new WebdaQLLexer(CharStreams.fromString("a = 1"));
    assert.ok(lexer.grammarFileName);
    assert.ok(Array.isArray(lexer.ruleNames));
    assert.ok(typeof lexer.serializedATN === "string");
    assert.ok(Array.isArray(lexer.channelNames));
    assert.ok(Array.isArray(lexer.modeNames));
  }

  @test
  parserIntrospection() {
    const lexer = new WebdaQLLexer(CharStreams.fromString("a = 1"));
    const tokenStream = new CommonTokenStream(lexer);
    const parser = new WebdaQLParser(tokenStream);
    assert.ok(parser.vocabulary);
    assert.strictEqual(parser.grammarFileName, "WebdaQLParser.g4");
    assert.ok(Array.isArray(parser.ruleNames));
    assert.ok(typeof parser.serializedATN === "string");
  }

  @test
  listenerWalk() {
    const lexer = new WebdaQLLexer(
      CharStreams.fromString(
        'a = 1 AND b LIKE "test%" AND c IN [1, "x", TRUE] AND d CONTAINS "v" AND (e = 2 OR f = 3) ORDER BY g DESC LIMIT 10 OFFSET "tok"'
      )
    );
    const tokenStream = new CommonTokenStream(lexer);
    const parser = new WebdaQLParser(tokenStream);
    const tree = parser.webdaql();

    const visited: string[] = [];
    const listener: WebdaQLParserListener & Record<string, () => void> = {};
    // Dynamically add all enter/exit methods to track visits
    for (const rule of parser.ruleNames) {
      const capitalized = rule.charAt(0).toUpperCase() + rule.slice(1);
      listener[`enter${capitalized}`] = () => visited.push(`enter${capitalized}`);
      listener[`exit${capitalized}`] = () => visited.push(`exit${capitalized}`);
    }
    ParseTreeWalker.DEFAULT.walk(listener, tree);

    assert.ok(visited.includes("enterWebdaql"));
    assert.ok(visited.includes("exitWebdaql"));
    assert.ok(visited.length > 20);
  }

  @test
  contextAccessors() {
    // Exercise parser context accessor methods
    const lexer = new WebdaQLLexer(CharStreams.fromString("a = 1 AND b IN [1, 2] ORDER BY c DESC"));
    const tokenStream = new CommonTokenStream(lexer);
    const parser = new WebdaQLParser(tokenStream);
    const tree = parser.webdaql();

    // Access children of the parse tree: a plain filter query, not a statement
    assert.strictEqual(tree.statement(), undefined);
    const filterQuery = tree.filterQuery();
    assert.ok(filterQuery);
    assert.ok(filterQuery.expression());
    const orderExpr = filterQuery.orderExpression();
    assert.ok(orderExpr);
    assert.strictEqual(filterQuery.limitExpression(), undefined);

    // Exercise ruleIndex
    assert.strictEqual(typeof tree.ruleIndex, "number");
  }

  @test
  setterAssignment() {
    // Test SetterValidator assignments
    const setter = new WebdaQL.SetterValidator("a = 1 AND b = 'hello' AND c = TRUE");
    const target = { a: 0, b: "", c: false };
    setter.eval(target);
    assert.strictEqual(target.a, 1);
    assert.strictEqual(target.b, "hello");
    assert.strictEqual(target.c, true);
  }

  @test
  mergePreservesExistingMeta() {
    // Same-type merge (AND + AND) should push into existing children
    const v = new WebdaQL.QueryValidator("a = 1 AND b = 2");
    v.merge("c = 3", "AND");
    const expr = v.getExpression();
    assert.ok(expr instanceof WebdaQL.AndExpression);
    assert.strictEqual((<WebdaQL.AndExpression>expr).children.length, 3);
  }

  @test
  booleanLiterals() {
    const check = (query: string, target: any = {}) => new WebdaQL.QueryValidator(query).eval(target);
    assert.strictEqual(check("TRUE"), true);
    assert.strictEqual(check("FALSE"), false);
    assert.strictEqual(check("(TRUE)"), true);
    assert.strictEqual(check("TRUE AND x = 1", { x: 1 }), true);
    assert.strictEqual(check("TRUE AND x = 1", { x: 2 }), false);
    assert.strictEqual(check("FALSE OR x = 1", { x: 1 }), true);
    assert.strictEqual(check("FALSE AND x = 1", { x: 1 }), false);
    assert.strictEqual(check("TRUE OR x = 1", { x: 2 }), true);
    assert.strictEqual(check("x = 1 OR (y = 2 AND FALSE)", { y: 2 }), false);
  }

  @test
  booleanLiteralsFold() {
    // Store query translators only ever see the existing expression classes
    const all = WebdaQL.parse("TRUE").filter;
    assert.ok(all instanceof WebdaQL.AndExpression);
    assert.strictEqual(all.children.length, 0);
    assert.strictEqual(WebdaQL.parse("TRUE AND x = 1").filter.toString(), "x = 1");
    assert.ok(WebdaQL.parse("TRUE OR x = 1").filter instanceof WebdaQL.AndExpression);
    const none = WebdaQL.parse("FALSE").filter;
    assert.ok(none instanceof WebdaQL.BooleanExpression);
    assert.strictEqual(none.toString(), "FALSE");
    assert.strictEqual(WebdaQL.parse("x = 1 AND FALSE").filter.toString(), "FALSE");
  }

  @test
  bareAtomsAreSyntaxErrors() {
    assert.throws(() => new WebdaQL.QueryValidator("active"), SyntaxError);
    assert.throws(() => new WebdaQL.QueryValidator("42"), SyntaxError);
    assert.throws(() => new WebdaQL.QueryValidator("x = 1 AND 'a'"), SyntaxError);
  }

  @test
  partialValidatorWithBooleans() {
    // A missing attribute is a partial match, TRUE is folded away
    assert.ok(new WebdaQL.PartialValidator("TRUE AND x = 1").eval({}));
    assert.ok(!new WebdaQL.PartialValidator("FALSE").eval({}));
  }

  @test
  absentValuesFailComparisons() {
    const target = { a: null, zero: 0, empty: "", nested: {} };
    // A comparison needs a value: an absent attribute matches none, whatever the operator
    for (const attribute of ["missing", "a", "nested.missing", "missing.deep"]) {
      for (const query of [
        `${attribute} != ''`,
        `${attribute} != 'x'`,
        `${attribute} != 0`,
        `${attribute} = ''`,
        `${attribute} = 0`,
        `${attribute} = FALSE`,
        `${attribute} < 1`,
        `${attribute} <= 0`,
        `${attribute} > -1`,
        `${attribute} >= 0`,
        `${attribute} IN ['', 0, FALSE]`,
        `${attribute} LIKE '%'`,
        `${attribute} CONTAINS ''`
      ]) {
        assert.strictEqual(new WebdaQL.QueryValidator(query).eval(target), false, query);
      }
      assert.strictEqual(new WebdaQL.QueryValidator(`${attribute} IS NULL`).eval(target), true);
      assert.strictEqual(new WebdaQL.QueryValidator(`${attribute} != 'x' OR ${attribute} IS NULL`).eval(target), true);
    }
    // A value bound to null matches no attribute either
    const bound = new WebdaQL.ComparisonExpression("=", "a", null);
    assert.strictEqual(bound.eval(target), false);
    assert.strictEqual(bound.eval({}), false);
    // Present falsy values still compare
    for (const query of ["zero != 1", "zero = 0", "zero <= 0", "zero >= 0", "empty = ''", "empty != 'x'"]) {
      assert.strictEqual(new WebdaQL.QueryValidator(query).eval(target), true, query);
    }
  }

  @test
  pathsStopAtAValueThatHasNoAttribute() {
    const matches = (query: string, target: any) => new WebdaQL.QueryValidator(query).eval(target);
    // A falsy value on the path is not the value of the attribute under it
    assert.strictEqual(matches("a.b = 0", { a: 0 }), false);
    assert.strictEqual(matches("a.b = ''", { a: "" }), false);
    assert.strictEqual(matches("a.b = FALSE", { a: false }), false);
    assert.strictEqual(matches("a.b IS NULL", { a: 0 }), true);
    // A text or a number has no attribute
    assert.strictEqual(matches("a.length = 5", { a: "hello" }), false);
    assert.strictEqual(matches("a.b IS NULL", { a: 12 }), true);
    // Objects and lists still do
    assert.strictEqual(matches("a.b = 0", { a: { b: 0 } }), true);
    assert.strictEqual(matches("a.0 = 'x'", { a: ["x"] }), true);
    assert.strictEqual(WebdaQL.ComparisonExpression.getAttributeValue({ a: { b: false } }, ["a", "b"]), false);
    assert.strictEqual(WebdaQL.ComparisonExpression.getAttributeValue(undefined, ["a"]), undefined);
    assert.strictEqual(WebdaQL.ComparisonExpression.getAttributeValue(0, []), 0);
  }

  @test
  inAndContainsCompareLikeEquals() {
    const matches = (query: string, target: any) => new WebdaQL.QueryValidator(query).eval(target);
    // `=` compares a number with its text: IN and CONTAINS answer the same
    assert.strictEqual(matches("age = 18", { age: "18" }), true);
    assert.strictEqual(matches("age IN [18, 21]", { age: "18" }), true);
    assert.strictEqual(matches("age IN ['18']", { age: 18 }), true);
    assert.strictEqual(matches("age IN [19]", { age: "18" }), false);
    assert.strictEqual(matches("ages CONTAINS '18'", { ages: ["18"] }), true);
    assert.strictEqual(matches("ages CONTAINS '18'", { ages: [18, 19] }), true);
    assert.strictEqual(matches("ages CONTAINS '20'", { ages: [18] }), false);
    // An object is no text
    assert.strictEqual(matches("tags CONTAINS '[object Object]'", { tags: [{}] }), false);
    assert.strictEqual(matches("tag IN ['[object Object]']", { tag: {} }), false);
  }

  @test
  limitAndOffsetOfAMergedQuery() {
    const validator = new WebdaQL.QueryValidator("a = 1 LIMIT 10 OFFSET 'first'");
    assert.strictEqual(validator.getLimit(), 10);
    assert.strictEqual(validator.getOffset(), "first");
    validator.merge("LIMIT 50 OFFSET 'second'");
    assert.strictEqual(validator.getLimit(), 50);
    assert.strictEqual(validator.getOffset(), "second");
    assert.strictEqual(new WebdaQL.QueryValidator("a = 1").merge("b = 2").getLimit(), 1000);
    assert.strictEqual(new WebdaQL.QueryValidator("a = 1").merge("b = 2").getOffset(), "");
  }

  @test
  isNull() {
    const target = { a: null, b: "x", c: 0, d: false, e: "", nested: { f: null, g: 1 } };
    const cases: { [query: string]: boolean } = {
      "a IS NULL": true,
      "a IS NOT NULL": false,
      "missing IS NULL": true,
      "missing IS NOT NULL": false,
      "b IS NULL": false,
      "b IS NOT NULL": true,
      // Falsy values are not null
      "c IS NOT NULL": true,
      "d IS NOT NULL": true,
      "e IS NOT NULL": true,
      "nested.f IS NULL": true,
      "nested.g IS NOT NULL": true,
      "nested.missing.deep IS NULL": true,
      "a IS NULL AND b IS NOT NULL": true,
      "a IS NOT NULL OR b = 'x'": true
    };
    for (const [query, expected] of Object.entries(cases)) {
      assert.strictEqual(new WebdaQL.QueryValidator(query).eval(target), expected, query);
    }
    // Keywords only win on an exact match: identifiers starting with them still parse
    assert.ok(
      new WebdaQL.QueryValidator("notes IS NOT NULL AND isActive = TRUE AND nullable IS NULL").eval({
        notes: "n",
        isActive: true
      })
    );
    // NULL is not a value
    assert.throws(() => new WebdaQL.QueryValidator("a = NULL"), SyntaxError);
    assert.throws(() => new WebdaQL.QueryValidator("a IS 'x'"), SyntaxError);
  }

  @test
  isNullToString() {
    const expression = new WebdaQL.QueryValidator("a IS NULL AND b.c IS NOT NULL").getExpression();
    assert.strictEqual(expression.toString(), "a IS NULL AND b.c IS NOT NULL");
    const comparison = (<WebdaQL.AndExpression>expression).children[0] as WebdaQL.ComparisonExpression;
    assert.strictEqual(comparison.operator, "IS NULL");
    assert.deepStrictEqual(comparison.attribute, ["a"]);
    // The printed query parses back to the same expression
    assert.strictEqual(
      new WebdaQL.QueryValidator(expression.toString()).getExpression().toString(),
      expression.toString()
    );
    // Merging keeps the operators printable and parsable
    assert.strictEqual(
      WebdaQL.PrependCondition("a IS NULL ORDER BY a", "b IS NOT NULL"),
      "a IS NULL AND b IS NOT NULL ORDER BY a ASC"
    );
    const merged = new WebdaQL.QueryValidator("a IS NULL").merge("b IS NOT NULL", "OR").toString();
    assert.strictEqual(merged, "a IS NULL OR b IS NOT NULL");
    assert.ok(new WebdaQL.QueryValidator(merged).eval({ a: null }));
  }

  @test
  isNullPartial() {
    // A missing attribute is a partial match
    const validator = new WebdaQL.PartialValidator("a IS NOT NULL AND b IS NULL");
    assert.ok(validator.eval({}));
    assert.ok(validator.wasPartialMatch());
    assert.ok(!validator.eval({ a: null, b: null }));
    assert.ok(validator.eval({ a: 1, b: null }));
    assert.ok(!validator.eval({ a: 1, b: 2 }));
  }

  @test
  securityHardening() {
    assert.throws(() => new WebdaQL.QueryValidator(`a LIKE '${"a".repeat(513)}'`), /maximum length/);
    assert.throws(() => new WebdaQL.PartialValidator(`a LIKE '${"a".repeat(513)}'`), /maximum length/);
    assert.throws(
      () => new WebdaQL.ComparisonExpression("LIKE", "a", "a".repeat(513)).eval({ a: "a" }),
      /maximum length/
    );
    assert.strictEqual(WebdaQL.ComparisonExpression.getAttributeValue({ a: 1 }, ["constructor", "name"]), undefined);
    assert.strictEqual(WebdaQL.ComparisonExpression.getAttributeValue({ a: 1 }, ["__proto__", "toString"]), undefined);
    const target: any = {};
    new WebdaQL.ComparisonExpression("=", "constructor.prototype.polluted", "yes").setAttributeValue(target);
    assert.strictEqual(({} as any).polluted, undefined);
  }

  @test
  edgeCasesCoverage() {
    // NowValue.toString() without raw
    assert.strictEqual(new WebdaQL.NowValue(5000).toString(), "NOW('5s')");
    assert.strictEqual(new WebdaQL.NowValue(-5000).toString(), "NOW('-5s')");
    assert.strictEqual(new WebdaQL.NowValue(500).toString(), "NOW('500ms')");
    assert.strictEqual(new WebdaQL.NowValue(-500).toString(), "NOW('-500ms')");
    assert.throws(() => WebdaQL.parseDurationToMs(Infinity), /Invalid duration/);
    assert.throws(() => WebdaQL.parseDurationToMs("-"), /Invalid duration format/);
    assert.strictEqual(WebdaQL.unescapeStringLiteral("'abc\\'"), "abc\\");

    // visitNowFunction with integerLiteral, numberLiteral, parameter
    const qInt = new WebdaQL.QueryValidator("a = NOW(10)");
    assert.ok(qInt.isDynamic());
    const qNum = new WebdaQL.QueryValidator("a = NOW(1.5)");
    assert.ok(qNum.isDynamic());
    assert.throws(() => new WebdaQL.QueryValidator("a = NOW(?)"), /Unbound parameter/);

    // ComparisonExpression.isDynamic() with array containing DynamicValue
    const qInNow = new WebdaQL.QueryValidator("a IN [NOW()]");
    assert.ok(qInNow.isDynamic());

    // BooleanExpression.isDynamic() and foldLogical with only non-decisive booleans
    assert.strictEqual(new WebdaQL.BooleanExpression(true).isDynamic(), false);
    assert.strictEqual(WebdaQL.parse("TRUE AND TRUE").filter.toString(), "");
    assert.strictEqual(WebdaQL.parse("FALSE OR FALSE").filter.toString(), "FALSE");

    // QueryValidator.merge into DELETE/UPDATE with ORDER BY or OFFSET
    const delVal = new WebdaQL.QueryValidator("DELETE WHERE a = 1");
    assert.throws(() => delVal.merge("b = 2 ORDER BY b"), /take no ORDER BY or OFFSET/);

    // normalizeQuery edge cases
    assert.strictEqual(WebdaQL.normalizeQuery(WebdaQL.parse("a = NOW()")).toString(), "a = NOW()");
    assert.strictEqual(WebdaQL.normalizeQuery({ filter: new WebdaQL.BooleanExpression(true) }).toString(), "");
    assert.strictEqual(WebdaQL.normalizeQuery({ filter: new WebdaQL.BooleanExpression(false) }).toString(), "FALSE");
    assert.throws(
      () => WebdaQL.normalizeQuery({ filter: new WebdaQL.BooleanExpression("bad" as any) }),
      /Invalid expression in WebdaQL query/
    );
    const badAnd = new WebdaQL.AndExpression([]);
    (badAnd as any).children = null;
    assert.throws(() => WebdaQL.normalizeQuery({ filter: badAnd }), /Invalid expression in WebdaQL query/);
    const badCompOp = new WebdaQL.ComparisonExpression("=" as any, "a", 1);
    (badCompOp as any).operator = 123;
    assert.throws(() => WebdaQL.normalizeQuery({ filter: badCompOp }), /Invalid operator in WebdaQL query/);
    const badCompIn = new WebdaQL.ComparisonExpression("IN", "a", [] as any);
    assert.throws(() => WebdaQL.normalizeQuery({ filter: badCompIn }), /Invalid IN values in WebdaQL query/);
    const badCompLike = new WebdaQL.ComparisonExpression("LIKE", "a", 123 as any);
    assert.throws(() => WebdaQL.normalizeQuery({ filter: badCompLike }), /LIKE takes a string in WebdaQL query/);
    assert.throws(() => WebdaQL.normalizeQuery(null as any), /Invalid WebdaQL query object/);
    assert.throws(
      () => WebdaQL.normalizeQuery({ type: "UPDATE", assignments: [] } as any),
      /UPDATE needs at least one SET assignment/
    );
    assert.throws(
      () => WebdaQL.normalizeQuery({ type: "SELECT", fields: [] } as any),
      /Invalid SELECT field list in WebdaQL query/
    );
    assert.throws(
      () => WebdaQL.normalizeQuery({ filter: new WebdaQL.AndExpression([]), orderBy: "bad" as any }),
      /Invalid ORDER BY in WebdaQL query/
    );
    assert.strictEqual(
      WebdaQL.normalizeQuery({ filter: new WebdaQL.AndExpression([]), continuationToken: "tok" }).toString(),
      'OFFSET "tok"'
    );
    const badDyn = new WebdaQL.NowValue(0, "bad'syntax");
    Object.defineProperty(badDyn, "toString", { value: () => "(((" });
    assert.throws(
      () => WebdaQL.normalizeQuery({ filter: new WebdaQL.ComparisonExpression("=", "a", badDyn) }),
      /Invalid WebdaQL query object/
    );
  }

  @test
  comparisonWithoutValue() {
    // A missing value compares as 0
    assert.strictEqual(new WebdaQL.ComparisonExpression("<=", "a", null).eval({ a: 0 }), true);
    assert.strictEqual(new WebdaQL.ComparisonExpression(">=", "a", null).eval({ a: -1 }), false);
    assert.strictEqual(new WebdaQL.ComparisonExpression("<", "a", null).eval({ a: -1 }), true);
    assert.strictEqual(new WebdaQL.ComparisonExpression(">", "a", null).eval({ a: 1 }), true);
    assert.strictEqual(new WebdaQL.ComparisonExpression("=", "a", null).toStringValue(null), "NULL");
    assert.strictEqual(new WebdaQL.ComparisonExpression("=", "a", null).toString(), "a = NULL");

    // Dynamic values inside an IN set are resolved at evaluation time
    const now = Date.now();
    const inNow = new WebdaQL.ComparisonExpression("IN", "a", [new WebdaQL.NowValue(0), 1]);
    const values = inNow.value as number[];
    assert.strictEqual(values.length, 2);
    assert.ok(values[0] >= now && values[0] <= Date.now());
    assert.strictEqual(values[1], 1);
    assert.ok(inNow.eval({ a: 1 }));

    // Only an assignment sets the attribute
    const target: any = {};
    new WebdaQL.ComparisonExpression(">", "a.b", 1).setAttributeValue(target);
    assert.deepStrictEqual(target, {});
    new WebdaQL.ComparisonExpression("=", "a.b", 1).setAttributeValue(target);
    assert.deepStrictEqual(target, { a: { b: 1 } });
  }

  @test
  builderWithoutChildren() {
    // antlr leaves `children` undefined on an empty rule context
    const builder = new WebdaQL.ExpressionBuilder();
    builder.visitOrderExpression({} as any);
    assert.deepStrictEqual(builder.orderBy, []);
    assert.deepStrictEqual(builder.visitSetExpression({} as any), []);
    // Neither a statement nor a filter: an empty AND
    const query = builder.visitWebdaql({ statement: () => undefined, filterQuery: () => undefined } as any);
    assert.strictEqual(query.type, "SELECT");
    assert.ok(query.filter instanceof WebdaQL.AndExpression);
    assert.strictEqual(query.filter.toString(), "");
  }

  @test
  stringifyAndNormalizeFallbacks() {
    assert.strictEqual(
      WebdaQL.stringifyQuery({ type: "UPDATE", filter: new WebdaQL.AndExpression([]) }).trim(),
      "UPDATE SET"
    );
    assert.strictEqual(WebdaQL.checkFieldPath(["a", "b"]), "a.b");
    assert.throws(() => WebdaQL.checkFieldPath(42), /Invalid field path in WebdaQL query/);

    // A nested empty AND or OR matches everything
    assert.strictEqual(
      WebdaQL.normalizeQuery({
        filter: new WebdaQL.OrExpression([new WebdaQL.AndExpression([]), new WebdaQL.ComparisonExpression("=", "a", 1)])
      }).toString(),
      ""
    );
    // Without a raw value the resolved one is checked
    const noRaw = new WebdaQL.ComparisonExpression("=", "a", 1);
    (noRaw as any).rawValue = undefined;
    assert.throws(() => WebdaQL.normalizeQuery({ filter: noRaw }), /Invalid value in WebdaQL query: undefined/);
    assert.throws(
      () => WebdaQL.normalizeQuery({ filter: new WebdaQL.ComparisonExpression("IN", "a", "x" as any) }),
      /Invalid IN values in WebdaQL query/
    );
    assert.throws(
      () => WebdaQL.normalizeQuery({ type: "UPDATE", assignments: "a = 1" } as any),
      /UPDATE needs at least one SET assignment/
    );
    assert.throws(() => WebdaQL.normalizeQuery({ fields: "a" } as any), /Invalid SELECT field list in WebdaQL query/);
    // An empty ORDER BY and an empty continuation token print nothing
    assert.strictEqual(
      WebdaQL.normalizeQuery({
        filter: new WebdaQL.ComparisonExpression("=", "a", 1),
        orderBy: [],
        continuationToken: ""
      }).toString(),
      "a = 1"
    );
  }
}

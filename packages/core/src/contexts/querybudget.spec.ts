import { suite, test } from "@webda/test";
import { DEFAULT_QUERY_LIMITS, evaluationBudget, QueryCostError, QueryValidator } from "@webda/ql";
import * as assert from "assert";
import { countModelWithPermissions, queryModelWithPermissions } from "../models/permissions.js";
import { GlobalContext } from "./globalcontext.js";
import { renewQueryBudget, runWithQueryBudget, shareQueryBudget } from "./querybudget.js";

/** Characters of each stored text */
const TEXT_LENGTH = 50000;

/**
 * A model whose store evaluates the queries in the process, one row per page
 */
class ScannedModel {
  /** What a client sees of a row */
  static Metadata = {
    Identifier: "Test/Scanned",
    Schemas: { Output: { type: "object", properties: { uuid: { type: "string" }, text: { type: "string" } } } }
  };
  /** Pages read */
  static pages = 0;
  /**
   * Every row is refused, so that the query goes on with the next page
   * @returns false
   */
  static async canAct(): Promise<boolean> {
    return false;
  }
  /**
   * The permission query decides alone, so that a total can be given
   * @returns the permission query
   */
  static getPermissionQuery() {
    return { query: "TRUE", partial: false };
  }
  /**
   * Evaluate the query on one row
   * @param query - the query
   * @returns the row, and a token: the store never ends
   */
  static async query(query: string) {
    this.pages++;
    const row = { uuid: `r${this.pages}`, text: "a".repeat(TEXT_LENGTH) };
    // Another async step of the store still finds the budget of the request
    await Promise.resolve();
    return { results: new QueryValidator(query).eval(row) ? [row] : [], continuationToken: "next" };
  }
  /**
   * Evaluate the query on one row
   * @param query - the query
   * @returns the count
   */
  static async count(query: string) {
    return { value: (await this.query(query)).results.length, relation: "eq" };
  }
}

/**
 * A query reading the text of a row once per term, and matching it
 * @param terms - the number of LIKE
 * @returns the query
 */
const likes = (terms: number) =>
  `${Array.from({ length: terms }, (_, i) => `text LIKE '%b${i}%'`).join(" OR ")} OR uuid != ''`;

/**
 * A caller
 * @returns the context
 */
const caller = (): any => ({ getCurrentUserId: () => "u" });

@suite
class QueryBudgetTest {
  @test
  async boundsAClientRequestOverItsPages() {
    ScannedModel.pages = 0;
    // 5M steps per page: the refills stop on the budget, long before their own limits
    await assert.rejects(
      () => queryModelWithPermissions(ScannedModel, likes(50), caller()),
      (err: any) => err instanceof QueryCostError && err.getResponseCode() === 400
    );
    const affordable = Math.ceil(DEFAULT_QUERY_LIMITS.maxSteps / (50 * 2 * TEXT_LENGTH));
    assert.ok(ScannedModel.pages > 1 && ScannedModel.pages <= affordable, `${ScannedModel.pages} pages`);
  }

  @test
  async sharesTheBudgetBetweenTheQueriesOfARequest() {
    const context = caller();
    for (let i = 0; i < 4; i++) {
      assert.deepStrictEqual(await countModelWithPermissions(ScannedModel, likes(100), context), {
        value: 1,
        relation: "eq"
      });
    }
    await assert.rejects(() => countModelWithPermissions(ScannedModel, likes(200), context), QueryCostError);
    // Another request is not concerned
    assert.ok(await countModelWithPermissions(ScannedModel, likes(100), caller()));
    // A subscription starts a new unit of work with each event
    renewQueryBudget(context);
    assert.ok(await countModelWithPermissions(ScannedModel, likes(100), context));
  }

  @test
  anOperationSpendsTheBudgetOfItsRequest() {
    const request = {};
    const operation = {};
    shareQueryBudget(operation, request);
    const budget = runWithQueryBudget(request, () => evaluationBudget());
    assert.strictEqual(
      runWithQueryBudget(operation, () => evaluationBudget()),
      budget
    );
    // The global context never ends: it does not run out of steps
    const system = new GlobalContext();
    assert.notStrictEqual(
      runWithQueryBudget(system, () => evaluationBudget()),
      runWithQueryBudget(system, () => evaluationBudget())
    );
    // Outside of a client query, the queries of the application have their own
    assert.notStrictEqual(evaluationBudget(), budget);
  }
}

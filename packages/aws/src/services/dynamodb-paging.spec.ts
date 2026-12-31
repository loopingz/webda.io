import { queryModelWithPermissions, runWithInstanceStorage, runWithScanBudget, ScanBudget } from "@webda/core";
import * as WebdaQL from "@webda/ql";
import { describe, expect, it } from "vitest";
import { DynamoRepository } from "./dynamodb.service.js";

/** A model without metadata */
class Row {
  uuid!: string;
  /**
   * @param data - initial data
   */
  constructor(data?: any) {
    Object.assign(this, data);
  }
}

/**
 * DynamoDB client on a sorted array: `Limit` applies to the items read, before the filter, as the service does
 * @param size - number of items
 * @returns the repository and the requests it received
 */
function table(size: number) {
  const items = Array.from({ length: size }, (_, n) => ({
    uuid: `r${String(n).padStart(6, "0")}`,
    n,
    team: "a",
    tags: [`t${n % 7}`],
    label: `t${n % 7}`
  }));
  const requests: { read: number }[] = [];
  const run = async (params: any) => {
    expect(params.Limit).toBeGreaterThan(0);
    const start = params.ExclusiveStartKey ? items.findIndex(i => i.uuid === params.ExclusiveStartKey.uuid) + 1 : 0;
    const page = items.slice(start, start + params.Limit);
    requests.push({ read: page.length });
    const last = page.at(-1);
    const key = last && { uuid: last.uuid, ...(params.IndexName && { team: last.team, n: last.n }) };
    // "L" is the type CONTAINS asks of its attribute
    const wanted =
      params.FilterExpression &&
      Object.values(params.ExpressionAttributeValues)
        .filter(value => value !== "L")
        .at(-1);
    return {
      Items: page.filter(
        i => wanted === undefined || (typeof wanted === "string" ? i.tags.includes(wanted) : i.n === wanted)
      ),
      ScannedCount: page.length,
      LastEvaluatedKey: page.length === params.Limit ? key : undefined
    };
  };
  const repo = new DynamoRepository<any>(Row as any, ["uuid"], { scan: run, query: run } as any, "t", {
    teams: { key: "team", sort: "n" }
  } as any);
  return { repo, requests, read: () => requests.reduce((total, r) => total + r.read, 0) };
}

describe("DynamoRepository paging", () => {
  it("reads a filtered LIMIT 1 by pages, not item by item", async () => {
    const { repo, requests } = table(5000);
    const { results } = await repo.query("n = 4999 LIMIT 1");
    expect(results.map((r: any) => r.n)).toEqual([4999]);
    expect(requests.length).toBeLessThanOrEqual(7);
  });

  it("reads no more than the LIMIT without a filter", async () => {
    const { repo, requests } = table(5000);
    expect((await repo.query("LIMIT 3")).results).toHaveLength(3);
    expect(requests).toEqual([{ read: 3 }]);
  });

  it("continues after the last item returned, on the table and on an index", async () => {
    // The index is read by a query that compares its sort key
    for (const filter of ["tags CONTAINS 't3'", "label LIKE 't3%'", "team = 'a' AND n >= 0 AND label LIKE 't3%'"]) {
      const { repo } = table(600);
      const seen: number[] = [];
      let token: string | undefined;
      do {
        const page = await repo.query(`${filter} LIMIT 4${token ? ` OFFSET '${token}'` : ""}`);
        expect(page.results.length).toBeLessThanOrEqual(4);
        seen.push(...page.results.map((r: any) => r.n));
        token = page.continuationToken;
      } while (token);
      expect(seen).toEqual(Array.from({ length: 600 }, (_, n) => n).filter(n => n % 7 === 3));
    }
  });

  it("stops a client query at its budget, with a token", async () => {
    const { repo, requests, read } = table(50_000);
    const budget = new ScanBudget({ maxItems: 2500, maxTime: 600_000 });
    const page = await runWithScanBudget(budget, () => repo.query("n = 49999 LIMIT 1"));
    expect(page.results).toEqual([]);
    expect(page.continuationToken).toBeDefined();
    expect(read()).toBe(2500);
    expect(requests.length).toBeLessThanOrEqual(5);
    // The application is not limited: a first match is found wherever it is
    expect((await repo.query("n = 49999 LIMIT 1")).results).toHaveLength(1);
  });

  it("counts the items received when the service does not tell how many it read", async () => {
    const { repo } = table(50);
    const client = (repo as any).client;
    const scan = client.scan;
    client.scan = async (params: any) => ({ ...(await scan(params)), ScannedCount: undefined });
    const budget = new ScanBudget({ maxItems: 20, maxTime: 600_000 });
    const page = await runWithScanBudget(budget, () => repo.query("label LIKE 'none%' LIMIT 1"));
    expect(budget.used).toBe(20);
    expect(page.results).toEqual([]);
    expect(page.continuationToken).toBeDefined();
  });

  it("answers the same when nothing matches and when every row is refused", async () => {
    for (const [size, more] of [
      [500, false],
      [1500, false],
      [50_000, true]
    ] as const) {
      const { repo } = table(size);
      let filter = "";
      const model: any = {
        prototype: { canAct: () => true },
        getPermissionQuery: () => filter,
        query: async (q: string) => {
          const page = await repo.query(q);
          return { ...page, results: page.results.map((r: any) => Object.assign(r, { canAct: async () => false })) };
        }
      };
      for (filter of ["label LIKE 't3%'", "label LIKE 'none%'"]) {
        const core: any = { getService: () => ({ encrypt: async () => "sealed" }) };
        const page = await runWithInstanceStorage({ core }, () =>
          queryModelWithPermissions(model, "LIMIT 1", { getCurrentUserId: () => "u" } as any)
        );
        expect(page.results).toEqual([]);
        expect(page.continuationToken !== undefined, `${filter} on ${size}`).toBe(more);
      }
    }
  });

  it("returns no token for a filter matching nothing by construction", async () => {
    const { repo, requests } = table(10);
    const found = await repo.find({ filter: new WebdaQL.BooleanExpression(false), limit: 5 } as any);
    expect(found).toMatchObject({ results: [], tokens: [], continuationToken: undefined });
    expect(requests).toEqual([]);
  });
});

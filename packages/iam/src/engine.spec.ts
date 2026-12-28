import { suite, test } from "@webda/test";
import * as assert from "assert";
import * as casbin from "casbin";
import * as sinon from "sinon";
import { compileAttachments, compilePolicies, PolicyDocument } from "./compiler.js";
import { IAMRequestContext, PolicyEngine } from "./engine.js";

const policies: PolicyDocument[] = [
  {
    name: "TaskEditor",
    statements: [
      { effect: "allow", operations: ["Tasks.*"], condition: "r.ctx.input.status != 'archived'" },
      { effect: "deny", operations: ["Tasks.Delete"] }
    ]
  },
  { name: "ReadAll", statements: [{ effect: "allow", operations: ["*.Get", "*.Query"] }] },
  { name: "Everything", statements: [{ effect: "allow", operations: ["*"] }] },
  {
    name: "NoBigRefund",
    statements: [{ effect: "deny", operations: ["Billing.Refund"], condition: "r.ctx.input.amount > 1000" }]
  },
  {
    name: "OwnOnly",
    statements: [
      { effect: "allow", operations: ["Notes.Edit"], condition: "r.ctx.input.meta.owner == r.ctx.user.uuid" }
    ]
  },
  {
    name: "Office",
    statements: [
      {
        effect: "allow",
        operations: ["Office.*"],
        condition: "includes(r.ctx.user.groups, 'staff') && ipMatch(r.ctx.http.ip, '10.0.0.0/8')"
      }
    ]
  }
];

const ctx = (operationId: string, extra: Partial<IAMRequestContext> = {}): IAMRequestContext => ({
  operationId,
  probe: false,
  input: {},
  now: Date.now(),
  ...extra
});

@suite
class EngineTest {
  engine: PolicyEngine;

  async beforeEach() {
    const { rows } = compileAttachments(
      [
        { principal: "group:editors", policy: "TaskEditor" },
        { principal: "authenticated", policy: "ReadAll" },
        { principal: "user:root", policy: "Everything" },
        { principal: "user:root", policy: "NoBigRefund" },
        { principal: "group:writers", policy: "OwnOnly" },
        { principal: "group:staff", policy: "Office" }
      ],
      new Set(policies.map(p => p.name))
    );
    this.engine = await PolicyEngine.build(compilePolicies(policies), rows);
  }

  @test
  async implicitDeny() {
    assert.notStrictEqual(await this.engine.decide(["anonymous"], "Tasks.Update", ctx("Tasks.Update")), true);
    assert.match(String(await this.engine.decide(["anonymous"], "Tasks.Update", ctx("Tasks.Update"))), /implicit deny/);
  }

  @test
  async conditionsOnInput() {
    const editor = ["user:u1", "group:editors", "authenticated"];
    assert.strictEqual(
      await this.engine.decide(editor, "Tasks.Update", ctx("Tasks.Update", { input: { status: "draft" } })),
      true
    );
    assert.notStrictEqual(
      await this.engine.decide(editor, "Tasks.Update", ctx("Tasks.Update", { input: { status: "archived" } })),
      true
    );
  }

  @test
  async denyWins() {
    const editor = ["user:u1", "group:editors", "authenticated"];
    assert.notStrictEqual(await this.engine.decide(editor, "Tasks.Delete", ctx("Tasks.Delete")), true);
    const root = ["user:root", "authenticated"];
    assert.strictEqual(
      await this.engine.decide(root, "Billing.Refund", ctx("Billing.Refund", { input: { amount: 10 } })),
      true
    );
    assert.notStrictEqual(
      await this.engine.decide(root, "Billing.Refund", ctx("Billing.Refund", { input: { amount: 5000 } })),
      true
    );
  }

  @test
  async globBoundaries() {
    const editor = ["user:u1", "group:editors"];
    assert.notStrictEqual(
      await this.engine.decide(editor, "TasksAdmin.Get", ctx("TasksAdmin.Get", { input: { status: "x" } })),
      true
    );
    const reader = ["user:u2", "authenticated"];
    assert.strictEqual(await this.engine.decide(reader, "Anything.Get", ctx("Anything.Get")), true);
    assert.notStrictEqual(await this.engine.decide(reader, "Anything.Getter", ctx("Anything.Getter")), true);
    assert.strictEqual(await this.engine.decide(["user:root"], "Whatever.Op", ctx("Whatever.Op")), true);
  }

  @test
  async userAndHttpConditions() {
    const writer = ["user:w1", "group:writers"];
    const user = { uuid: "w1", groups: ["writers"], roles: [] };
    assert.strictEqual(
      await this.engine.decide(writer, "Notes.Edit", ctx("Notes.Edit", { user, input: { meta: { owner: "w1" } } })),
      true
    );
    assert.notStrictEqual(
      await this.engine.decide(writer, "Notes.Edit", ctx("Notes.Edit", { user, input: { meta: { owner: "x" } } })),
      true
    );
    const staff = { uuid: "s1", groups: ["staff"], roles: [] };
    const http = { method: "POST", ip: "10.1.2.3", host: "h" };
    assert.strictEqual(
      await this.engine.decide(["user:s1", "group:staff"], "Office.Open", ctx("Office.Open", { user: staff, http })),
      true
    );
    assert.notStrictEqual(
      await this.engine.decide(
        ["user:s1", "group:staff"],
        "Office.Open",
        ctx("Office.Open", { user: staff, http: { ...http, ip: "8.8.8.8" } })
      ),
      true
    );
  }

  @test
  async conditionErrorIsARefusal() {
    const writer = ["user:w1", "group:writers"];
    const user = { uuid: "w1", groups: ["writers"], roles: [] };
    // r.ctx.input.meta is absent: the condition cannot be evaluated and the allow does not apply
    const decision = await this.engine.decide(writer, "Notes.Edit", ctx("Notes.Edit", { user, input: {} }));
    assert.notStrictEqual(decision, true);
  }

  @test
  async probeMode() {
    const editor = ["user:u1", "group:editors"];
    // Input-dependent allow matches in probe mode
    assert.strictEqual(
      await this.engine.decide(editor, "Tasks.Update", ctx("Tasks.Update", { probe: true, input: undefined })),
      true
    );
    // Unconditional deny still applies
    assert.notStrictEqual(
      await this.engine.decide(editor, "Tasks.Delete", ctx("Tasks.Delete", { probe: true, input: undefined })),
      true
    );
    // Input-dependent deny does not hide the operation
    assert.strictEqual(
      await this.engine.decide(
        ["user:root"],
        "Billing.Refund",
        ctx("Billing.Refund", { probe: true, input: undefined })
      ),
      true
    );
  }

  @test
  async emptyEngine() {
    const engine = await PolicyEngine.build([], []);
    assert.notStrictEqual(await engine.decide(["user:x"], "A.B", ctx("A.B")), true);
    const orig = casbin.Enforcer.prototype.addFunction;
    const stub = sinon.stub(casbin.Enforcer.prototype, "addFunction").callsFake(async function mockAddFunction(
      this: any,
      name,
      fn
    ) {
      const res = await orig.call(this, name, fn);
      if (name === "attached") {
        this.fm = undefined;
      }
      return res;
    });
    try {
      await assert.rejects(() => PolicyEngine.build([], []), /Cannot install the IAM globMatch in Casbin/);
    } finally {
      stub.restore();
    }
  }

  async nonBooleanEngine() {
    const docs: PolicyDocument[] = [
      { name: "All", statements: [{ effect: "allow", operations: ["*"] }] },
      { name: "Force", statements: [{ effect: "deny", operations: ["Ops.Run"], condition: "r.ctx.input.force" }] },
      {
        name: "Flag",
        statements: [
          { effect: "deny", operations: ["Ops.Flag"], condition: "r.ctx.input.amount > 1000 || r.ctx.input.flag" }
        ]
      },
      { name: "Num", statements: [{ effect: "allow", operations: ["Num.Do"], condition: "r.ctx.input.n" }] }
    ];
    const { rows } = compileAttachments(
      [
        { principal: "user:a", policy: "All" },
        { principal: "user:a", policy: "Force" },
        { principal: "user:a", policy: "Flag" },
        { principal: "user:b", policy: "Num" }
      ],
      new Set(docs.map(d => d.name))
    );
    return PolicyEngine.build(compilePolicies(docs), rows);
  }

  @test
  async aDenyThatIsNotABooleanApplies() {
    const engine = await this.nonBooleanEngine();
    const run = (input: any) => engine.decide(["user:a"], "Ops.Run", ctx("Ops.Run", { input }));
    for (const input of [{ force: true }, { force: 2 }, { force: "yes" }, { force: 0 }, { force: null }, {}]) {
      assert.match(String(await run(input)), /denied by/, JSON.stringify(input));
    }
    assert.strictEqual(await run({ force: false }), true);
    const flag = (input: any) => engine.decide(["user:a"], "Ops.Flag", ctx("Ops.Flag", { input }));
    assert.strictEqual(await flag({ amount: 1, flag: false }), true);
    for (const input of [{ amount: 1, flag: 2 }, { amount: 1 }, { flag: false }, { amount: "5000", flag: false }]) {
      assert.match(String(await flag(input)), /denied by/, JSON.stringify(input));
    }
  }

  @test
  async anAllowThatIsNotABooleanDoesNotApply() {
    const engine = await this.nonBooleanEngine();
    const num = (n: any) => engine.decide(["user:b"], "Num.Do", ctx("Num.Do", { input: { n } }));
    assert.strictEqual(await num(true), true);
    for (const n of [3, 0, "yes", [true], {}, null, undefined, false]) {
      assert.strictEqual(await num(n), "implicit deny", JSON.stringify(n));
    }
  }

  @test
  async anAllowThatCannotBeEvaluatedLeavesOtherStatementsDecide() {
    const docs: PolicyDocument[] = [
      {
        name: "Local",
        statements: [{ effect: "allow", operations: ["*"], condition: "ipMatch(r.ctx.http.ip, '10.0.0.0/8')" }]
      },
      {
        name: "Staff",
        statements: [{ effect: "allow", operations: ["*"], condition: "includes(r.ctx.user.groups, 'staff')" }]
      }
    ];
    const { rows } = compileAttachments(
      [
        { principal: "authenticated", policy: "Local" },
        { principal: "authenticated", policy: "Staff" }
      ],
      new Set(docs.map(d => d.name))
    );
    const engine = await PolicyEngine.build(compilePolicies(docs), rows);
    const user = (groups: string[]) => ({ uuid: "u", groups, roles: [] });
    // No HTTP request: the first statement cannot be evaluated, the second one decides
    assert.strictEqual(await engine.decide(["authenticated"], "A.B", ctx("A.B", { user: user(["staff"]) })), true);
    assert.strictEqual(await engine.decide(["authenticated"], "A.B", ctx("A.B", { user: user([]) })), "implicit deny");
  }

  @test
  async anEnforcerFailureIsARefusal() {
    const stub = sinon.stub((this.engine as any).enforcer, "enforceEx");
    stub.onFirstCall().rejects(new Error("broken"));
    stub.onSecondCall().callsFake(async () => {
      throw "text";
    });
    assert.strictEqual(await this.engine.decide(["user:root"], "A.B", ctx("A.B")), "condition error: broken");
    assert.strictEqual(await this.engine.decide(["user:root"], "A.B", ctx("A.B")), "condition error: text");
  }

  @test
  async aCallWithoutInputIsRefusedByAnInputCondition() {
    // The call of an operation that consumes a stream: unlike a probe, the condition is not skipped
    const refused = await this.engine.decide(
      ["user:root"],
      "Billing.Refund",
      ctx("Billing.Refund", { input: undefined })
    );
    assert.match(String(refused), /denied by/);
    assert.strictEqual(
      await this.engine.decide(["user:root"], "Tasks.Update", ctx("Tasks.Update", { input: undefined })),
      true
    );
  }
}

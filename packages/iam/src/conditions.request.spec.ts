import {
  callOperation,
  OperationContext,
  registerOperation,
  registerSchema,
  Service,
  unregisterOperationAuthorizer,
  useApplication,
  useCore,
  WebdaError
} from "@webda/core";
import { suite, test } from "@webda/test";
import * as assert from "assert";
import { IAMTest } from "../test/fixture.js";
import { IAMService } from "./iam.service.js";

/**
 * Operation context with a stubbed user, a JSON body and a session
 */
class RequestContext extends OperationContext {
  constructor(
    protected user: { uuid: string; groups?: string[] },
    protected body?: any,
    protected stubSession: any = {}
  ) {
    super();
  }
  getCurrentUserId(): any {
    return this.user.uuid;
  }
  async getCurrentUser(): Promise<any> {
    return { getGroups: () => this.user.groups ?? [], getRoles: () => [] };
  }
  getSession<K>(): K {
    return this.stubSession;
  }
  async getRawInputAsString(): Promise<string> {
    return this.body === undefined ? "" : JSON.stringify(this.body);
  }
  async getRawInput(): Promise<Buffer> {
    return Buffer.from(await this.getRawInputAsString());
  }
}

/**
 * Service implementing the test operations
 */
class PayOps extends Service {
  async run(): Promise<string> {
    return "ok";
  }
}

const INPUT_SCHEMA = {
  type: "object",
  properties: {
    amount: { type: ["number", "null"] },
    tenant: { type: ["string", "null"] },
    tags: {}
  }
};
let schemaRegistered = false;

const POLICIES = [
  {
    name: "Teller",
    statements: [
      { effect: "allow", operations: ["Pay.*"] },
      { effect: "deny", operations: ["Pay.Transfer"], condition: "r.ctx.input.amount > 1000" },
      {
        effect: "deny",
        operations: ["Pay.Optional"],
        condition: "r.ctx.input.amount != null && r.ctx.input.amount > 1000"
      }
    ]
  },
  { name: "Small", statements: [{ effect: "allow", operations: ["Pay.Small"], condition: "r.ctx.input.amount < 10" }] },
  {
    name: "Tenant",
    statements: [
      { effect: "allow", operations: ["Pay.Tenant"], condition: "r.ctx.input.tenant == r.ctx.session.tenant" }
    ]
  },
  {
    name: "Tagged",
    statements: [{ effect: "allow", operations: ["Pay.Tagged"], condition: "r.ctx.input.tags.length == 2" }]
  }
];

@suite
class ConditionsRequestTest extends IAMTest {
  service: IAMService;

  async beforeEach() {
    await super.beforeEach();
    useCore().getServices()["PayOps"] ??= new PayOps("PayOps", {} as any);
    useApplication<any>().getSchemas()["iamtest.pay"] = INPUT_SCHEMA;
    if (!schemaRegistered) {
      registerSchema("iamtest.pay", INPUT_SCHEMA);
      schemaRegistered = true;
    }
    for (const id of ["Pay.Transfer", "Pay.Optional", "Pay.Small", "Pay.Tenant", "Pay.Tagged"]) {
      registerOperation(id, { service: "PayOps", method: "run", input: "iamtest.pay", output: "void" } as any);
    }
    this.service = await this.addService(
      IAMService,
      {
        type: "Webda/IAMService",
        reloadDelay: 0,
        reloadInterval: 0,
        scope: ["Pay.*"],
        policies: POLICIES as any,
        attachments: { "group:tellers": ["Teller"], authenticated: ["Small", "Tenant", "Tagged"] }
      },
      "IAM"
    );
  }

  async afterEach() {
    await this.service.stop();
    unregisterOperationAuthorizer((this.service as any).authorizer);
    delete useCore().getServices()["IAM"];
  }

  /**
   * Call an operation
   * @param operationId - the operation
   * @param body - the JSON body, undefined for none
   * @param session - the session content
   * @param groups - the caller groups
   * @returns true when the call ran, false when IAM refused it
   */
  async allowed(operationId: string, body: any, session: any = {}, groups: string[] = []): Promise<boolean> {
    const ctx = new RequestContext({ uuid: "u1", groups }, body, session);
    await ctx.init();
    try {
      await callOperation(ctx, operationId);
      return true;
    } catch (err) {
      assert.ok(err instanceof WebdaError.Forbidden, String(err));
      return false;
    }
  }

  @test
  async aDenyOnAnAbsentAttributeApplies() {
    const teller = ["tellers"];
    assert.strictEqual(await this.allowed("Pay.Transfer", { amount: 10 }, {}, teller), true);
    assert.strictEqual(await this.allowed("Pay.Transfer", { amount: 5000 }, {}, teller), false);
    for (const body of [{}, { amount: null }, undefined]) {
      assert.strictEqual(await this.allowed("Pay.Transfer", body, {}, teller), false, JSON.stringify(body));
    }
  }

  @test
  async anExplicitNullTestLetsAnAbsentAttributeThrough() {
    const teller = ["tellers"];
    for (const body of [{}, { amount: null }, { amount: 10 }]) {
      assert.strictEqual(await this.allowed("Pay.Optional", body, {}, teller), true, JSON.stringify(body));
    }
    assert.strictEqual(await this.allowed("Pay.Optional", { amount: 5000 }, {}, teller), false);
  }

  @test
  async anAllowOnANullAttributeDoesNotApply() {
    assert.strictEqual(await this.allowed("Pay.Small", { amount: 5 }), true);
    for (const body of [{ amount: 50 }, { amount: null }, {}]) {
      assert.strictEqual(await this.allowed("Pay.Small", body), false, JSON.stringify(body));
    }
  }

  @test
  async twoAbsentValuesAreNotEqual() {
    assert.strictEqual(await this.allowed("Pay.Tenant", { tenant: "acme" }, { tenant: "acme" }), true);
    assert.strictEqual(await this.allowed("Pay.Tenant", { tenant: "other" }, { tenant: "acme" }), false);
    assert.strictEqual(await this.allowed("Pay.Tenant", {}, {}), false);
    assert.strictEqual(await this.allowed("Pay.Tenant", { tenant: null }, {}), false);
    assert.strictEqual(await this.allowed("Pay.Tenant", { tenant: null }, { tenant: null }), false);
  }

  @test
  async aPathDoesNotReadBuiltInMembersOfACallerValue() {
    assert.strictEqual(await this.allowed("Pay.Tagged", { tags: ["a", "b"] }), true);
    assert.strictEqual(await this.allowed("Pay.Tagged", { tags: "ab" }), false);
    assert.strictEqual(await this.allowed("Pay.Tagged", { tags: ["a"] }), false);
  }
}

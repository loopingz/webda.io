import { WebdaError } from "@webda/core";
import { Enforcer, newEnforcer, newModelFromString } from "casbin";
import { FORMER_APP, AttachmentRow, PolicyRow } from "./compiler.js";
import { CompiledCondition, compileCondition, evaluateCondition } from "./conditions.js";
import { iamGlobMatch } from "./glob.js";

/**
 * Casbin model: deny wins, implicit deny; `attached` resolves policy attachments, `skipInput` implements probe mode,
 * `condition` evaluates the statement condition
 */
export const CASBIN_MODEL = `
[request_definition]
r = sub, op, ctx

[policy_definition]
p = sub, op, eft, cond, probe

[role_definition]
g = _, _

[policy_effect]
e = some(where (p.eft == allow)) && !some(where (p.eft == deny))

[matchers]
m = attached(r.sub, p.sub) && globMatch(r.op, p.op) && (skipInput(r.ctx, p.probe) ? p.eft == "allow" : condition(r.ctx, p.cond, p.eft))
`;

/**
 * The `r.ctx` object conditions read
 */
export interface IAMRequestContext {
  /**
   * Operation ID
   */
  operationId: string;
  /**
   * Whether probe is enabled
   */
  probe: boolean;
  /**
   * User
   */
  user?: { uuid: string; groups: string[]; roles: string[] };
  /**
   * Application (workload identity) of an application session
   */
  application?: {
    principal: string;
    issuer: string;
    subject: string;
    groups: string[];
    claims: Record<string, unknown>;
  };
  /**
   * Session
   */
  session?: any;
  /**
   * Input
   */
  input?: any;
  /**
   * HTTP
   */
  http?: { method: string; ip: string; host: string };
  /**
   * Now
   */
  now: number;
}

/**
 * An immutable snapshot of the compiled policies
 */
export class PolicyEngine {
  /**
   * Create a new PolicyEngine instance
   * @param enforcer - the Casbin enforcer
   * @param hasFormerApps - true when it needs the former names of the applications among the principals
   */
  private constructor(
    protected enforcer: Enforcer,
    readonly hasFormerApps: boolean
  ) {}

  /**
   * Build an engine from compiled rows
   * @param policies - the `p` rows
   * @param attachments - the `g` rows
   * @returns the engine
   */
  static async build(policies: PolicyRow[], attachments: AttachmentRow[]): Promise<PolicyEngine> {
    // Matcher functions run synchronously: attachments are resolved from this map, built from the same g rows
    const links = new Map<string, Set<string>>();
    for (const [principal, sub] of attachments) {
      const principals = links.get(sub) ?? new Set<string>();
      principals.add(principal);
      links.set(sub, principals);
    }
    const enforcer = await newEnforcer(newModelFromString(CASBIN_MODEL));
    await enforcer.addFunction("attached", (principals: string[], sub: string) =>
      Array.isArray(principals) ? principals.some(principal => links.get(sub)?.has(principal)) : false
    );
    // Replace Casbin's minimatch globMatch: brace expansion and backtracking are a CPU DoS with caller patterns.
    // Enforcer.addFunction never replaces a built-in, so the function map is updated directly and checked
    const functions: Map<string, unknown> | undefined = (enforcer as any).fm?.getFunctions?.();
    functions?.set("globMatch", iamGlobMatch);
    if (functions?.get("globMatch") !== iamGlobMatch) {
      throw new WebdaError.CodeError("IAM_ERROR", "Cannot install the IAM globMatch in Casbin");
    }
    await enforcer.addFunction(
      "skipInput",
      (ctx: IAMRequestContext, probe: string) => ctx?.probe === true && probe === "input"
    );
    const conditions = new Map<string, CompiledCondition>();
    for (const row of policies) {
      conditions.set(row[3], compileCondition(row[3]));
    }
    // A condition that cannot be evaluated fails closed: the deny applies, the allow does not
    await enforcer.addFunction("condition", (ctx: IAMRequestContext, cond: string, eft: string) => {
      return evaluateCondition(conditions.get(cond)!, ctx) ?? eft === "deny";
    });
    if (policies.length) {
      await enforcer.addPolicies(policies);
    }
    if (attachments.length) {
      await enforcer.addGroupingPolicies(attachments);
    }
    return new PolicyEngine(
      enforcer,
      attachments.some(([principal]) => principal.startsWith(FORMER_APP))
    );
  }

  /**
   * Decide whether principals may call an operation
   * @param principals - the caller principals
   * @param operationId - the operation id
   * @param ctx - the request context
   * @returns true when allowed, otherwise the refusal reason; an evaluation error is a refusal
   */
  async decide(principals: string[], operationId: string, ctx: IAMRequestContext): Promise<true | string> {
    try {
      const [allowed, explain] = await this.enforcer.enforceEx(principals, operationId, ctx);
      if (allowed) {
        return true;
      }
      return explain?.length ? `denied by ${explain.join(", ")}` : "implicit deny";
    } catch (err) {
      return `condition error: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
}

import { analyzeCondition, PolicyCompileError } from "./conditions.js";
import { OPERATION_PATTERN } from "./glob.js";

/**
 * One statement of a policy
 */
export interface PolicyStatement {
  /**
   * Optional statement identifier
   */
  sid?: string;
  /**
   * Allow or deny: a matching deny wins
   */
  effect: "allow" | "deny";
  /**
   * Glob patterns on operation ids: "Tasks.*", "*.Get", "*"
   */
  operations: string[];
  /**
   * Casbin expression over `r.ctx`; omitted means always
   */
  condition?: string;
}

/**
 * An IAM policy document
 */
export interface PolicyDocument {
  /**
   * Unique policy name
   */
  name: string;
  /**
   * Human description
   */
  description?: string;
  /**
   * Statements of the policy
   */
  statements: PolicyStatement[];
}

/**
 * Attachment of a policy to a principal
 */
export interface PolicyAttachment {
  /**
   * `user:<uuid>`, `group:<name>`, `authenticated` or `anonymous`
   */
  principal: string;
  /**
   * Policy name
   */
  policy: string;
}

/**
 * A Casbin `p` row: subject, operation pattern, effect, condition, probe flag
 */
export type PolicyRow = [sub: string, op: string, eft: "allow" | "deny", cond: string, probe: "input" | ""];

/**
 * A Casbin `g` row: principal, policy subject
 */
export type AttachmentRow = [principal: string, sub: string];

const PRINCIPAL = /^(user:.+|group:.+|app:.+|app-group:.+|app-issuer:.+|authenticated|authenticated-app|anonymous)$/;

/**
 * Return the Casbin subject of a policy
 * @param name - the policy name
 * @returns the Casbin subject of a policy
 */
export function policySubject(name: string): string {
  return `policy:${name}`;
}

/**
 * Check whether valid principal
 * @param principal - the principal
 * @returns true for `user:<id>`, `group:<name>`, `app:<name>`, `app-group:<name>`, `app-issuer:<issuer>`,
 * `authenticated`, `authenticated-app` or `anonymous`
 */
export function isValidPrincipal(principal: string): boolean {
  return typeof principal === "string" && PRINCIPAL.test(principal);
}

/**
 * Validate a list of statements
 * @param statements - the statements to check
 * @returns the statements
 * @throws PolicyCompileError when invalid
 */
export function validateStatements(statements: unknown): PolicyStatement[] {
  if (!Array.isArray(statements)) {
    throw new PolicyCompileError("statements must be an array");
  }
  statements.forEach((statement: any, index) => {
    const where = `statement ${statement?.sid ?? index}`;
    if (statement?.effect !== "allow" && statement?.effect !== "deny") {
      throw new PolicyCompileError(`${where}: effect must be 'allow' or 'deny'`);
    }
    if (
      !Array.isArray(statement.operations) ||
      statement.operations.length === 0 ||
      statement.operations.some((op: unknown) => typeof op !== "string" || op === "")
    ) {
      throw new PolicyCompileError(`${where}: operations must be a non-empty list of patterns`);
    }
    const invalid = statement.operations.find((op: string) => !OPERATION_PATTERN.test(op));
    if (invalid !== undefined) {
      throw new PolicyCompileError(`${where}: invalid operation pattern ${JSON.stringify(invalid)}`);
    }
    if (statement.condition !== undefined) {
      if (typeof statement.condition !== "string") {
        throw new PolicyCompileError(`${where}: condition must be a string`);
      }
      try {
        analyzeCondition(statement.condition);
      } catch (err) {
        throw new PolicyCompileError(`${where}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  });
  return statements as PolicyStatement[];
}

/**
 * Validate a policy document
 * @param doc - the document
 * @returns the document
 * @throws PolicyCompileError when invalid
 */
export function validatePolicyDocument(doc: unknown): PolicyDocument {
  const policy = doc as PolicyDocument;
  if (typeof policy?.name !== "string" || policy.name === "") {
    throw new PolicyCompileError("Policy name is required");
  }
  try {
    validateStatements(policy.statements);
  } catch (err) {
    throw new PolicyCompileError(`Policy ${policy.name}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return policy;
}

/**
 * Compile policy documents into deduplicated Casbin `p` rows
 * @param docs - the documents
 * @returns the rows
 * @throws PolicyCompileError for an invalid document or a duplicate name
 */
export function compilePolicies(docs: PolicyDocument[]): PolicyRow[] {
  const names = new Set<string>();
  const rows = new Map<string, PolicyRow>();
  for (const doc of docs) {
    validatePolicyDocument(doc);
    if (names.has(doc.name)) {
      throw new PolicyCompileError(`Duplicate policy name ${doc.name}`);
    }
    names.add(doc.name);
    for (const statement of doc.statements) {
      const condition = statement.condition?.trim() || "true";
      const probe = statement.condition && analyzeCondition(statement.condition).readsInput ? "input" : "";
      for (const operation of statement.operations) {
        const row: PolicyRow = [policySubject(doc.name), operation, statement.effect, condition, probe];
        rows.set(JSON.stringify(row), row);
      }
    }
  }
  return [...rows.values()];
}

/**
 * Return the attachments
 * @param config - principal to policy names, as in the IAMService parameters
 * @returns the attachments
 */
export function attachmentsFromConfig(config: Record<string, string[]>): PolicyAttachment[] {
  return Object.entries(config ?? {}).flatMap(([principal, policies]) =>
    (policies ?? []).map(policy => ({ principal, policy }))
  );
}

/**
 * Prefix of the names an application had before its principal started with the namespace of its issuer. Not a valid
 * principal: only {@link formerDenies} attaches policies to it
 */
export const FORMER_APP = "former-app:";

/**
 * Whether an attachment names an application without the namespace of its issuer
 * @param principal - the attached principal
 * @param namespaces - namespaces of the applications
 * @returns true for `app:<name>` when the name does not start with one of the namespaces; false without namespaces
 */
export function isFormerPrincipal(principal: string, namespaces: Set<string>): boolean {
  if (!namespaces.size || typeof principal !== "string" || !principal.startsWith("app:")) {
    return false;
  }
  const name = principal.substring(4);
  const separator = name.indexOf("/");
  return separator < 0 || !namespaces.has(name.substring(0, separator));
}

/**
 * Names an application may have had before its principal started with the namespace of its issuer: its name in the
 * namespace, after the namespace, and its subject, with the characters that were replaced
 * @param principal - the principal, `<namespace>/<name>`
 * @param subject - the subject of its token
 * @returns the names, as {@link FORMER_APP} principals
 */
export function formerPrincipals(principal: string, subject?: string): string[] {
  const separator = principal.indexOf("/");
  const names = [subject];
  if (separator >= 0) {
    let name = principal.substring(separator + 1);
    try {
      name = decodeURIComponent(name);
    } catch {
      // Not encoded by the OIDCVerifier: taken as it is
    }
    names.push(name, `${principal.substring(0, separator)}:${name}`);
  }
  return [
    ...new Set(
      names
        .filter(name => name)
        .map(name => `${FORMER_APP}${name!.replace(/[^A-Za-z0-9:._/@-]/g, "_").replace(/^app:/, "")}`)
    )
  ];
}

/**
 * Keep the `deny` statements of the attachments that still use a former name: they are attached to that name, apart
 * from the `allow` ones, which give nothing any more
 * @param attachments - the attachments to former names
 * @param rows - the compiled policies
 * @returns the rows to add
 */
export function formerDenies(
  attachments: PolicyAttachment[],
  rows: PolicyRow[]
): { rows: PolicyRow[]; links: AttachmentRow[] } {
  const links = new Map<string, AttachmentRow>();
  const denies = new Map<string, PolicyRow>();
  for (const { principal, policy } of attachments) {
    const subject = policySubject(policy);
    const former = `former-${subject}`;
    for (const [sub, op, effect, condition, probe] of rows) {
      if (sub !== subject || effect !== "deny") continue;
      const row: PolicyRow = [former, op, effect, condition, probe];
      denies.set(JSON.stringify(row), row);
      const link: AttachmentRow = [`${FORMER_APP}${principal.substring(4).replace(/^app:/, "")}`, former];
      links.set(JSON.stringify(link), link);
    }
  }
  return { rows: [...denies.values()], links: [...links.values()] };
}

/**
 * Compile attachments into deduplicated Casbin `g` rows
 * @param attachments - the attachments
 * @param known - the names of existing policies
 * @returns the rows, and the attachments ignored (unknown policy or invalid principal)
 */
export function compileAttachments(
  attachments: PolicyAttachment[],
  known: Set<string>
): { rows: AttachmentRow[]; ignored: PolicyAttachment[] } {
  const rows = new Map<string, AttachmentRow>();
  const ignored: PolicyAttachment[] = [];
  for (const attachment of attachments) {
    if (!isValidPrincipal(attachment.principal) || !known.has(attachment.policy)) {
      ignored.push(attachment);
      continue;
    }
    const row: AttachmentRow = [attachment.principal, policySubject(attachment.policy)];
    rows.set(JSON.stringify(row), row);
  }
  return { rows: [...rows.values()], ignored };
}

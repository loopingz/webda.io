import { withStoredForm } from "@webda/models";
import { useApplication } from "../../application/hooks.js";
import { runAsSystem } from "../../contexts/execution.js";
import { useCore } from "../../core/hooks.js";
import { EncryptedField } from "../../models/encrypted.model.js";
import {
  ENCRYPTED_PREFIX,
  REENCRYPTION_ATTEMPTS,
  REENCRYPTION_FAILURES,
  REENCRYPTION_PASSES,
  type ReencryptionFailure,
  type ReencryptionReport
} from "./types.js";

/**
 * Reason of a failure, without the content a JSON error quotes
 * @param err - the error
 * @returns the reason
 */
export function failureReason(err: any): string {
  return err instanceof SyntaxError ? "invalid content" : `${err?.message}`;
}

/**
 * Find the encrypted values of a record as it is stored
 * @param record - the record
 * @returns their paths and values
 */
export function findEncryptedValues(record: any): { path: (string | number)[]; ciphertext: unknown }[] {
  const found: { path: (string | number)[]; ciphertext: unknown }[] = [];
  // The JSON form has no cycle and no accessor: its paths are the stored ones
  const pending: { path: (string | number)[]; value: any }[] = [
    { path: [], value: withStoredForm(() => JSON.parse(JSON.stringify(record))) }
  ];
  while (pending.length) {
    const { path, value } = pending.pop()!;
    if (value === null || typeof value !== "object") {
      continue;
    }
    if (Object.hasOwn(value, "__ciphertext")) {
      // eslint-disable-next-line webda/no-critical-read -- key rotation moves the stored ciphertext as it is
      const { __ciphertext: ciphertext } = value;
      if (ciphertext) {
        found.push({ path, ciphertext });
      }
      continue;
    }
    for (const key of Object.keys(value)) {
      pending.push({ path: [...path, Array.isArray(value) ? Number(key) : key], value: value[key] });
    }
  }
  return found;
}

/**
 * What an encrypted field is bound to: its model, the key of its record and its path in the record
 *
 * The first context is the one to encrypt with. The next ones accept the values encrypted when the model had
 * another name (its `@WebdaAlias`, or a model it extends and replaces), then weaker bindings: before the record
 * had a key, or outside of a model.
 * @param instance - the model instance holding the field
 * @param path - path of the field in the instance, dot separated
 * @returns the contexts to try, the strongest first
 */
export function getFieldContexts(this: any, instance: any, path: string): (string | undefined)[] {
  const model = instance ? useApplication().getModelId(instance) : undefined;
  if (!model) {
    return [undefined];
  }
  const names = new Set<string>([model]);
  for (let clazz = instance.constructor; clazz && clazz !== Function.prototype; clazz = Object.getPrototypeOf(clazz)) {
    const metadata = Object.hasOwn(clazz, "Metadata") ? clazz.Metadata : {};
    [metadata.Identifier, ...(metadata.Aliases ?? [])].filter(name => name).forEach(name => names.add(name));
  }
  let key: unknown;
  try {
    key = instance.getPrimaryKey();
  } catch {
    // No key yet
  }
  const bind = (record: string) => [...names].map(name => `field|${name}|${record}|${path}`);
  const keyed = key !== undefined && key !== null && key !== "";
  return [
    ...(keyed ? bind(JSON.stringify(key)) : []),
    ...bind(""),
    ...(this.parameters.legacyEncryption === true ? [undefined] : [])
  ];
}

/**
 * Decrypt a value bound to one of several contexts
 * @param token - the encrypted value
 * @param contexts - the contexts to try, the one to bind to first
 * @returns the value, the context it is bound to, whether it must be encrypted again with the first context, and
 * whether only its key changes then
 */
export async function decryptField(
  this: any,
  token: string,
  contexts: (string | undefined)[]
): Promise<{ value: any; context?: string; outdated: boolean; rekey: boolean }> {
  let failure: unknown;
  let hasFailure = false;
  for (const context of contexts) {
    try {
      const value = await this.decrypt(token, context);
      const bound = context === contexts[0];
      const outdated = !bound || this.needsReencryption(token);
      return { value, context, outdated, rekey: outdated && bound && token.startsWith(ENCRYPTED_PREFIX) };
    } catch (err) {
      if (!hasFailure) {
        failure = err;
        hasFailure = true;
      }
    }
  }
  throw failure instanceof Error && failure.message === "Wrong key or altered data"
    ? new Error(
        `${failure.message}: it was altered, or belongs to another record, attribute or model. ` +
          "A renamed model needs a @WebdaAlias with its previous name"
      )
    : failure;
}

/**
 * Count and log a value that was not re-encrypted
 * @param report - the report
 * @param failure - where it is and why
 */
export function reportFailure(this: any, report: ReencryptionReport, failure: ReencryptionFailure) {
  report.failed++;
  if (report.failures.length < REENCRYPTION_FAILURES) {
    report.failures.push(failure);
  }
  const location = [failure.model, failure.key, failure.path].filter(part => part !== undefined).join(" ");
  this.log("WARN", `Cannot re-encrypt ${location}: ${failure.reason}`);
}

/**
 * Encrypt again, with the current key, every `EncryptedField` of the stores
 *
 * Reads every record of every model, and replaces the values that use another key, each only if it did not change
 * since it was read: a value written meanwhile is kept, and read again. Another pass follows a pass that changed
 * something, as a store can miss a record while it is written. When a pass read everything and found every value
 * encrypted with the current key, it is recorded with the keys: the older keys can then be removed at the end of
 * their lifespan. Safe to run again, and while the application runs.
 * @param options - options
 * @param options.dryRun - only count, write nothing
 * @param options.settle - milliseconds to wait before another pass, for the requests that read a record before it
 * was changed and save it after
 * @returns the report
 */
export async function reencryptStores(
  this: any,
  options: { dryRun?: boolean; settle?: number } = {}
): Promise<ReencryptionReport> {
  const dryRun = !!options.dryRun;
  const { id } = await this.getCurrentKeys();
  let report!: ReencryptionReport;
  let settled = false;
  for (let pass = 1; ; pass++) {
    const last = await this.reencryptPass(id, dryRun);
    settled = !dryRun && last.reencrypted === 0;
    report = report ? { ...last, keys: report.keys, reencrypted: report.reencrypted + last.reencrypted } : last;
    if (dryRun || settled || pass === REENCRYPTION_PASSES) {
      break;
    }
    await this.sleep(options.settle ?? 0);
  }
  if (!dryRun && !settled) {
    this.log("WARN", "Values are still written with a previous key: is an instance not learning the current one?");
  }
  report.complete = settled && report.failed === 0 && this.current === id;
  if (report.complete) {
    await this.setReencrypted(this.getKeyCreation(id));
  }
  return report;
}

/**
 * Read the stores once, and encrypt again the values that use another key
 * @param id - id of the current key
 * @param dryRun - only count
 * @returns the report of this pass
 */
export async function reencryptPass(this: any, id: string, dryRun: boolean): Promise<ReencryptionReport> {
  const report: ReencryptionReport = {
    key: id,
    dryRun,
    scanned: 0,
    reencrypted: 0,
    failed: 0,
    failures: [],
    keys: {},
    complete: false
  };
  const models = useApplication().getModels();
  const registered = new Set<any>(Object.values(models));
  await runAsSystem(async () => {
    for (const [identifier, model] of Object.entries<any>(models)) {
      // A model without primary key stores no record
      if (!model.Metadata?.PrimaryKey?.length) {
        continue;
      }
      try {
        for await (const record of model.iterate("")) {
          // A record is also listed by the parents of its model: it is handled once, as its own model
          if (record.constructor === model || !registered.has(record.constructor)) {
            report.scanned++;
            await this.reencryptRecord(record, report, identifier);
          }
        }
      } catch (err) {
        this.reportFailure(report, { model: identifier, reason: failureReason(err) });
      }
    }
    if (!dryRun && !report.failed && !report.reencrypted) {
      await this.checkStoredRows(report);
    }
  });
  return report;
}

/**
 * Encrypt again the encrypted values of a record
 * @param record - the record
 * @param report - counts the values encrypted again and the failures
 * @param model - identifier of its model
 */
export async function reencryptRecord(
  this: any,
  record: any,
  report: ReencryptionReport,
  model: string
): Promise<void> {
  const primaryKey = record.getPrimaryKey();
  const key = JSON.stringify(primaryKey);
  const failed = new Set<string | undefined>();
  const fail = (path: string | undefined, reason: string) => {
    if (!failed.has(path)) {
      failed.add(path);
      this.reportFailure(report, { model, key, ...(path === undefined ? {} : { path }), reason });
    }
  };
  try {
    let current = record;
    for (let attempt = 1; attempt <= REENCRYPTION_ATTEMPTS; attempt++) {
      let changed = false;
      for (const { path, ciphertext } of findEncryptedValues(current)) {
        const location = path.join(".");
        if (typeof ciphertext !== "string") {
          fail(location, "not an encrypted value");
          continue;
        }
        if (attempt === 1) {
          const kid = this.getEncryptionKey(ciphertext);
          const id = kid !== undefined && this.hasKey(kid) ? kid : "unknown";
          report.keys[id] = (report.keys[id] ?? 0) + 1;
        }
        if (failed.has(location)) {
          continue;
        }
        try {
          const encrypted = await this.reencryptValue(ciphertext, current, path);
          if (encrypted === undefined) {
            continue;
          }
          const replaced =
            report.dryRun ||
            (await record
              .getRepository()
              .compareAndSet?.(primaryKey, [...path, "__ciphertext"], ciphertext, encrypted));
          if (replaced === undefined) {
            fail(location, "the store cannot replace a value atomically");
          } else if (replaced) {
            report.reencrypted++;
          } else {
            changed = true;
          }
        } catch (err) {
          fail(location, failureReason(err));
        }
      }
      if (!changed) {
        return;
      }
      // Gone or stored under another key: this read fails, the next run tells
      current = await record.getRepository().get(primaryKey);
    }
    fail(undefined, "changed during each attempt");
  } catch (err) {
    fail(undefined, failureReason(err));
  }
}

/**
 * Encrypt a stored value again when its key is not the current one
 * @param ciphertext - the encrypted value
 * @param record - the record holding it
 * @param path - its path in the record
 * @returns the new encrypted value, undefined to keep the stored one
 */
export async function reencryptValue(
  this: any,
  ciphertext: string,
  record: any,
  path: (string | number)[]
): Promise<string | undefined> {
  record[path[0]]?.bindEncryptedFields?.();
  const field = path.reduce((value, segment) => value?.[segment], record);
  let contexts = field instanceof EncryptedField ? field.getContexts() : [undefined];
  if (contexts[0] === undefined) {
    // The application reads this field without its record: a value bound to nothing must stay so
    const bound = this.getFieldContexts(record, path.join("."));
    const { context } = await this.decryptField(ciphertext, [undefined, ...bound]);
    contexts = context === undefined ? [undefined] : bound;
  }
  const { value, outdated } = await this.decryptField(ciphertext, contexts);
  return outdated ? this.encrypt(value, contexts[0]) : undefined;
}

/**
 * Check the rows of the stores with a raw access: the rows of a type the application does not know anymore are
 * listed by no model
 * @param report - counts the values left with another key
 */
export async function checkStoredRows(this: any, report: ReencryptionReport): Promise<void> {
  for (const service of Object.values<any>(useCore().getServices())) {
    const tables: { name: string }[] = service?.getRawTables?.() ?? [];
    for (const { name } of tables) {
      try {
        let token: string | undefined;
        do {
          const page = await service.rawPages(name, 500, token);
          for (const row of page.rows) {
            if (row.unreadable) {
              this.reportFailure(report, { model: name, key: row.key, reason: "the stored row cannot be read" });
            }
            // The metadata of the serializer uses the names of the attributes
            const data = { ...row.data, $serializer: undefined };
            for (const { path, ciphertext } of findEncryptedValues(data)) {
              if (typeof ciphertext !== "string" || this.needsReencryption(ciphertext)) {
                this.reportFailure(report, {
                  model: name,
                  key: row.key,
                  path: path.join("."),
                  reason: "encrypted with another key in a row that no model lists, or written meanwhile"
                });
              }
            }
          }
          token = page.continuationToken;
        } while (token !== undefined);
      } catch (err) {
        this.reportFailure(report, { model: name, reason: failureReason(err) });
      }
    }
  }
}

/**
 * Say how many stored values the removal of keys makes unreadable
 * @param ids - the keys to remove
 */
export async function warnUnreadableValues(this: any, ids: string[]): Promise<void> {
  if (!ids.length) {
    return;
  }
  try {
    const { keys, failed } = await this.reencryptStores({ dryRun: true });
    const lost = ids.reduce((count, id) => count + (keys[id] ?? 0), 0);
    this.log(
      lost || failed ? "WARN" : "INFO",
      `${lost} stored value${lost === 1 ? "" : "s"} encrypted with the removed keys (${ids.join(", ")}) cannot be read anymore` +
        (failed ? `, ${failed} could not be checked` : "")
    );
  } catch (err: any) {
    this.log("WARN", `Cannot count the values that become unreadable: ${err.message}`);
  }
}

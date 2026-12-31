import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

/**
 * Deterministic xoshiro128** PRNG for reproducible fuzz runs.
 */
export class Rng {
  /**
   * Initialize PRNG from a 32-bit integer seed via SplitMix32.
   * @param {number} seed - numeric seed
   */
  constructor(seed) {
    let s = seed >>> 0;
    const next32 = () => {
      s = (s + 0x9e3779b9) >>> 0;
      let t = Math.imul(s ^ (s >>> 16), 0x85ebca6b) >>> 0;
      t = Math.imul(t ^ (t >>> 13), 0xc2b2ae35) >>> 0;
      return (t ^ (t >>> 16)) >>> 0;
    };
    this.state = new Uint32Array([next32(), next32(), next32(), next32()]);
  }

  /** @returns {number} unsigned 32-bit integer */
  u32() {
    const s = this.state;
    const t = Math.imul(s[1], 5);
    const result = Math.imul((t << 7) | (t >>> 25), 9) >>> 0;
    const u = (s[1] << 9) >>> 0;
    s[2] ^= s[0];
    s[3] ^= s[1];
    s[1] ^= s[2];
    s[0] ^= s[3];
    s[2] ^= u;
    s[3] = ((s[3] << 11) | (s[3] >>> 21)) >>> 0;
    return result;
  }

  /** @returns {number} float in [0, 1) */
  float() {
    return this.u32() / 0x100000000;
  }

  /**
   * Uniform integer in [min, max] inclusive.
   * @param {number} min
   * @param {number} max
   * @returns {number}
   */
  int(min, max) {
    return min + (this.u32() % (max - min + 1));
  }

  /**
   * Return true with probability `p`.
   * @param {number} [p=0.5]
   * @returns {boolean}
   */
  bool(p = 0.5) {
    return this.float() < p;
  }

  /**
   * Pick a random item from a non-empty array.
   * @template T
   * @param {readonly T[]} items
   * @returns {T}
   */
  pick(items) {
    return items[this.u32() % items.length];
  }
}

const HOSTILE_TOKENS = [
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
  "../",
  "..\\",
  "\0",
  "\r\n",
  "%2e%2e%2f",
  "<script>alert(1)</script>",
  "javascript:alert(1)",
  "null",
  "undefined",
  "NaN",
  "Infinity",
  "' OR '1'='1",
  '" OR "1"="1',
  "/**/",
  "${7*7}",
  "{{& x}}",
  "{{{x}}}",
  "(a+)+$",
  "([a-zA-Z]+)*",
  "(a|aa)+",
  "a".repeat(256) + "!",
  "%".repeat(64) + "x",
  "(".repeat(80) + "a" + ")".repeat(80),
  "\ud800",
  "\udfff",
  "https://user:pass@127.0.0.1:8080/a/../b",
  "http://[::1]:18080/",
  "file:///etc/passwd"
];

const ASCII_POOL = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 _-.,:;/'\"`()[]{}<>!@#$%^&*+=|\\~?";

/**
 * Generate a hostile or random string.
 * @param {Rng} rng
 * @param {number} [maxLen=256]
 * @returns {string}
 */
export function fuzzString(rng, maxLen = 256) {
  const mode = rng.int(0, 5);
  if (mode === 0) return rng.pick(HOSTILE_TOKENS);
  if (mode === 1) {
    const ch = rng.pick(["a", "%", "_", "(", ")", "'", '"', "\\", "/", ".", "[", "]", "{", "}", "$", "*"]);
    return ch.repeat(rng.int(1, maxLen)) + (rng.bool() ? "!" : "");
  }
  const len = rng.int(0, maxLen);
  let out = "";
  while (out.length < len) {
    if (rng.bool(0.15)) {
      out += rng.pick(HOSTILE_TOKENS);
    } else if (rng.bool(0.05)) {
      out += String.fromCharCode(rng.int(0, 0x03ff));
    } else {
      out += ASCII_POOL[rng.u32() % ASCII_POOL.length];
    }
  }
  return out.slice(0, maxLen);
}

/**
 * Generate an arbitrary JSON-like value including prototype-pollution keys and nested structures.
 * @param {Rng} rng
 * @param {number} [maxDepth=6]
 * @returns {unknown}
 */
export function fuzzJson(rng, maxDepth = 6) {
  if (maxDepth <= 0 || rng.bool(0.35)) {
    const kind = rng.int(0, 5);
    if (kind === 0) return null;
    if (kind === 1) return rng.bool();
    if (kind === 2) return rng.int(-1_000_000, 1_000_000);
    if (kind === 3) return rng.float() * 1e6;
    return fuzzString(rng, 128);
  }
  if (rng.bool(0.35)) {
    const len = rng.int(0, 6);
    const arr = [];
    for (let i = 0; i < len; i++) {
      arr.push(fuzzJson(rng, maxDepth - 1));
    }
    return arr;
  }
  // Build via JSON.parse when including __proto__ so it is an own enumerable property just like HTTP JSON payloads
  const count = rng.int(0, 6);
  const parts = [];
  for (let i = 0; i < count; i++) {
    const key = rng.bool(0.25)
      ? rng.pick(["__proto__", "constructor", "prototype", "polluted", "token", "password", "secret", "email"])
      : fuzzString(rng, 24);
    const val = fuzzJson(rng, maxDepth - 1);
    parts.push(`${JSON.stringify(key)}:${JSON.stringify(val)}`);
  }
  try {
    return JSON.parse(`{${parts.join(",")}}`);
  } catch {
    return {};
  }
}

/**
 * Generate a grammar-guided or mutated WebdaQL query string.
 * @param {Rng} rng
 * @returns {string}
 */
export function fuzzWebdaQL(rng) {
  const fields = ["name", "status", "age", "tags", "author.name", "meta.score", "__proto__", "a.b.c.d"];
  const ops = ["=", "!=", "<", "<=", ">", ">=", "LIKE", "CONTAINS", "IN"];
  const atom = () => {
    const f = rng.bool(0.8) ? rng.pick(fields) : fuzzString(rng, 20);
    const op = rng.pick(ops);
    if (op === "IN") {
      const vals = Array.from({ length: rng.int(0, 5) }, () => JSON.stringify(fuzzString(rng, 24)));
      return `${f} IN [${vals.join(", ")}]`;
    }
    if (op === "LIKE") {
      const pat = rng.bool(0.5)
        ? "%".repeat(rng.int(1, 20)) + rng.pick(["a", "b", "x", "_"]) + "%".repeat(rng.int(0, 10))
        : fuzzString(rng, 64);
      return `${f} LIKE ${JSON.stringify(pat)}`;
    }
    const v = rng.pick([JSON.stringify(fuzzString(rng, 32)), String(rng.int(-1000, 1000)), "TRUE", "FALSE"]);
    return `${f} ${op} ${v}`;
  };
  const mode = rng.int(0, 4);
  if (mode === 0) return fuzzString(rng, 256);
  const terms = rng.int(1, 6);
  let expr = atom();
  for (let i = 1; i < terms; i++) {
    const conj = rng.pick(["AND", "OR"]);
    expr = rng.bool(0.4) ? `(${expr}) ${conj} (${atom()})` : `${expr} ${conj} ${atom()}`;
  }
  if (rng.bool(0.4)) {
    expr += ` ORDER BY ${rng.pick(fields)} ${rng.pick(["ASC", "DESC"])}`;
  }
  if (rng.bool(0.4)) {
    expr += ` LIMIT ${rng.pick([0, 1, 10, 999999, -1])}`;
  }
  if (mode === 4) {
    // Random byte mutation
    const idx = rng.int(0, Math.max(0, expr.length - 1));
    expr = expr.slice(0, idx) + fuzzString(rng, 16) + expr.slice(idx);
  }
  return expr;
}

/**
 * Generate a grammar-guided or mutated CloudEvents SQL (CESQL) expression.
 * @param {Rng} rng
 * @returns {string}
 */
export function fuzzCESQL(rng) {
  const attrs = ["type", "source", "subject", "id", "datacontenttype", "customattr", "__proto__", "constructor"];
  const funcs = [
    "ABS",
    "LENGTH",
    "LOWER",
    "UPPER",
    "TRIM",
    "CONCAT",
    "LEFT",
    "RIGHT",
    "SUBSTRING",
    "INT",
    "BOOL",
    "STRING",
    "IS_BOOL",
    "IS_INT",
    "constructor",
    "toString"
  ];
  const mode = rng.int(0, 4);
  if (mode === 0) return fuzzString(rng, 256);
  const atom = () => {
    if (rng.bool(0.3)) {
      const fn = rng.pick(funcs);
      const arg = rng.bool() ? rng.pick(attrs) : `'${fuzzString(rng, 20).replace(/'/g, "")}'`;
      return `${fn}(${arg}) = '${fuzzString(rng, 12).replace(/'/g, "")}'`;
    }
    const a = rng.pick(attrs);
    const op = rng.pick(["=", "!=", "<", "<=", ">", ">=", "LIKE", "IN"]);
    if (op === "IN") {
      return `${a} IN ('a', 'b', '${fuzzString(rng, 8).replace(/'/g, "")}')`;
    }
    if (op === "LIKE") {
      return `${a} LIKE '${"%".repeat(rng.int(1, 16))}a'`;
    }
    return `${a} ${op} '${fuzzString(rng, 20).replace(/'/g, "")}'`;
  };
  let expr = atom();
  for (let i = 0; i < rng.int(0, 5); i++) {
    expr = `${rng.bool(0.2) ? "NOT " : ""}(${expr}) ${rng.pick(["AND", "OR", "XOR"])} (${atom()})`;
  }
  if (mode === 4) {
    const idx = rng.int(0, Math.max(0, expr.length - 1));
    expr = expr.slice(0, idx) + rng.pick(["[", "]", ";;", "@@", "/*", "\0", "'"]) + expr.slice(idx);
  }
  return expr;
}

/**
 * Generate a hostile GraphQL query string (deep nesting, alias flooding, fragment cycles, fuzz).
 * @param {Rng} rng
 * @returns {string}
 */
export function fuzzGraphQL(rng) {
  const mode = rng.int(0, 4);
  if (mode === 0) return fuzzString(rng, 512);
  if (mode === 1) {
    const depth = rng.int(2, 40);
    return `query { ${"a { ".repeat(depth)}id${" }".repeat(depth)} }`;
  }
  if (mode === 2) {
    const count = rng.int(5, 150);
    const aliases = Array.from({ length: count }, (_, i) => `a${i}: node`).join(" ");
    return `query { ${aliases} }`;
  }
  if (mode === 3) {
    return `query { ...A } fragment A on Query { ...B } fragment B on Query { ...A }`;
  }
  const fields = rng.int(1, 20);
  const body = Array.from({ length: fields }, (_, i) => `f${i}(x: ${JSON.stringify(fuzzString(rng, 32))})`).join(" ");
  return `query Q { ${body} }`;
}

/**
 * Attempt lightweight shrinking on string inputs to simplify crash reproducers.
 * @param {unknown} input
 * @param {(candidate: unknown) => Promise<boolean>} reproduces
 * @returns {Promise<unknown>}
 */
async function shrinkInput(input, reproduces) {
  if (typeof input !== "string" || input.length <= 2) return input;
  let current = input;
  for (let round = 0; round < 32 && current.length > 1; round++) {
    const half = Math.floor(current.length / 2);
    const candidates = [current.slice(0, half), current.slice(half), current.slice(1), current.slice(0, -1)];
    let shrunk = false;
    for (const c of candidates) {
      if (c.length < current.length && (await reproduces(c))) {
        current = c;
        shrunk = true;
        break;
      }
    }
    if (!shrunk) break;
  }
  return current;
}

/**
 * Execute a fuzz target for `iterations` iterations, checking crash freedom, invariants, and per-input time budget.
 * @param {{
 *   name: string;
 *   generate: (rng: Rng, iteration: number) => unknown;
 *   run: (input: unknown) => void | Promise<void>;
 *   maxMsPerInput?: number;
 *   iterations: number;
 *   seed: number;
 *   crashDir?: string;
 * }} opts
 * @returns {Promise<{ name: string; iterations: number; durationMs: number; maxInputMs: number; passed: boolean; error?: string; reproducerFile?: string }>}
 */
export async function runTarget(opts) {
  const { name, generate, run, iterations, seed, crashDir } = opts;
  const maxMs = opts.maxMsPerInput ?? 200;
  const rng = new Rng(seed);
  const start = performance.now();
  let maxInputMs = 0;

  const checkOnce = async input => {
    const t0 = performance.now();
    await run(input);
    const elapsed = performance.now() - t0;
    if (elapsed > maxMs) {
      throw new Error(`Input exceeded ${maxMs}ms complexity/ReDoS budget (took ${elapsed.toFixed(1)}ms)`);
    }
    return elapsed;
  };

  for (let i = 0; i < iterations; i++) {
    const input = generate(rng, i);
    try {
      const elapsed = await checkOnce(input);
      if (elapsed > maxInputMs) maxInputMs = elapsed;
    } catch (err) {
      const message = err instanceof Error ? err.stack || err.message : String(err);
      const minimal = await shrinkInput(input, async candidate => {
        try {
          await checkOnce(candidate);
          return false;
        } catch {
          return true;
        }
      });
      let reproducerFile;
      if (crashDir) {
        mkdirSync(crashDir, { recursive: true });
        reproducerFile = join(crashDir, `${name}-seed-${seed}-iter-${i}.json`);
        writeFileSync(
          reproducerFile,
          JSON.stringify(
            { target: name, seed, iteration: i, error: message, originalInput: input, minimizedInput: minimal },
            null,
            2
          )
        );
      }
      return {
        name,
        iterations: i + 1,
        durationMs: performance.now() - start,
        maxInputMs,
        passed: false,
        error: message,
        reproducerFile
      };
    }
  }

  return {
    name,
    iterations,
    durationMs: performance.now() - start,
    maxInputMs,
    passed: true
  };
}

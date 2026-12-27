import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { SourceMap } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type Plugin } from "vite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { webdaContentMapper } from "./vite.ts";

const here = dirname(fileURLToPath(import.meta.url));

const TASK = `import { Model } from "@webda/models";
export class Task extends Model {
  created: Date;
  due: Date = new Date(mark(1)); last = mark(2);
  run() {
    if (mark(3)) throw new Error("here");
  }
}
const mark = (n: number) => n;
mark(4);
`;
const SPEC = `import { it } from "vitest";
import { Task } from "./task.model.js";
it("fails", () => {
  new Task().run();
});
`;

describe("source maps of the Vite plugin", () => {
  let dir: string;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "content-mapper-vite-")));
    const models = "node_modules/@webda/models";
    write("package.json", `{ "type": "module" }`);
    write(`${models}/package.json`, `{ "name": "@webda/models", "type": "module", "main": "index.js" }`);
    write(
      `${models}/index.js`,
      `export const WEBDA_STORAGE = Symbol.for("webda.storage");\nexport class Model { [WEBDA_STORAGE] = {}; }\n`
    );
    write(
      `${models}/index.d.ts`,
      `export declare const WEBDA_STORAGE: unique symbol;\nexport declare class Model { [WEBDA_STORAGE]: any; }\n`
    );
    write(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: { target: "es2022", module: "nodenext", types: [] },
        include: ["src"],
        exclude: ["src/*.spec.ts"]
      })
    );
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /**
   * Write a file of the project
   * @param file - its path
   * @param text - its content
   */
  function write(file: string, text: string) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }

  /**
   * Line and character of a text, zero-based
   * @param source - where it is
   * @param text - the text
   * @returns them
   */
  function position(source: string, text: string): [number, number] {
    const lines = source.slice(0, source.indexOf(text)).split(/\r?\n/);
    return [lines.length - 1, lines.at(-1)!.length];
  }

  it("transforms the files of a project opened through a link", async () => {
    write("src/task.model.ts", TASK);
    const link = `${dir}-link`;
    symlinkSync(dir, link, "junction");
    const server = await createServer({
      root: link,
      configFile: false,
      logLevel: "silent",
      server: { middlewareMode: true, ws: false, watch: null },
      plugins: [webdaContentMapper()]
    });
    try {
      const { code } = (await server.transformRequest(join(link, "src", "task.model.ts"), { ssr: true }))!;
      expect(code).toContain(`["created"]`);
    } finally {
      await server.close();
      unlinkSync(link);
    }
  });

  describe.each([
    ["LF", "\n"],
    ["CRLF", "\r\n"]
  ])("%s", (_name, eol) => {
    it("gives the authored line of an error in a test", () => {
      write("src/task.model.ts", TASK.replaceAll("\n", eol));
      write("src/task.spec.ts", SPEC.replaceAll("\n", eol));
      write(
        "vitest.config.mjs",
        `import { webdaContentMapper } from "@webda/content-mapper/vite";\nexport default { plugins: [webdaContentMapper()] };\n`
      );
      symlinkSync(join(here, ".."), join(dir, "node_modules", "@webda", "content-mapper"), "junction");
      const vitest = join(here, "..", "node_modules", "vitest");
      symlinkSync(vitest, join(dir, "node_modules", "vitest"), "junction");
      const { VITEST: _vitest, ...env } = process.env;
      // On GitHub, Vitest adds a reporter that writes each stack a second time
      const run = spawnSync(
        process.execPath,
        [join(vitest, "vitest.mjs"), "run", "--root", dir, "--reporter=default"],
        {
          cwd: dir,
          encoding: "utf8",
          env: { ...env, NO_COLOR: "1", FORCE_COLOR: "0" }
        }
      );
      const output = run.stdout + run.stderr;
      expect(output).toContain("Error: here");
      const frames = [...output.matchAll(/(src\/task\.\w+\.ts):(\d+):(\d+)/g)].map(match => match.slice(1).join(":"));
      const [line, column] = position(TASK, `new Error("here")`);
      const [callLine, callColumn] = position(SPEC, "run()");
      expect(frames).toEqual([
        `src/task.model.ts:${line + 1}:${column + 1}`,
        `src/task.spec.ts:${callLine + 1}:${callColumn + 1}`
      ]);
    }, 60_000);

    it.each([
      ["alone", []],
      [
        "after another plugin",
        [
          {
            name: "banner",
            enforce: "pre",
            transform: (code: string, id: string) =>
              id.endsWith("task.model.ts")
                ? {
                    code: `/* one */\n/* two */\n${code}`,
                    // Two lines without a source, then each line at its start
                    map: { version: 3, sources: [id], names: [], mappings: `;;AAAA${";AACA".repeat(11)}` } as any
                  }
                : undefined
          } satisfies Plugin
        ]
      ]
    ])("resolves the position of a breakpoint: %s", async (name, before) => {
      const source = TASK.replaceAll("\n", eol);
      write("src/task.model.ts", source);
      const server = await createServer({
        root: dir,
        configFile: false,
        logLevel: "silent",
        server: { middlewareMode: true, ws: false, watch: null },
        plugins: [...before, webdaContentMapper()]
      });
      try {
        const { code, map } = (await server.transformRequest(join(dir, "src", "task.model.ts"), { ssr: true }))!;
        expect(code).toContain(`["created"]`);
        const sourceMap = new SourceMap(map as any);
        for (const text of ["mark(1)", "mark(2)", "mark(3)", `new Error("here")`, "mark(4)"]) {
          const { originalLine, originalColumn } = sourceMap.findEntry(...position(code, text)) as {
            originalLine: number;
            originalColumn: number;
          };
          const [line, column] = position(source, text);
          // The map of the other plugin only has lines
          expect([originalLine, originalColumn], text).toEqual([line, name === "alone" ? column : 0]);
        }
        if (name === "alone") expect((map as any).sourcesContent).toEqual([source]);
      } finally {
        await server.close();
      }
    });
  });
});

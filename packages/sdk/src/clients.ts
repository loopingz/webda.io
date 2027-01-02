import { WebdaError } from "@webda/core";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";
import { renderSelection } from "./client/graphql/index.js";
import type { SdkManifest } from "./manifest.js";
import { fetchTool, toolOf, type ToolName } from "./tools.js";

/** What a client in another language talks to */
export type ClientTransport = "rest" | "grpc" | "graphql";

/** A client to generate */
export interface ClientRequest {
  /** The language: a generator of `openapi-generator` for REST, one of {@link GRPC_LANGUAGES} for gRPC */
  language: string;
  /** What the client talks to */
  transport: ClientTransport;
  /** The folder it is written to */
  outDir: string;
  /** Your own templates: a folder for `openapi-generator`, a `buf.gen.yaml` for gRPC */
  templates?: string;
  /** More arguments for the generator */
  arguments?: string[];
}

/** What the application describes of itself */
export interface ClientSources {
  /** The OpenAPI document */
  openapi(): object;
  /** The proto file the `GrpcService` wrote and its package, when the application serves gRPC */
  proto(): { file: string; package: string } | undefined;
  /** The GraphQL schema, when the application serves GraphQL */
  graphqlSchema(): string | undefined;
  /** The SDK manifest */
  manifest(): SdkManifest;
}

/** Run a program, its output shown as it comes */
export type Runner = (command: string, args: string[]) => Promise<void>;

/** Where the generation of a client finds what it needs */
export interface ClientEnvironment {
  /** The folder the tools are kept in */
  cache?: string;
  /** The version of the tools, when not the tested one */
  versions?: Partial<Record<ToolName, string>>;
  /** Runs a program */
  run?: Runner;
  /** `fetch` */
  fetcher?: typeof fetch;
  /** The folders programs are looked for in, as `PATH` gives them */
  path?: string;
}

/** A plugin of a gRPC language */
interface GrpcPlugin {
  /** A generator `protoc` has */
  builtin?: string;
  /** A program to find on the machine */
  local?: string;
  /** How to install it */
  install?: string;
  /** A plugin to download */
  tool?: ToolName;
  /** Its options, given the name of the proto file and its package */
  opt?: (proto: string, pkg: string) => string[];
}

const goOptions = (proto: string, pkg: string) => ["paths=source_relative", `M${proto}=./;${pkg.replace(/\W/g, "_")}`];

/**
 * The plugins of the languages gRPC clients are generated for. `php` and `python` get the messages only: their gRPC
 * plugin is not published as a program, name it in your own `buf.gen.yaml`
 */
export const GRPC_LANGUAGES: Record<string, GrpcPlugin[]> = {
  go: [
    {
      local: "protoc-gen-go",
      install: "go install google.golang.org/protobuf/cmd/protoc-gen-go@latest",
      opt: goOptions
    },
    {
      local: "protoc-gen-go-grpc",
      install: "go install google.golang.org/grpc/cmd/protoc-gen-go-grpc@latest",
      opt: goOptions
    }
  ],
  rust: [
    { local: "protoc-gen-prost", install: "cargo install protoc-gen-prost" },
    { local: "protoc-gen-tonic", install: "cargo install protoc-gen-tonic" }
  ],
  java: [{ builtin: "java" }, { tool: "grpc-java" }],
  php: [{ builtin: "php" }],
  python: [{ builtin: "python" }],
  csharp: [{ builtin: "csharp" }],
  ruby: [{ builtin: "ruby" }],
  kotlin: [{ builtin: "java" }, { builtin: "kotlin" }]
};

/**
 * Run a program and wait for its end
 * @param command - the program
 * @param args - its arguments
 * @returns once it ended without error
 */
export const runProgram: Runner = (command, args) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "inherit" });
    child.on("error", err => reject(new Error(`Cannot run ${basename(command)}: ${err.message}`, { cause: err })));
    child.on("close", code => (code === 0 ? resolve() : reject(new Error(`${basename(command)} ended with ${code}`))));
  });

/**
 * Find a program in the folders of `PATH`
 * @param name - its name
 * @param path - the folders
 * @returns its path, undefined when it is not installed
 */
export function findProgram(name: string, path: string = process.env.PATH ?? ""): string | undefined {
  return path
    .split(delimiter)
    .filter(Boolean)
    .flatMap(folder => [join(folder, name), join(folder, `${name}.exe`)])
    .find(file => existsSync(file));
}

/**
 * Write a GraphQL document per operation the GraphQL API serves, the input of the client generators of GraphQL
 * @param manifest - the SDK manifest
 * @returns the documents
 */
export function graphqlDocuments(manifest: SdkManifest): string {
  const documents: string[] = [];
  for (const [id, operation] of Object.entries(manifest.operations)) {
    const graphql = operation.graphql;
    if (!graphql) continue;
    const args = Object.entries(graphql.args ?? {});
    const declarations = args.length ? `(${args.map(([name, type]) => `$${name}: ${type}`).join(", ")})` : "";
    const call = args.length ? `(${args.map(([name]) => `${name}: $${name}`).join(", ")})` : "";
    const selection = graphql.selection ? ` ${renderSelection(graphql.selection)}` : "";
    documents.push(
      `# ${id}\n${graphql.kind} ${id.replace(/\W/g, "_")}${declarations} {\n` +
        `  ${graphql.name}${call}${selection}\n}\n`
    );
  }
  return documents.join("\n");
}

/**
 * Generate a client of the application in another language, with the generator of that language
 *
 * Everything runs on this machine: `openapi-generator` for REST, `buf` and the plugins of the language for gRPC, both
 * downloaded on their first use and verified. For GraphQL, the schema and a document per operation are written, for
 * the generator of the language to read.
 * @param request - the client
 * @param sources - what the application describes of itself
 * @param env - where to find the tools
 * @returns the files written before the generator ran
 */
export async function generateClient(
  request: ClientRequest,
  sources: ClientSources,
  env: ClientEnvironment = {}
): Promise<string[]> {
  const run = env.run ?? runProgram;
  const tool = (name: ToolName) => fetchTool(toolOf(name, env.versions?.[name]), env.cache, env.fetcher);
  const write = (name: string, content: string) => {
    const file = join(request.outDir, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, "utf8");
    return file;
  };
  const more = request.arguments ?? [];

  if (request.transport === "graphql") {
    const schema = sources.graphqlSchema();
    if (schema === undefined)
      throw new WebdaError.CodeError("SDK_ERROR", "The application does not serve GraphQL: configure a GraphQLService");
    return [write("schema.graphql", schema), write("operations.graphql", graphqlDocuments(sources.manifest()))];
  }

  if (request.transport === "rest") {
    const document = write("openapi.json", JSON.stringify(sources.openapi(), undefined, 2));
    const templates = request.templates ? ["-t", request.templates] : [];
    await run("java", [
      "-jar",
      await tool("openapi-generator"),
      "generate",
      "-g",
      request.language,
      "-i",
      document,
      "-o",
      request.outDir,
      ...templates,
      ...more
    ]);
    return [document];
  }

  const proto = sources.proto();
  if (!proto || !existsSync(proto.file)) {
    throw new WebdaError.CodeError(
      "SDK_ERROR",
      "The application has no proto file: configure a GrpcService and run 'webdac build'"
    );
  }
  let template = request.templates;
  if (!template) {
    const plugins = GRPC_LANGUAGES[request.language];
    if (!plugins) {
      throw new WebdaError.CodeError(
        "SDK_ERROR",
        `No gRPC plugins known for '${request.language}' (${Object.keys(GRPC_LANGUAGES).join(", ")}): ` +
          "give your own buf.gen.yaml with --templates"
      );
    }
    const missing = plugins.filter(plugin => plugin.local && !findProgram(plugin.local, env.path));
    if (missing.length) {
      throw new WebdaError.CodeError(
        "SDK_ERROR",
        `Install the ${request.language} plugins first:\n${missing.map(plugin => `  ${plugin.install}`).join("\n")}`
      );
    }
    const entries: object[] = [];
    for (const plugin of plugins) {
      const opt = plugin.opt ? { opt: plugin.opt(basename(proto.file), proto.package) } : {};
      if (plugin.builtin) {
        entries.push({ protoc_builtin: plugin.builtin, protoc_path: await tool("protoc"), out: ".", ...opt });
      } else {
        const local = plugin.tool ? await tool(plugin.tool) : findProgram(plugin.local as string, env.path);
        entries.push({ local, out: ".", ...opt });
      }
    }
    template = JSON.stringify({ version: "v2", plugins: entries });
  }
  mkdirSync(request.outDir, { recursive: true });
  await run(await tool("buf"), [
    "generate",
    dirname(proto.file),
    "--template",
    template,
    "-o",
    request.outDir,
    ...more
  ]);
  return [];
}

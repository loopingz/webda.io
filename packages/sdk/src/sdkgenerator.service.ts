import { WebdaError, BuildCommand, Command, Service, ServiceParameters, useApplication, useRouter } from "@webda/core";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { generateClient, type ClientEnvironment, type ClientSources, type ClientTransport } from "./clients.js";
import { generateSdk, type GenerateSdkOptions } from "./generate/index.js";
import { SdkManifestBuilder, type SdkManifest } from "./manifest.js";
import type { ToolName } from "./tools.js";

/** Default modules a `@Shared` method may import from */
export const DEFAULT_SHARED_IMPORTS = ["@webda/utils", "@webda/ql"];

/**
 * Parameters of the SDK generator
 */
export class SdkGeneratorParameters extends ServiceParameters {
  /**
   * Folder the SDK is written to, relative to the application
   * @default ".webda/sdk"
   */
  outDir: string;
  /**
   * Operation id globs to include (`Task.*`, `Tasks.Query`, `Auth.*`; defaults to every operation)
   */
  include?: string[];
  /**
   * Operation id globs to exclude (`*.Delete`)
   */
  exclude?: string[];
  /**
   * Emit `models.ts` and the model clients
   * @default true
   */
  models: boolean;
  /**
   * Write a `package.json` so the folder is a workspace package
   */
  package?: { name: string; version?: string };
  /**
   * Modules a `@Shared` method may import from (also read by the compiler)
   * @default ["@webda/utils", "@webda/ql"]
   */
  sharedImports: string[];
  /**
   * Exposures to describe in the manifest (defaults to every configured transport service)
   */
  transports?: Array<"rest" | "graphql" | "grpc">;
  /**
   * Describe the `SyncService` in the manifest (defaults to `true` when one is configured)
   */
  offline?: boolean;
  /**
   * `json-schema-to-typescript` options passthrough
   */
  types?: Record<string, unknown>;
  /**
   * The clients in other languages `webda sdk generate --language <name>` writes, by language: what the client
   * talks to (`rest` by default), its folder (`.webda/sdk-<language>` by default), your own templates (a folder for
   * `openapi-generator`, a `buf.gen.yaml` for gRPC) and more arguments for the generator
   */
  languages?: Record<
    string,
    { transport?: "rest" | "grpc" | "graphql"; outDir?: string; templates?: string; arguments?: string[] }
  >;
  /**
   * The version of the tools the clients in other languages are generated with, when not the tested one:
   * `openapi-generator`, `buf`, `protoc` (as Maven names it, `4.29.3`) and `grpc-java`
   *
   * Another version than the tested one is given with the SHA-256 of its file, which is downloaded and run:
   * `"1.80.0@sha256:<hex>"`, and one digest per platform the clients are generated on, separated by commas.
   */
  toolVersions?: { "openapi-generator"?: string; buf?: string; protoc?: string; "grpc-java"?: string };
  /**
   * The folder these tools are downloaded to (`~/.cache/webda/tools` by default)
   */
  toolsCache?: string;

  /**
   * Load operation
   * @param params - raw parameters
   * @returns this with the defaults
   */
  load(params: any = {}): this {
    super.load(params);
    this.sharedImports ??= [...DEFAULT_SHARED_IMPORTS];
    return this;
  }
}

/**
 * Generate the typed frontend SDK of the application
 *
 * `webdac build` runs it through the build hook, `webda sdk generate` on demand; `webda sdk manifest` prints the
 * manifest the generator works from.
 *
 * @WebdaModda
 */
export class SdkGenerator<T extends SdkGeneratorParameters = SdkGeneratorParameters> extends Service<T> {
  /**
   * Create configuration
   * @param params - raw service parameters
   * @returns the parameters
   */
  static createConfiguration(params: any = {}): SdkGeneratorParameters {
    return new SdkGeneratorParameters().load(params);
  }

  /**
   * Return the manifest of the application, filtered by the parameters
   * @returns the manifest of the application, filtered by the parameters
   */
  manifest(): SdkManifest {
    return new SdkManifestBuilder({
      include: this.parameters.include,
      exclude: this.parameters.exclude,
      transports: this.parameters.transports,
      offline: this.parameters.offline
    }).build();
  }

  /**
   * Generate options
   * @returns the generation options from the parameters
   */
  protected generateOptions(): GenerateSdkOptions {
    return {
      models: this.parameters.models,
      package: this.parameters.package,
      types: this.parameters.types as GenerateSdkOptions["types"]
    };
  }

  /**
   * Generate the SDK files
   * @returns file name to content
   */
  async files(): Promise<Record<string, string>> {
    return generateSdk(this.manifest(), this.generateOptions());
  }

  /**
   * Generate the SDK into a folder
   * @param outDir - the folder, relative to the application @default the `outDir` parameter
   * @returns the absolute folder
   */
  async write(outDir: string = this.parameters.outDir): Promise<string> {
    const folder = resolve(useApplication().getPath(), outDir);
    const files = await this.files();
    for (const [name, content] of Object.entries(files)) {
      const path = resolve(folder, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content, "utf8");
    }
    this.log("INFO", `Generated SDK in ${folder}: ${Object.keys(files).join(", ")}`);
    return folder;
  }

  /**
   * Build hook: generate the SDK on `webdac build`
   */
  @BuildCommand({ description: "Generate the frontend SDK", requires: ["rest-domain"] })
  async build(): Promise<void> {
    await this.write();
  }

  /**
   * What the application describes of itself, for the generators of the other languages
   * @returns the OpenAPI document, the proto file, the GraphQL schema and the manifest
   */
  protected clientSources(): ClientSources {
    const manifest = () => this.manifest();
    const builder = new SdkManifestBuilder({});
    return {
      manifest,
      openapi: () => useRouter().exportOpenAPI(),
      proto: () => {
        const grpc = manifest().transports.grpc;
        return grpc && { file: resolve(useApplication().getPath(), grpc.protoFile), package: grpc.package };
      },
      // The manifest generates the schema of a service that is not initialized yet
      graphqlSchema: () => manifest() && builder.serviceNamed("GraphQLService")?.schemaText()
    };
  }

  /**
   * Where the generators of the other languages are found
   * @returns the cache folder and the versions of the parameters
   */
  protected clientEnvironment(): ClientEnvironment {
    return { cache: this.parameters.toolsCache, versions: this.parameters.toolVersions as Record<ToolName, string> };
  }

  /**
   * Generate a client of the application in another language
   * @param language - the language
   * @param options - what the command line gives, over the `languages` parameter
   * @param options.transport - what the client talks to
   * @param options.outDir - its folder, relative to the application
   * @param options.templates - your own templates
   * @returns the absolute folder
   */
  async writeClient(
    language: string,
    options: { transport?: string; outDir?: string; templates?: string } = {}
  ): Promise<string> {
    const configured = this.parameters.languages?.[language] ?? {};
    const transport = (options.transport ?? configured.transport ?? "rest") as ClientTransport;
    if (!["rest", "grpc", "graphql"].includes(transport)) {
      throw new WebdaError.CodeError("SDK_ERROR", `Unknown transport '${transport}': rest, grpc or graphql`);
    }
    const app = useApplication().getPath();
    const templates = options.templates ?? configured.templates;
    const outDir = resolve(app, options.outDir ?? configured.outDir ?? `.webda/sdk-${language}`);
    await generateClient(
      {
        language,
        transport,
        outDir,
        templates: templates && resolve(app, templates),
        arguments: configured.arguments
      },
      this.clientSources(),
      this.clientEnvironment()
    );
    this.log("INFO", `Generated the ${language} client (${transport}) in ${outDir}`);
    return outDir;
  }

  /**
   * Generate the SDK on demand: the TypeScript one, or a client in another language
   * @param outDir - the folder, relative to the application
   * @param language - another language: a generator of `openapi-generator` (go, rust, java, php, python...)
   * @param transport - what a client in another language talks to: rest (default), grpc or graphql
   * @param templates - your own templates: a folder for `openapi-generator`, a `buf.gen.yaml` for gRPC
   */
  @Command("sdk generate", { description: "Generate the frontend SDK", requires: ["rest-domain"], phase: "resolved" })
  async generate(outDir?: string, language?: string, transport?: string, templates?: string): Promise<void> {
    if (language && language !== "typescript") {
      await this.writeClient(language, { transport, outDir, templates });
    } else {
      await this.write(outDir);
    }
  }

  /**
   * Print the SDK manifest, the input of the generator
   */
  @Command("sdk manifest", { description: "Print the SDK manifest", requires: ["rest-domain"], phase: "resolved" })
  async printManifest(): Promise<void> {
    // The manifest is the command's output, not a log line
    process.stdout.write(`${JSON.stringify(this.manifest(), null, 2)}\n`);
  }
}

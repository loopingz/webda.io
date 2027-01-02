import { WebdaError } from "@webda/core";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** The tools the generation of a client in another language downloads */
export type ToolName = "openapi-generator" | "buf" | "protoc" | "grpc-java";

/** The version of each tool that this version of the SDK was tested with */
export const TOOL_VERSIONS: Record<ToolName, string> = {
  "openapi-generator": "7.10.0",
  buf: "1.76.0",
  protoc: "4.29.3",
  "grpc-java": "1.68.1"
};

/**
 * SHA-256 of the files of {@link TOOL_VERSIONS}, by file name
 *
 * A checksum read next to a download only tells that the download is complete: whoever replaces the file replaces
 * it too. These were read when the versions were chosen, and are what a download is compared with.
 */
const TOOL_DIGESTS: Record<string, string> = {
  "openapi-generator-cli-7.10.0.jar": "615e014705af34861e789e0b2a11075d3c80db134f881e937265479a4a83996e",
  "buf-Darwin-arm64": "e911a56bc976944429e4435e754a7bcd2431354e797be622eeed891611f2664c",
  "buf-Darwin-x86_64": "53ebb24b13a1d9073c1b0880d4becf506409188d5a7292c1b093c5fc51e2c4a6",
  "buf-Linux-aarch64": "fdb1d5ab6aedbc5b87974e6266ac45c34335fc68675682809871185d0df8ed49",
  "buf-Linux-x86_64": "a5207dc47826c273d84ce310b803e802c44d5de7d00e999ab3f240905696a0b8",
  "buf-Windows-arm64.exe": "69fdda804a9d1cd350a40aaa7e5a946ccc8f0745057e10b22c2fcdb72909982b",
  "buf-Windows-x86_64.exe": "afa9d3ec29d0cfe48b6e93470b77391fe2416c24ed6428a39840fe55f1361a74",
  "protoc-4.29.3-osx-x86_64.exe": "461e34e09b392b7f5ce6696b1b5387112ac56ccc44088c599dc430905fa35e47",
  "protoc-4.29.3-osx-aarch_64.exe": "bdc43e54153911f625a50baf7d4f6bc05008712964141baedd5a61122f93a016",
  "protoc-4.29.3-linux-x86_64.exe": "5ae94ad986e83f0b52bd8139e036cbf94ddbba3ad348be8e4baf44447d7e19a4",
  "protoc-4.29.3-linux-aarch_64.exe": "cd44329bfd4f65e25579f747afcef747591cd8445b700c906881f75c161b3c25",
  "protoc-4.29.3-windows-x86_64.exe": "daea6bfd3d3304665835c694ceeab304e4e0c3ee52d653428fdcde3b6e4d19e1",
  "protoc-gen-grpc-java-1.68.1-osx-x86_64.exe": "c2fb72eaefd4824833007b51ae49ab16f9157bbba98fdae0e379035a4e3fa7c9",
  "protoc-gen-grpc-java-1.68.1-osx-aarch_64.exe": "c2fb72eaefd4824833007b51ae49ab16f9157bbba98fdae0e379035a4e3fa7c9",
  "protoc-gen-grpc-java-1.68.1-linux-x86_64.exe": "6eb5bfb8dde3d4b657920dbb42dd2f8ed2e36a3ffd5f46128a4f7f0e2c181c40",
  "protoc-gen-grpc-java-1.68.1-linux-aarch_64.exe": "9a5ac82afa45aa3a855b1674d661f12accc677b253709c2e6fd126ad587d025b",
  "protoc-gen-grpc-java-1.68.1-windows-x86_64.exe": "d34c6dd11d307660bf34fb9aca6381cb8d2c77019c9e4b6e2a9fd0494badc4d8"
};

/** Where a tool is downloaded from, and what its file must be */
export interface Tool {
  /** Name of the tool */
  name: ToolName;
  /** Its version */
  version: string;
  /** Where its file is */
  url: string;
  /** Name of the file in the cache */
  file: string;
  /** The SHA-256 the file must have, in hex: one of them */
  sha256: string[];
  /** Whether the file is a program to run */
  executable: boolean;
}

const MAVEN = "https://repo1.maven.org/maven2";

/**
 * Name of a platform as the publishers of the tools write it
 * @param names - the name of each known value
 * @param value - `process.platform` or `process.arch`
 * @param kind - what the value is, for the error
 * @returns the name
 */
function named(names: Record<string, string>, value: string, kind: string): string {
  if (!names[value]) throw new WebdaError.CodeError("SDK_ERROR", `No download for the ${kind} '${value}'`);
  return names[value];
}

/**
 * Where the file of a tool is, for a platform
 * @param name - the tool
 * @param version - its version
 * @param platform - `process.platform`
 * @param arch - `process.arch`
 * @returns its URL, its name and whether it is a program
 */
function locate(name: ToolName, version: string, platform: string, arch: string): Omit<Tool, "sha256"> {
  if (name === "openapi-generator") {
    const file = `openapi-generator-cli-${version}.jar`;
    const url = `${MAVEN}/org/openapitools/openapi-generator-cli/${version}/${file}`;
    return { name, version, url, file, executable: false };
  }
  if (name === "buf") {
    const os = named({ darwin: "Darwin", linux: "Linux", win32: "Windows" }, platform, "platform");
    const cpu = named({ x64: "x86_64", arm64: os === "Linux" ? "aarch64" : "arm64" }, arch, "architecture");
    const file = `buf-${os}-${cpu}${os === "Windows" ? ".exe" : ""}`;
    const release = `https://github.com/bufbuild/buf/releases/download/v${version}`;
    return { name, version, url: `${release}/${file}`, file, executable: true };
  }
  const os = named({ darwin: "osx", linux: "linux", win32: "windows" }, platform, "platform");
  const cpu = named({ x64: "x86_64", arm64: "aarch_64" }, arch, "architecture");
  const [group, artifact] = name === "protoc" ? ["com/google/protobuf", "protoc"] : ["io/grpc", "protoc-gen-grpc-java"];
  const file = `${artifact}-${version}-${os}-${cpu}.exe`;
  const url = `${MAVEN}/${group}/${artifact}/${version}/${file}`;
  return { name, version, url, file, executable: true };
}

/**
 * Describe the download of a tool for a platform
 *
 * The version this release was tested with has the digest of its file in the sources. Another version is given with
 * the SHA-256 of its file, `<version>@sha256:<hex>`, and with one per platform the clients are generated on, separated
 * by commas: `1.80.0@sha256:<hex>,sha256:<hex>`.
 * @param name - the tool
 * @param version - its version, with the digests of its file when it is not the tested one
 * @param platform - `process.platform`
 * @param arch - `process.arch`
 * @returns where to get it and what its file must be
 * @throws Error when no digest is known for the file
 */
export function toolOf(
  name: ToolName,
  version: string = TOOL_VERSIONS[name],
  platform: string = process.platform,
  arch: string = process.arch
): Tool {
  const [number, given] = version.split("@", 2);
  if (!/^[0-9A-Za-z][0-9A-Za-z._-]*$/.test(number) || version.split("@").length > 2) {
    throw new WebdaError.CodeError("SDK_ERROR", `Invalid version '${version}' for ${name}`);
  }
  const digests = given === undefined ? [] : given.split(",").map(digest => digest.trim().toLowerCase());
  if (digests.some(digest => !/^sha256:[0-9a-f]{64}$/.test(digest))) {
    throw new WebdaError.CodeError(
      "SDK_ERROR",
      `Invalid digest in '${version}' for ${name}: expected ${number}@sha256:<64 hexadecimal characters>`
    );
  }
  const located = locate(name, number, platform, arch);
  const sha256 = digests.map(digest => digest.substring(7));
  // The name of a file does not always have its version
  if (!sha256.length && number === TOOL_VERSIONS[name] && TOOL_DIGESTS[located.file]) {
    sha256.push(TOOL_DIGESTS[located.file]);
  }
  if (!sha256.length) {
    throw new WebdaError.CodeError(
      "SDK_ERROR",
      `The SHA-256 of ${located.file} is not known: give it with the version, '${number}@sha256:<digest of the file>'`
    );
  }
  return { ...located, sha256 };
}

/**
 * The folder the tools are kept in
 * @param env - the environment variables
 * @returns `$XDG_CACHE_HOME/webda/tools`, `~/.cache/webda/tools` by default
 */
export function toolsCache(env: Record<string, string | undefined> = process.env): string {
  return join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "webda", "tools");
}

/**
 * Read what a URL answers
 * @param fetcher - `fetch`
 * @param url - the URL
 * @returns the body
 */
async function download(fetcher: typeof fetch, url: string): Promise<Buffer> {
  const response = await fetcher(url, { redirect: "follow" });
  if (!response.ok) throw new WebdaError.CodeError("SDK_ERROR", `Cannot download ${url}: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

/**
 * Return the path of a tool, downloaded on its first use
 *
 * The file is run only when it has the digest of the tool: the download before it is kept, and the kept file each
 * time it is used, since anything that writes in the cache could have replaced it.
 * @param tool - the tool
 * @param cache - the folder the tools are kept in
 * @param fetcher - `fetch`
 * @returns the path of its file
 * @throws Error when the download or the kept file is not the expected one
 */
export async function fetchTool(
  tool: Tool,
  cache: string = toolsCache(),
  fetcher: typeof fetch = fetch
): Promise<string> {
  const path = join(cache, tool.name, tool.version, tool.file);
  const digest = (content: Buffer) => createHash("sha256").update(content).digest("hex");
  if (existsSync(path)) {
    const kept = digest(readFileSync(path));
    if (!tool.sha256.includes(kept)) {
      throw new WebdaError.CodeError(
        "SDK_ERROR",
        `${path} is not the file that was downloaded (sha256 ${kept}): remove it to download it again`
      );
    }
    return path;
  }
  const content = await download(fetcher, tool.url);
  const actual = digest(content);
  if (!tool.sha256.includes(actual)) {
    throw new WebdaError.CodeError("SDK_ERROR", `${tool.url} does not have the expected SHA-256 (it has ${actual})`);
  }
  // For the user alone: what is kept there is run
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // Another process never sees half a file
  writeFileSync(`${path}.download`, content, { mode: 0o600 });
  if (tool.executable) chmodSync(`${path}.download`, 0o700);
  renameSync(`${path}.download`, path);
  return path;
}

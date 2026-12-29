import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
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

/** Where a tool is downloaded from, and how its download is verified */
export interface Tool {
  /** Name of the tool */
  name: ToolName;
  /** Its version */
  version: string;
  /** Where its file is */
  url: string;
  /** Name of the file in the cache */
  file: string;
  /** Where the publisher gives the checksum of the file */
  checksumUrl: string;
  /** The algorithm of that checksum */
  algorithm: "sha1" | "sha256";
  /** The file the checksum is for, when the checksum file lists several */
  entry?: string;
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
  if (!names[value]) throw new Error(`No download for the ${kind} '${value}'`);
  return names[value];
}

/**
 * Describe the download of a tool for a platform
 * @param name - the tool
 * @param version - its version
 * @param platform - `process.platform`
 * @param arch - `process.arch`
 * @returns where to get it and how to verify it
 */
export function toolOf(
  name: ToolName,
  version: string = TOOL_VERSIONS[name],
  platform: string = process.platform,
  arch: string = process.arch
): Tool {
  if (!/^[0-9A-Za-z][0-9A-Za-z._-]*$/.test(version)) throw new Error(`Invalid version '${version}' for ${name}`);
  if (name === "openapi-generator") {
    const file = `openapi-generator-cli-${version}.jar`;
    const url = `${MAVEN}/org/openapitools/openapi-generator-cli/${version}/${file}`;
    return { name, version, url, file, checksumUrl: `${url}.sha1`, algorithm: "sha1", executable: false };
  }
  if (name === "buf") {
    const os = named({ darwin: "Darwin", linux: "Linux", win32: "Windows" }, platform, "platform");
    const cpu = named({ x64: "x86_64", arm64: os === "Linux" ? "aarch64" : "arm64" }, arch, "architecture");
    const file = `buf-${os}-${cpu}${os === "Windows" ? ".exe" : ""}`;
    const release = `https://github.com/bufbuild/buf/releases/download/v${version}`;
    return {
      name,
      version,
      url: `${release}/${file}`,
      file,
      checksumUrl: `${release}/sha256.txt`,
      algorithm: "sha256",
      entry: file,
      executable: true
    };
  }
  const os = named({ darwin: "osx", linux: "linux", win32: "windows" }, platform, "platform");
  const cpu = named({ x64: "x86_64", arm64: "aarch_64" }, arch, "architecture");
  const [group, artifact] = name === "protoc" ? ["com/google/protobuf", "protoc"] : ["io/grpc", "protoc-gen-grpc-java"];
  const file = `${artifact}-${version}-${os}-${cpu}.exe`;
  const url = `${MAVEN}/${group}/${artifact}/${version}/${file}`;
  return { name, version, url, file, checksumUrl: `${url}.sha1`, algorithm: "sha1", executable: true };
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
  if (!response.ok) throw new Error(`Cannot download ${url}: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

/**
 * Return the path of a tool, downloaded on its first use
 *
 * The download is kept only when it has the checksum its publisher gives.
 * @param tool - the tool
 * @param cache - the folder the tools are kept in
 * @param fetcher - `fetch`
 * @returns the path of its file
 */
export async function fetchTool(
  tool: Tool,
  cache: string = toolsCache(),
  fetcher: typeof fetch = fetch
): Promise<string> {
  const path = join(cache, tool.name, tool.version, tool.file);
  if (existsSync(path)) return path;
  const content = await download(fetcher, tool.url);
  const checksums = (await download(fetcher, tool.checksumUrl)).toString("utf8");
  const line = checksums.split("\n").find(text => !tool.entry || text.trim().endsWith(` ${tool.entry}`)) ?? "";
  const expected = line.trim().split(/\s+/)[0].toLowerCase();
  const actual = createHash(tool.algorithm).update(content).digest("hex");
  if (actual !== expected) {
    throw new Error(`${tool.url} does not have the checksum its publisher gives (${tool.algorithm} ${actual})`);
  }
  mkdirSync(dirname(path), { recursive: true });
  // Another process never sees half a file
  writeFileSync(`${path}.download`, content);
  if (tool.executable) chmodSync(`${path}.download`, 0o755);
  renameSync(`${path}.download`, path);
  return path;
}

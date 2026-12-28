import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { gunzipSync } from "node:zlib";
import { FakeRegistry } from "../test/registry.js";
import {
  createRegistryClient,
  buildImage,
  createImageConfiguration,
  isPinnedBaseImage,
  mergeEnv,
  pushImage,
  SCRATCH,
  writeLayoutArchive
} from "./image.js";
import { MediaTypes, parsePlatform, platformMatches, sha256, toOciMediaType } from "./oci.js";
import { parseImageReference } from "./reference.js";
import { RegistryClient, RegistryError } from "./registry.js";
import type { TarEntry } from "./tar.js";

/** Resolver answering a public address for any name */
const publicLookup = async () => ["93.184.216.34"];

const ENTRIES: TarEntry[] = [
  { path: "app/package.json", type: "file", mode: 0o644, content: Buffer.from('{"name":"app"}') },
  { path: "app/lib/index.js", type: "file", mode: 0o644, content: Buffer.from("console.log('hello')") },
  { path: "app/bin/run", type: "file", mode: 0o755, content: Buffer.from("#!/bin/sh\n") }
];

/**
 * Real registry used by the integration test: `podman run -d --rm -p 5005:5000 docker.io/library/registry:2`
 */
const LOCAL_REGISTRY = process.env.WEBDA_OCI_TEST_REGISTRY ?? "localhost:5005";

@suite
class ImageTest {
  @test
  async missingUploadLocation() {
    const client = new RegistryClient("registry.example.com", {
      fetch: async () => new Response(null, { status: 202 })
    });
    await assert.rejects(
      () => client.uploadBlob("test", "sha256:test", 0, () => Buffer.alloc(0)),
      /no Location header/
    );
  }

  folders: string[] = [];

  /**
   * Create a temporary folder removed after the test
   * @returns the folder
   */
  folder(): string {
    const folder = mkdtempSync(join(tmpdir(), "webda-oci-"));
    this.folders.push(folder);
    return folder;
  }

  afterEach() {
    this.folders.forEach(folder => rmSync(folder, { recursive: true, force: true }));
    this.folders = [];
  }

  /**
   * Publish a two platform base image in a registry
   * @param registry - the registry
   * @param repository - the repository
   * @returns digests of the base layers per architecture
   */
  seedBase(registry: FakeRegistry, repository = "base/node"): Record<string, string> {
    const layers: Record<string, string> = {};
    const manifests = [];
    for (const architecture of ["amd64", "arm64"]) {
      const layer = Buffer.from(`layer-${architecture}`);
      layers[architecture] = registry.addBlob(repository, layer);
      const config = {
        architecture,
        os: "linux",
        ...(architecture === "arm64" ? { variant: "v8" } : {}),
        config: { Env: ["PATH=/usr/bin", "NODE_VERSION=22"], Cmd: ["node"], Labels: { base: "yes" } },
        rootfs: { type: "layers", diff_ids: [sha256(layer)] },
        history: [{ created_by: "base" }]
      };
      const configBytes = Buffer.from(JSON.stringify(config));
      const configDigest = registry.addBlob(repository, configBytes);
      const manifest = {
        schemaVersion: 2,
        mediaType: MediaTypes.DOCKER_MANIFEST,
        config: { mediaType: MediaTypes.DOCKER_CONFIG, digest: configDigest, size: configBytes.length },
        layers: [{ mediaType: MediaTypes.DOCKER_LAYER_GZIP, digest: layers[architecture], size: layer.length }]
      };
      const digest = registry.addManifest(repository, `22-${architecture}`, manifest);
      manifests.push({
        mediaType: MediaTypes.DOCKER_MANIFEST,
        digest,
        size: Buffer.byteLength(JSON.stringify(manifest)),
        platform: { os: "linux", architecture, ...(architecture === "arm64" ? { variant: "v8" } : {}) }
      });
    }
    registry.addManifest(repository, "22", { schemaVersion: 2, mediaType: MediaTypes.DOCKER_LIST, manifests });
    return layers;
  }

  @test
  configuration() {
    assert.deepStrictEqual(mergeEnv(["PATH=/bin", "A=1"], { A: "2", B: "3" }), ["PATH=/bin", "A=2", "B=3"]);
    assert.deepStrictEqual(mergeEnv(undefined, {}), []);
    const config = createImageConfiguration(
      {
        architecture: "amd64",
        os: "linux",
        config: { Env: ["PATH=/bin"], Labels: { a: "1" }, Cmd: ["node"] },
        rootfs: { type: "layers", diff_ids: ["sha256:base"] }
      },
      "sha256:app",
      {
        baseImage: SCRATCH,
        workdir: "/app",
        entrypoint: ["node", "cli.js"],
        cmd: ["serve"],
        env: { NODE_ENV: "production" },
        labels: { b: "2" },
        user: "node",
        exposedPorts: ["18080", "53/udp"],
        mtime: 86400
      }
    );
    assert.deepStrictEqual(config.config, {
      Env: ["PATH=/bin", "NODE_ENV=production"],
      Labels: { a: "1", b: "2" },
      Cmd: ["serve"],
      WorkingDir: "/app",
      Entrypoint: ["node", "cli.js"],
      User: "node",
      ExposedPorts: { "18080/tcp": {}, "53/udp": {} }
    });
    assert.deepStrictEqual(config.rootfs.diff_ids, ["sha256:base", "sha256:app"]);
    assert.strictEqual(config.created, "1970-01-02T00:00:00Z");
    assert.strictEqual(config.history.length, 1);
    assert.ok(
      platformMatches({ os: "linux", architecture: "arm64" }, { os: "linux", architecture: "arm64", variant: "v8" })
    );
    assert.ok(
      !platformMatches(
        { os: "linux", architecture: "arm", variant: "v6" },
        { os: "linux", architecture: "arm", variant: "v7" }
      )
    );
    assert.ok(!platformMatches(undefined, { os: "linux", architecture: "amd64" }));
    assert.throws(() => parsePlatform("linux"), /Invalid platform/);
    // arm64/v8 matches entries with or without the v8 variant only
    const arm64v8 = parsePlatform("linux/arm64/v8");
    assert.deepStrictEqual(arm64v8, { os: "linux", architecture: "arm64", variant: "v8" });
    assert.ok(platformMatches({ os: "linux", architecture: "arm64", variant: "v8" }, arm64v8));
    assert.ok(!platformMatches({ os: "linux", architecture: "arm64", variant: "v9" }, arm64v8));
    // Only the Docker media types are converted
    assert.strictEqual(toOciMediaType(MediaTypes.DOCKER_LAYER_GZIP), MediaTypes.OCI_LAYER_GZIP);
    assert.strictEqual(
      toOciMediaType("application/vnd.oci.image.layer.v1.tar+zstd"),
      "application/vnd.oci.image.layer.v1.tar+zstd"
    );
    // A base configuration without layers
    const fromEmpty = createImageConfiguration({ architecture: "amd64", os: "linux" } as any, "sha256:app", {
      baseImage: SCRATCH
    });
    assert.deepStrictEqual(fromEmpty.rootfs, { type: "layers", diff_ids: ["sha256:app"] });
    // Plain http for the registries declared insecure
    const registryOptions = { dockerConfig: {}, insecureRegistries: ["registry.local:5000"] };
    assert.strictEqual(
      createRegistryClient("registry.local:5000", registryOptions).baseUrl,
      "http://registry.local:5000"
    );
    assert.strictEqual(createRegistryClient("ghcr.io", registryOptions).baseUrl, "https://ghcr.io");
  }

  @test
  async scratchReproducible() {
    const first = await buildImage(this.folder(), ENTRIES, {
      baseImage: SCRATCH,
      tags: ["1.0.0", "latest"],
      workdir: "/app"
    });
    const second = await buildImage(this.folder(), [...ENTRIES].reverse(), {
      baseImage: SCRATCH,
      tags: ["1.0.0", "latest"],
      workdir: "/app"
    });
    assert.strictEqual(first.root.digest, second.root.digest, "Same files give the same image");
    assert.strictEqual(first.root.mediaType, MediaTypes.OCI_MANIFEST);
    assert.strictEqual(first.images[0].manifest.layers.length, 1);
    assert.deepStrictEqual(first.images[0].config.rootfs.diff_ids.length, 1);
    const index = first.layout.readIndex();
    assert.deepStrictEqual(
      index.manifests.map(manifest => manifest.annotations["org.opencontainers.image.ref.name"]),
      ["1.0.0", "latest"]
    );
    assert.ok(existsSync(join(first.layout.path, "oci-layout")));
    // The layer is a valid gzip of the tar, with the unix OS code
    const layer = first.layout.readBlob(first.layer.digest);
    assert.strictEqual(layer[9], 3);
    assert.strictEqual(sha256(gunzipSync(layer)), first.images[0].config.rootfs.diff_ids[0]);
    const other = await buildImage(this.folder(), ENTRIES, { baseImage: SCRATCH, mtime: 10 });
    assert.notStrictEqual(other.root.digest, first.root.digest);
    // Several platforms from scratch: an index, with the annotations when there are some
    const multi = await buildImage(this.folder(), ENTRIES, {
      baseImage: SCRATCH,
      platforms: ["linux/amd64", "linux/arm64/v8"],
      annotations: { "org.opencontainers.image.title": "app" }
    });
    assert.strictEqual(multi.root.mediaType, MediaTypes.OCI_INDEX);
    assert.deepStrictEqual(multi.index.annotations, { "org.opencontainers.image.title": "app" });
    assert.strictEqual(multi.images[0].config.variant, undefined);
    assert.strictEqual(multi.images[1].config.variant, "v8");
    const bare = await buildImage(this.folder(), ENTRIES, {
      baseImage: SCRATCH,
      platforms: ["linux/amd64", "linux/arm64"],
      annotations: {}
    });
    assert.strictEqual(bare.index.annotations, undefined);
  }

  @test
  pinnedBaseImage() {
    const digest = `sha256:${"a".repeat(64)}`;
    assert.strictEqual(isPinnedBaseImage(SCRATCH), true);
    assert.strictEqual(isPinnedBaseImage(`node:22-slim@${digest}`), true);
    assert.strictEqual(isPinnedBaseImage(`ghcr.io/org/base@${digest}`), true);
    assert.strictEqual(isPinnedBaseImage("node:22-slim"), false);
    assert.strictEqual(isPinnedBaseImage("ghcr.io/org/base"), false);
  }

  @test
  async archive() {
    const folder = this.folder();
    const built = await buildImage(join(folder, "layout"), ENTRIES, { baseImage: SCRATCH });
    // The layout is kept by default
    await writeLayoutArchive(built.layout.path, join(folder, "kept.tar"));
    assert.ok(existsSync(join(folder, "layout", "index.json")));
    assert.ok(existsSync(join(folder, "kept.tar")));
    await writeLayoutArchive(built.layout.path, join(folder, "image.tar"), true);
    assert.ok(!existsSync(join(folder, "layout")));
    const listing = spawnSync("tar", ["-tf", join(folder, "image.tar")], { encoding: "utf8" });
    if (listing.status === 0) {
      assert.ok(listing.stdout.includes("index.json"));
      assert.ok(listing.stdout.includes(`blobs/sha256/${built.root.digest.substring(7)}`));
    }
  }

  @test
  async multiPlatformFromAuthenticatedRegistry() {
    const registry = await new FakeRegistry({ username: "user", password: "pass" }).start();
    try {
      const layers = this.seedBase(registry);
      const options = {
        baseImage: `${registry.host}/base/node:22`,
        platforms: ["linux/amd64", "linux/arm64"],
        credentials: { [registry.host]: { username: "user", password: "pass" } },
        env: { NODE_ENV: "production" },
        tags: ["1.0.0"]
      };
      const built = await buildImage(this.folder(), ENTRIES, options);
      assert.strictEqual(built.root.mediaType, MediaTypes.OCI_INDEX);
      assert.deepStrictEqual(
        built.index.manifests.map(manifest => `${manifest.platform.architecture}/${manifest.platform.variant ?? ""}`),
        ["amd64/", "arm64/v8"]
      );
      for (const image of built.images) {
        assert.strictEqual(image.manifest.layers.length, 2);
        assert.strictEqual(
          image.manifest.layers[0].mediaType,
          MediaTypes.OCI_LAYER_GZIP,
          "Docker media types become OCI"
        );
        assert.strictEqual(image.manifest.layers[0].digest, layers[image.platform.architecture]);
        assert.ok(built.layout.hasBlob(layers[image.platform.architecture]), "Base layers are in the layout");
        assert.deepStrictEqual(image.config.config.Env, ["PATH=/usr/bin", "NODE_VERSION=22", "NODE_ENV=production"]);
        assert.strictEqual(
          image.manifest.annotations["org.opencontainers.image.base.name"],
          `${registry.host}/base/node:22`
        );
      }
      assert.ok(registry.scopes.includes("repository:base/node:pull"));
      // The base layers already in the layout are not pulled again
      registry.requests = [];
      const again = await buildImage(built.layout.path, ENTRIES, options);
      assert.strictEqual(again.root.digest, built.root.digest);
      assert.deepStrictEqual(
        registry.requests.filter(request => Object.values(layers).some(layer => request.includes(layer))),
        []
      );

      await assert.rejects(
        () => buildImage(this.folder(), ENTRIES, { ...options, platforms: ["linux/s390x"] }),
        /no linux\/s390x image, available: linux\/amd64, linux\/arm64\/v8/
      );
      await assert.rejects(
        () => buildImage(this.folder(), ENTRIES, { ...options, baseImage: `${registry.host}/base/node:22-amd64` }),
        /single platform image/
      );
      await assert.rejects(
        () => buildImage(this.folder(), ENTRIES, { ...options, credentials: {} }),
        /Cannot get a token/
      );
      // A single platform base keeps its platform (even when requested platform differs, logging a warning)
      const single = await buildImage(this.folder(), ENTRIES, {
        ...options,
        baseImage: `${registry.host}/base/node:22-arm64`,
        platforms: ["linux/amd64"]
      });
      assert.deepStrictEqual(single.images[0].platform, { os: "linux", architecture: "arm64", variant: "v8" });

      // Empty blob response during buildImage
      await assert.rejects(
        () =>
          buildImage(this.folder(), ENTRIES, {
            ...options,
            platforms: ["linux/amd64"],
            fetch: (async (url: any, init: any) => {
              if (`${url}`.includes(layers.amd64)) {
                return new Response(null, { status: 200 });
              }
              return fetch(url, init);
            }) as any
          }),
        /Empty blob response/
      );
    } finally {
      await registry.stop();
    }
  }

  @test
  async pushMountsOrCopiesBaseLayers() {
    const source = await new FakeRegistry({ username: "user", password: "pass" }).start();
    const other = await new FakeRegistry().start();
    try {
      const layers = this.seedBase(source);
      const credentials = { [source.host]: { username: "user", password: "pass" } };
      const built = await buildImage(this.folder(), ENTRIES, {
        baseImage: `${source.host}/base/node:22`,
        platforms: ["linux/amd64", "linux/arm64"],
        credentials,
        includeBaseLayers: false
      });
      assert.ok(!built.layout.hasBlob(layers.amd64));

      // Same registry: base layers are mounted
      const digest = await pushImage(built, parseImageReference(`${source.host}/my/app`), ["1.0.0", "latest"], {
        credentials
      });
      assert.strictEqual(digest, built.root.digest);
      assert.ok(source.requests.some(request => request.includes("mount=") && request.includes("from=base%2Fnode")));
      assert.ok(source.blobs.get("my/app").has(layers.arm64));
      assert.ok(source.manifests.get("my/app").has("latest"));
      for (const image of built.images) {
        assert.ok(
          source.manifests.get("my/app").has(image.descriptor.digest),
          "Platform manifests are pushed by digest"
        );
      }
      assert.ok(source.scopes.includes("repository:my/app:pull,push"));

      // Pushing again skips the existing blobs
      const uploads = source.requests.filter(
        request => request.startsWith("PUT") && request.includes("/blobs/uploads/")
      ).length;
      await pushImage(built, parseImageReference(`${source.host}/my/app`), ["1.0.0"], { credentials });
      assert.strictEqual(
        source.requests.filter(request => request.startsWith("PUT") && request.includes("/blobs/uploads/")).length,
        uploads
      );

      // Other registry: base layers are copied
      await pushImage(built, parseImageReference(`${other.host}/my/app:ignored`), ["1.0.0"], { credentials });
      assert.ok(other.blobs.get("my/app").has(layers.amd64));
      assert.ok(built.layout.hasBlob(layers.amd64), "The copied base layers are kept in the layout");
      const client = new RegistryClient(other.host);
      const pushed = await client.getManifest("my/app", "1.0.0");
      assert.strictEqual(pushed.digest, built.root.digest);
      assert.strictEqual(pushed.mediaType, MediaTypes.OCI_INDEX);

      // Missing blob with no base image or empty base blob response during pushImage
      const missingDigest = sha256("missing-layer-blob");
      const brokenImage = {
        ...built,
        base: undefined,
        images: [
          {
            ...built.images[0],
            manifest: {
              ...built.images[0].manifest,
              layers: [{ mediaType: MediaTypes.OCI_LAYER_GZIP, digest: missingDigest, size: 1 }]
            }
          }
        ]
      };
      await assert.rejects(
        () => pushImage(brokenImage, parseImageReference(`${other.host}/my/app2`), ["1.0.0"]),
        /no base image to retrieve it from/
      );
      await assert.rejects(
        () =>
          pushImage(
            { ...brokenImage, base: parseImageReference(`${source.host}/base/node:22`) },
            parseImageReference(`${other.host}/my/app2`),
            ["1.0.0"],
            {
              fetch: (async (url: any, init: any) =>
                init?.method === "HEAD"
                  ? new Response(null, { status: `${url}`.includes(missingDigest) ? 404 : 200 })
                  : new Response(null, { status: 200 })) as any
            }
          ),
        /Empty blob response/
      );
    } finally {
      await source.stop();
      await other.stop();
    }
  }

  @test
  async registryErrors() {
    const registry = await new FakeRegistry().start();
    try {
      const client = new RegistryClient(registry.host);
      await assert.rejects(
        () => client.getManifest("missing", "latest"),
        /Get manifest missing:latest on .* failed: 404/
      );
      await assert.rejects(() => client.getBlob("missing", sha256("x")), /404/);
      assert.strictEqual(await client.hasBlob("missing", sha256("x")), false);
      assert.strictEqual(await client.mountBlob("app", sha256("x"), "missing"), false);
      const digest = registry.addManifest("app", "1", { schemaVersion: 2, mediaType: MediaTypes.OCI_MANIFEST });
      await assert.rejects(() => client.getManifest("app", sha256("other")), /404/);
      assert.strictEqual((await client.getManifest("app", digest)).digest, digest);
      assert.strictEqual(new RegistryClient("ghcr.io").baseUrl, "https://ghcr.io");
      assert.strictEqual(new RegistryClient("docker.io").baseUrl, "https://registry-1.docker.io");
      assert.strictEqual(
        new RegistryClient("registry.local:5000", { insecure: true }).baseUrl,
        "http://registry.local:5000"
      );
    } finally {
      await registry.stop();
    }
  }

  @test
  async redirectionToAnotherLocalServiceIsRefused() {
    const hits: string[] = [];
    const registry = createServer((req, res) => {
      hits.push(`registry ${req.method} ${req.url}`);
      res.writeHead(307, { location: `http://${req.url?.includes("byname") ? "localhost" : "127.0.0.1"}:22021/blob` });
      res.end();
    });
    const other = createServer((req, res) => {
      hits.push(`other ${req.method} ${req.url}`);
      res.end("internal");
    });
    await new Promise<void>(ok => registry.listen(22020, "127.0.0.1", ok));
    await new Promise<void>(ok => other.listen(22021, "127.0.0.1", ok));
    try {
      const client = new RegistryClient("127.0.0.1:22020");
      await assert.rejects(
        () => client.getBlob("library/app", "sha256:0000"),
        (err: any) =>
          err instanceof RegistryError && err.status === 502 && /redirection that is refused/.test(err.message)
      );
      assert.deepStrictEqual(hits, ["registry GET /v2/library/app/blobs/sha256:0000"]);
      // A name is resolved before it is contacted
      await assert.rejects(
        () => client.getBlob("library/byname", "sha256:0000"),
        (err: any) =>
          err instanceof RegistryError &&
          /Host 'localhost' resolves to an address that is not allowed \(see allowedRegistryNetworks/.test(err.message)
      );
      assert.strictEqual(hits.length, 2);
      // The operator can allow the network of a service of its own
      hits.length = 0;
      const allowed = new RegistryClient("127.0.0.1:22020", { allowedNetworks: ["127.0.0.0/8"] });
      assert.strictEqual(await (await allowed.getBlob("library/app", "sha256:0000")).text(), "internal");
      assert.deepStrictEqual(hits, ["registry GET /v2/library/app/blobs/sha256:0000", "other GET /blob"]);
    } finally {
      await new Promise(ok => registry.close(ok));
      await new Promise(ok => other.close(ok));
    }
  }

  @test
  async namedAddressesAreChecked() {
    const calls: { url: string; method: string; authorization?: string; accept?: string }[] = [];
    /**
     * @param routes - response per URL
     * @param options - client options
     * @param registry - registry host
     * @returns a client answering from the routes
     */
    const client = (routes: Record<string, () => Response>, options: any = {}, registry = "registry.example.com") => {
      calls.length = 0;
      return new RegistryClient(registry, {
        credentials: { token: "secret" },
        lookup: async (host: string) =>
          host.startsWith("internal")
            ? ["93.184.216.34", "10.0.0.7"]
            : host.startsWith("nowhere")
              ? []
              : ["93.184.216.34"],
        ...options,
        fetch: (async (url: any, init: any = {}) => {
          calls.push({
            url: `${url}`,
            method: init.method,
            authorization: init.headers?.authorization,
            accept: init.headers?.accept
          });
          assert.strictEqual(init.redirect, "manual");
          return (routes[`${url}`] ?? (() => new Response("missing", { status: 404 })))();
        }) as any
      });
    };
    const to =
      (location: string, status = 307) =>
      () =>
        new Response(null, { status, headers: { location } });
    const refused = (pattern: RegExp) => (err: any) =>
      err instanceof RegistryError && err.status === 502 && pattern.test(err.message);
    const start = "https://registry.example.com/v2/a/blobs/sha256:1";
    const get = (c: RegistryClient) => c.request("GET", "/v2/a/blobs/sha256:1", [], { headers: { accept: "x/y" } });

    // A redirection to a public host is followed without the credentials of the registry, a relative one with them
    let c = client({
      [start]: to("/v2/a/blobs/moved", 302),
      "https://registry.example.com/v2/a/blobs/moved": to("https://cdn.example.net/blob?sig=1", 301),
      "https://cdn.example.net/blob?sig=1": to("https://[2606:4700::1]/blob", 308),
      "https://[2606:4700::1]/blob": () => new Response("content")
    });
    assert.strictEqual(await (await get(c)).text(), "content");
    assert.deepStrictEqual(
      calls.map(call => [call.url.replace("https://", ""), call.authorization, call.accept]),
      [
        ["registry.example.com/v2/a/blobs/sha256:1", "Bearer secret", "x/y"],
        ["registry.example.com/v2/a/blobs/moved", "Bearer secret", "x/y"],
        ["cdn.example.net/blob?sig=1", undefined, "x/y"],
        ["[2606:4700::1]/blob", undefined, "x/y"]
      ]
    );

    // An absolute name is the registry itself, and any other host is contacted as it was checked
    c = client({
      [start]: to("https://Registry.example.com./v2/a/blobs/moved"),
      "https://registry.example.com/v2/a/blobs/moved": to("https://CDN.example.net./blob"),
      "https://cdn.example.net/blob": () => new Response("dotted")
    });
    assert.strictEqual(await (await get(c)).text(), "dotted");
    assert.deepStrictEqual(
      calls.map(call => call.authorization),
      ["Bearer secret", "Bearer secret", undefined]
    );

    // Refused targets are never contacted
    const targets: [string, RegExp, any?][] = [
      ["https://internal.example.net/blob", /resolves to an address that is not allowed \(/],
      ["https://nowhere.example.net/blob", /resolves to an address that is not allowed \(/],
      ["https://169.254.169.254/latest/meta-data", /Address '169\.254\.169\.254' is not allowed/],
      ["https://[::1]/blob", /Address '::1' is not allowed/],
      ["http://cdn.example.net/blob", /Scheme 'http:' is not allowed/],
      ["file:///etc/passwd", /Scheme 'file:' is not allowed/],
      ["https://user:pass@cdn.example.net/blob", /Credentials in the URL/],
      ["https://registry.example.com:8443/blob", /resolves|not allowed/, { lookup: async () => ["127.0.0.1"] }],
      [
        "https://cdn.example.net/blob",
        /Host 'cdn\.example\.net' is not allowed/,
        { allowedHosts: ["*.cdn.example.org"] }
      ]
    ];
    for (const [location, pattern, options] of targets) {
      c = client({ [start]: to(location) }, options);
      await assert.rejects(() => get(c), refused(pattern), location);
      assert.strictEqual(calls.length, 1, location);
    }
    c = client({ [start]: to("http://[") });
    await assert.rejects(() => get(c), refused(/invalid redirection/));

    // The lists of the operator open a host or a network
    c = client(
      {
        [start]: to("https://internal.cdn.example.org/blob"),
        "https://internal.cdn.example.org/blob": () => new Response("ok")
      },
      { allowedHosts: ["*.cdn.example.org"], allowedNetworks: ["10.0.0.0/8"] }
    );
    assert.strictEqual(await (await get(c)).text(), "ok");
    // A registry reached over http may name an http address, still a public one
    c = client(
      {
        "http://registry.local:5000/v2/a/blobs/sha256:1": to("http://cdn.example.net/blob"),
        "http://cdn.example.net/blob": () => new Response("ok")
      },
      { insecure: true },
      "registry.local:5000"
    );
    assert.strictEqual(await (await get(c)).text(), "ok");

    // No endless redirection
    c = client({ [start]: to(start) });
    await assert.rejects(() => get(c), refused(/redirects more than 5 times/));
    assert.strictEqual(calls.length, 6);

    // A redirection of a request with a body, or without a location, is the answer
    c = client({ "https://registry.example.com/v2/a/blobs/uploads/": to("https://cdn.example.net/upload") });
    assert.strictEqual((await c.request("POST", "/v2/a/blobs/uploads/", [])).status, 307);
    c = client({ [start]: () => new Response(null, { status: 302 }) });
    assert.strictEqual((await get(c)).status, 302);
    assert.strictEqual(calls.length, 1);

    // An upload location on another host is checked, and gets no credentials
    c = client({
      "https://registry.example.com/v2/a/blobs/uploads/": () =>
        new Response(null, { status: 202, headers: { location: "https://internal.example.net/upload" } })
    });
    await assert.rejects(
      () => c.uploadBlob("a", "sha256:1", 1, () => Buffer.from("x")),
      refused(/location that is refused/)
    );
    assert.strictEqual(calls.length, 1);

    // The token service named by a challenge is checked before the credentials are sent to it
    for (const [realm, pattern] of [
      ["http://169.254.169.254/token", /token service that is refused/],
      ["https://internal.example.net/token", /token service that is refused/]
    ] as [string, RegExp][]) {
      c = client(
        {
          "https://registry.example.com/v2/": () =>
            new Response("", { status: 401, headers: { "www-authenticate": `Bearer realm="${realm}"` } })
        },
        { credentials: { username: "u", password: "p" } }
      );
      await assert.rejects(() => c.request("GET", "/v2/", []), refused(pattern), realm);
      assert.strictEqual(calls.length, 1, realm);
    }
    c = client(
      {
        "https://registry.example.com/v2/": () =>
          new Response("", { status: 401, headers: { "www-authenticate": 'Bearer realm="not a url"' } })
      },
      { credentials: { username: "u", password: "p" } }
    );
    await assert.rejects(() => c.request("GET", "/v2/", []), /invalid realm/);

    // A redirection of the token service is checked too, and followed without the credentials
    const realm = (location: string, service?: () => Response) => ({
      "https://registry.example.com/v2/": () =>
        new Response("", { status: 401, headers: { "www-authenticate": 'Bearer realm="https://auth.example.net/t"' } }),
      "https://auth.example.net/t": to(location),
      ...(service ? { [location]: service } : {})
    });
    const user = { credentials: { username: "u", password: "p" } };
    c = client(realm("https://internal.example.net/t"), user);
    await assert.rejects(() => c.request("GET", "/v2/", []), refused(/redirection that is refused/));
    assert.strictEqual(calls.length, 2);
    c = client(
      realm("https://auth2.example.net/t", () => new Response("{}")),
      user
    );
    await assert.rejects(() => c.request("GET", "/v2/", []), /returned no token/);
    assert.match(`${calls[1].authorization}`, /^Basic /);
    assert.strictEqual(calls[2].authorization, undefined);

    // The challenge of another host is not answered
    c = client(
      {
        [start]: to("https://cdn.example.net/blob"),
        "https://cdn.example.net/blob": () =>
          new Response("", { status: 401, headers: { "www-authenticate": 'Bearer realm="https://cdn.example.net/t"' } })
      },
      user
    );
    assert.strictEqual((await get(c)).status, 401);
    assert.strictEqual((await get(c)).status, 401);
    assert.ok(!calls.some(call => call.url === "https://cdn.example.net/t" || call.authorization));

    // A network that cannot be read is found before any request
    assert.throws(() => client({}, { allowedNetworks: ["10.0.0.0/"] }), /Invalid network/);
  }

  @test
  async tokenVariants() {
    const calls: { url: string; init: any }[] = [];
    const fakeFetch: any = async (url: any, init: any = {}) => {
      calls.push({ url: `${url}`, init });
      if (`${url}`.startsWith("https://auth.example.com")) {
        return new Response(JSON.stringify({ access_token: "oauth" }), { status: 200 });
      }
      if (init.headers?.authorization === "Bearer oauth" || init.headers?.authorization === "Bearer static") {
        return new Response("{}", { status: 200 });
      }
      if (init.headers?.authorization?.startsWith("Basic")) {
        return new Response("{}", { status: 200 });
      }
      return new Response("", {
        status: 401,
        headers: { "www-authenticate": `Bearer realm="https://auth.example.com/token",service="svc"` }
      });
    };
    const identity = new RegistryClient("registry.example.com", {
      credentials: { identityToken: "refresh" },
      fetch: fakeFetch,
      lookup: publicLookup
    });
    assert.strictEqual((await identity.request("GET", "/v2/", ["repository:a:pull"])).status, 200);
    const tokenCall = calls.find(call => call.url.startsWith("https://auth.example.com"));
    assert.strictEqual(tokenCall.init.method, "POST");
    assert.ok(`${tokenCall.init.body}`.includes("grant_type=refresh_token"));

    calls.length = 0;
    const staticToken = new RegistryClient("registry.example.com", {
      credentials: { token: "static" },
      fetch: fakeFetch
    });
    assert.strictEqual((await staticToken.request("GET", "/v2/", [])).status, 200);
    assert.strictEqual(calls.length, 1, "A static token is sent upfront");

    const basicFetch: any = async (_url: any, init: any = {}) =>
      init.headers?.authorization
        ? new Response("{}", { status: 200 })
        : new Response("", { status: 401, headers: { "www-authenticate": 'Basic realm="x"' } });
    const basic = new RegistryClient("registry.example.com", {
      credentials: { username: "u", password: "p" },
      fetch: basicFetch
    });
    assert.strictEqual((await basic.request("GET", "/v2/", [])).status, 200);
    const anonymous = new RegistryClient("registry.example.com", { fetch: basicFetch });
    assert.strictEqual((await anonymous.request("GET", "/v2/", [])).status, 401);

    // A user name without password, for a basic then a bearer challenge
    const userOnly = `Basic ${Buffer.from("u:").toString("base64")}`;
    calls.length = 0;
    const recordingBasicFetch: any = async (url: any, init: any = {}) => {
      calls.push({ url: `${url}`, init });
      return basicFetch(url, init);
    };
    const basicUser = new RegistryClient("registry.example.com", {
      credentials: { username: "u" },
      fetch: recordingBasicFetch
    });
    assert.strictEqual((await basicUser.request("GET", "/v2/", [])).status, 200);
    assert.strictEqual(calls.at(-1).init.headers.authorization, userOnly);
    calls.length = 0;
    // The token service has no service name
    const bareRealmFetch: any = async (url: any, init: any = {}) => {
      calls.push({ url: `${url}`, init });
      if (`${url}`.startsWith("https://auth.example.com")) {
        return new Response(JSON.stringify({ token: "oauth" }), { status: 200 });
      }
      return init.headers?.authorization === "Bearer oauth"
        ? new Response("{}", { status: 200 })
        : new Response("", {
            status: 401,
            headers: { "www-authenticate": 'Bearer realm="https://auth.example.com/token"' }
          });
    };
    const bearerUser = new RegistryClient("registry.example.com", {
      credentials: { username: "u" },
      fetch: bareRealmFetch,
      lookup: publicLookup
    });
    assert.strictEqual((await bearerUser.request("GET", "/v2/", ["repository:a:pull"])).status, 200);
    let token = calls.find(call => call.url.startsWith("https://auth.example.com"));
    assert.strictEqual(token.url, "https://auth.example.com/token?scope=repository%3Aa%3Apull");
    assert.strictEqual(token.init.headers.authorization, userOnly);
    // An identity token without service nor scope
    calls.length = 0;
    const bareIdentity = new RegistryClient("registry.example.com", {
      credentials: { identityToken: "refresh" },
      fetch: bareRealmFetch,
      lookup: publicLookup
    });
    assert.strictEqual((await bareIdentity.request("GET", "/v2/", [])).status, 200);
    token = calls.find(call => call.url.startsWith("https://auth.example.com"));
    assert.strictEqual(`${token.init.body}`, "grant_type=refresh_token&refresh_token=refresh&client_id=webda");

    // A manifest without media type has the one of the response, a put without digest header the computed one
    const manifestBytes = Buffer.from('{"schemaVersion":2}');
    const headerOnly = new RegistryClient("registry.example.com", {
      fetch: (async (_url: any, init: any = {}) =>
        init.method === "PUT"
          ? new Response("", { status: 201 })
          : new Response(manifestBytes, {
              status: 200,
              headers: { "content-type": `${MediaTypes.OCI_MANIFEST}; charset=utf-8` }
            })) as any
    });
    assert.strictEqual((await headerOnly.getManifest("app", "1")).mediaType, MediaTypes.OCI_MANIFEST);
    assert.strictEqual(
      await headerOnly.putManifest("app", "1", manifestBytes, MediaTypes.OCI_MANIFEST),
      sha256(manifestBytes)
    );

    // Edge cases in RegistryClient
    const staticChallengeClient = new RegistryClient("registry.example.com", {
      credentials: { token: "tok" },
      fetch: (async () =>
        new Response("", {
          status: 401,
          headers: { "www-authenticate": 'Bearer realm="https://auth.example.com/token"' }
        })) as any
    });
    assert.strictEqual((await staticChallengeClient.request("GET", "/v2/", ["s"])).status, 401);
    assert.strictEqual(
      await (staticChallengeClient as any).getToken({ scheme: "bearer", parameters: {} }, ["s"]),
      "tok"
    );

    const noRealm = new RegistryClient("registry.example.com", {
      fetch: (async () =>
        new Response("", { status: 401, headers: { "www-authenticate": 'Bearer service="svc"' } })) as any
    });
    await assert.rejects(() => noRealm.request("GET", "/v2/", ["s"]), /without realm/);

    const noToken = new RegistryClient("registry.example.com", {
      lookup: publicLookup,
      fetch: (async (url: any) =>
        `${url}`.startsWith("https://auth.example.com")
          ? new Response("{}", { status: 200 })
          : new Response("", {
              status: 401,
              headers: { "www-authenticate": 'Bearer realm="https://auth.example.com/token"' }
            })) as any
    });
    await assert.rejects(() => noToken.request("GET", "/v2/", ["s"]), /returned no token/);

    const noChallenge = new RegistryClient("registry.example.com", {
      fetch: (async () => new Response("", { status: 401 })) as any
    });
    assert.strictEqual((await noChallenge.request("GET", "/v2/", ["s"])).status, 401);

    const badDigestClient = new RegistryClient("registry.example.com", {
      fetch: (async () => new Response("{}", { status: 200 })) as any
    });
    await assert.rejects(() => badDigestClient.getManifest("app", sha256("wrong")), /has digest/);

    const mount202 = new RegistryClient("registry.example.com", {
      fetch: (async () => new Response("", { status: 202 })) as any
    });
    assert.strictEqual(await mount202.mountBlob("app", sha256("x"), "from"), false);

    const mount404 = new RegistryClient("registry.example.com", {
      fetch: (async () => new Response("", { status: 404 })) as any
    });
    assert.strictEqual(await mount404.mountBlob("app", sha256("x"), "from"), false);

    const errorClient = new RegistryClient("registry.example.com", {
      fetch: (async (_url: any, init: any) => {
        if (init?.method === "POST") return new Response("err", { status: 500 });
        return new Response("err", { status: 500 });
      }) as any
    });
    await assert.rejects(() => errorClient.mountBlob("app", sha256("x"), "from"), /Mount blob .* failed: 500/);
    await assert.rejects(
      () => errorClient.uploadBlob("app", sha256("x"), 0, () => Buffer.alloc(0)),
      /Start upload .* failed: 500/
    );
    await assert.rejects(
      () => errorClient.putManifest("app", "1", Buffer.from("{}"), MediaTypes.OCI_MANIFEST),
      /Put manifest .* failed: 500/
    );

    const putUploadFail = new RegistryClient("registry.example.com", {
      fetch: (async (_url: any, init: any) =>
        init?.method === "POST"
          ? new Response("", { status: 202, headers: { location: "/v2/app/blobs/uploads/1" } })
          : new Response("err", { status: 500 })) as any
    });
    await assert.rejects(
      () => putUploadFail.uploadBlob("app", sha256("x"), 0, () => Buffer.alloc(0)),
      /Upload of .* failed: 500/
    );
  }

  @test
  async localRegistry() {
    // Integration with a real registry when available
    const client = new RegistryClient(LOCAL_REGISTRY);
    try {
      await client.request("GET", "/v2/", []);
    } catch {
      console.log(`No registry on ${LOCAL_REGISTRY}, skipping the integration test`);
      return;
    }
    const base = await buildImage(
      this.folder(),
      [{ path: "etc/base", type: "file", mode: 0o644, content: Buffer.from("base") }],
      {
        baseImage: SCRATCH,
        platforms: ["linux/amd64"]
      }
    );
    await pushImage(base, parseImageReference(`${LOCAL_REGISTRY}/webda-test/base`), ["1"]);
    const built = await buildImage(this.folder(), ENTRIES, {
      baseImage: `${LOCAL_REGISTRY}/webda-test/base:1`,
      includeBaseLayers: false,
      tags: ["1"]
    });
    const digest = await pushImage(built, parseImageReference(`${LOCAL_REGISTRY}/webda-test/app`), ["1"]);
    const pushed = await client.getManifest("webda-test/app", "1");
    assert.strictEqual(pushed.digest, digest);
    assert.strictEqual(pushed.json.layers.length, 2);
    const config = JSON.parse(
      Buffer.from(await (await client.getBlob("webda-test/app", pushed.json.config.digest)).arrayBuffer()).toString()
    );
    assert.strictEqual(config.rootfs.diff_ids.length, 2);
    assert.ok(readFileSync(built.layout.blobPath(built.layer.digest)).length > 0);
  }
}

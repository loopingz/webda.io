import { ServiceParameters } from "./serviceparameters.js";
import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import { getMetadata } from "@webda/decorators";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { ResourceServiceParameters } from "./resource.service.js";
import { runWithInstanceStorage } from "../core/instancestorage.js";
import { useSchemaDefaults } from "../test/objects.js";

useSchemaDefaults();

/**
 * Unit coverage for the @Route decorators and parameter loading on
 * ResourceService. The full integration spec still needs a refactor before
 * it can run under @webda/test.
 */
@suite
class ResourceUnitTest {
  @test
  parametersNormalizeTrailingSlashAndDefaults() {
    const params = new ResourceServiceParameters({ url: "/assets" });
    assert.strictEqual(params.url, "/assets/");
    assert.strictEqual(params.folder, "./assets/");
    assert.strictEqual(params.index, "index.html");
    assert.strictEqual(params.indexFallback, true);
    assert.strictEqual(params.allowHiddenFiles, false);
  }

  @test
  parametersNormalizeWhenLoadedFromConfiguration() {
    // The application builds parameters as `new Parameters().load(config)`
    const params = new ResourceServiceParameters().load({ url: "/assets" });
    assert.strictEqual(params.url, "/assets/");
    assert.strictEqual(params.folder, "./assets/");
    assert.strictEqual(params.index, "index.html");
    const admin = new ResourceServiceParameters().load({ url: "admin", folder: "./webui" });
    assert.strictEqual(admin.url, "/admin/");
    assert.strictEqual(admin.folder, "./webui/");
  }

  @test
  async folderUrlWithoutTrailingSlashRedirects() {
    const mod = await import("./resource.service.js");
    const tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "webda-resource-"));
    try {
      const svc: any = new (mod.ResourceService as any)(
        "ResourceDir",
        new ResourceServiceParameters().load({ url: "/d", folder: tmpDir })
      );
      const routes: Record<string, any> = {};
      svc.addRoute = (url: string, _methods: string[], handler: any) => (routes[url] = handler);
      svc.resolve();
      await svc.init();
      // Its routes are registered once
      assert.deepStrictEqual(ServiceParameters.getStartReads(svc.getParameters()).sort(), ["rootRedirect", "url"]);
      // index.html loads app.js relatively: from /d it would resolve to /app.js
      let location: string | undefined;
      const ctx: any = {
        redirect: (url: string) => (location = url),
        getHttpContext: () => ({ getSearch: () => "?x=1", getAbsoluteUrl: (suffix: string) => `http://host${suffix}` })
      };
      routes["/d"].call(svc, ctx);
      assert.strictEqual(location, "http://host/d/?x=1");
    } finally {
      nodeFs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  @test
  async relativeFolderResolvesFromTheApplication() {
    // An application executable started from another directory serves the application files
    const mod = await import("./resource.service.js");
    const appDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "webda-resource-app-"));
    try {
      nodeFs.mkdirSync(nodePath.join(appDir, "webui"));
      const application: any = { getPath: () => appDir };
      await runWithInstanceStorage({ application }, async () => {
        const svc: any = new (mod.ResourceService as any)(
          "ResourceApp",
          new ResourceServiceParameters().load({ url: "/ui", folder: "./webui" })
        );
        svc.resolve();
        assert.strictEqual(svc._resolved, nodePath.join(appDir, "webui"));
        assert.strictEqual(svc.fileOnly, false);
        // An absolute folder is kept
        const absolute: any = new (mod.ResourceService as any)(
          "ResourceAbs",
          new ResourceServiceParameters().load({ url: "/abs", folder: nodePath.join(appDir, "webui") })
        );
        absolute.resolve();
        assert.strictEqual(absolute._resolved, nodePath.join(appDir, "webui"));
      });
    } finally {
      nodeFs.rmSync(appDir, { recursive: true, force: true });
    }
  }

  @test
  async serveRoutesAreRegisteredViaDecorator() {
    // Import triggers the decorators on _serve
    const mod = await import("./resource.service.js");
    const routes: Record<string, any[]> = getMetadata(mod.ResourceService as any)?.["webda.route"] || {};
    assert.ok(routes["."], 'Expected @Route(".") on _serve');
    assert.ok(routes["./{+resource}"], 'Expected @Route("./{+resource}") on _serve');
    assert.strictEqual(routes["."][0].openapi.get.operationId, "getResource");
    assert.strictEqual(routes["./{+resource}"][0].openapi.get.operationId, "getResources");
  }

  @test
  async initRegistersRootRedirectRouteOnlyWhenEnabled() {
    const mod = await import("./resource.service.js");
    const tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "webda-resource-"));
    try {
      // Without rootRedirect → init adds no programmatic routes
      const noRedirectAdds: string[] = [];
      const noRedirectSvc: any = new (mod.ResourceService as any)(
        "ResourceA",
        new ResourceServiceParameters({ url: "/a", folder: tmpDir, rootRedirect: false })
      );
      noRedirectSvc.addRoute = (url: string) => noRedirectAdds.push(url);
      noRedirectSvc.resolve();
      await noRedirectSvc.init();
      // Only the folder URL without its trailing slash
      assert.deepStrictEqual(noRedirectAdds, ["/a"]);

      // With rootRedirect → init adds the "/" route
      const redirectAdds: string[] = [];
      const redirectSvc: any = new (mod.ResourceService as any)(
        "ResourceB",
        new ResourceServiceParameters({ url: "/b", folder: tmpDir, rootRedirect: true })
      );
      redirectSvc.addRoute = (url: string) => redirectAdds.push(url);
      redirectSvc.resolve();
      await redirectSvc.init();
      assert.deepStrictEqual(redirectAdds.sort(), ["/", "/b"]);
    } finally {
      nodeFs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  @test
  async redirectHandlerSetsCacheControlAndLocation() {
    const mod = await import("./resource.service.js");
    const svc: any = new (mod.ResourceService as any)(
      "ResourceRedirect",
      new ResourceServiceParameters({ url: "/r", folder: nodeOs.tmpdir(), rootRedirect: true })
    );
    const headers: Record<string, string> = {};
    const ctx: any = {
      setHeader: (k: string, v: string) => {
        headers[k] = v;
      },
      redirect: (url: string) => {
        headers["Location"] = url;
      },
      getHttpContext: () => ({ getAbsoluteUrl: (suffix: string) => `http://host${suffix}` })
    };
    svc._redirect(ctx);
    assert.strictEqual(headers["cache-control"], svc.getParameters().cacheControl);
    assert.strictEqual(headers["Location"], "http://host/r/");
  }

  @test
  async serveChecksPathTraversalAndSymlinks() {
    const mod = await import("./resource.service.js");
    const tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "webda-resource-serve-"));
    const outsideDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "webda-resource-outside-"));
    try {
      nodeFs.writeFileSync(nodePath.join(tmpDir, "index.html"), "<h1>ok</h1>");
      nodeFs.mkdirSync(nodePath.join(tmpDir, "subdir"));
      nodeFs.writeFileSync(nodePath.join(outsideDir, "secret.txt"), "secret");
      nodeFs.symlinkSync(nodePath.join(outsideDir, "secret.txt"), nodePath.join(tmpDir, "link.txt"));

      const svc: any = new (mod.ResourceService as any)(
        "ResourceServe",
        new ResourceServiceParameters({ url: "/s", folder: tmpDir, indexFallback: false, allowHiddenFiles: true })
      );
      svc.addRoute = () => {};
      svc.resolve();
      await svc.init();

      const makeCtx = (resource?: string) => ({
        parameter: (k: string) => (k === "resource" ? resource : undefined),
        writeHead: () => {},
        pipeline: (stream: any) =>
          new Promise<void>((resolve, reject) => {
            stream.on("data", () => {});
            stream.on("end", () => resolve());
            stream.on("error", reject);
          })
      });

      await svc._serve(makeCtx(undefined));
      await svc._serve(makeCtx("index.html"));
      await assert.rejects(async () => svc._serve(makeCtx("../secret.txt")), /Unauthorized/);
      await assert.rejects(async () => svc._serve(makeCtx("missing.html")), /Resource not found/);
      await assert.rejects(async () => svc._serve(makeCtx("subdir")), /Resource not found/);
      await assert.rejects(async () => svc._serve(makeCtx("link.txt")), /Unauthorized/);

      const fallbackSvc: any = new (mod.ResourceService as any)(
        "ResourceFallback",
        new ResourceServiceParameters({ url: "/fb", folder: tmpDir, indexFallback: true, allowHiddenFiles: false })
      );
      fallbackSvc.addRoute = () => {};
      fallbackSvc.resolve();
      await fallbackSvc.init();
      await assert.rejects(async () => fallbackSvc._serve(makeCtx(".hidden")), /Hidden files are not allowed/);
      await fallbackSvc._serve(makeCtx("spa-route"));
    } finally {
      nodeFs.rmSync(tmpDir, { recursive: true, force: true });
      nodeFs.rmSync(outsideDir, { recursive: true, force: true });
    }
  }

  @test
  async rootUrlUnknownTypeAndNoApplication() {
    const mod = await import("./resource.service.js");
    // A url already ending with a slash is kept
    assert.strictEqual(new ResourceServiceParameters().load({ url: "/assets/" }).url, "/assets/");
    const tmpDir = nodeFs.realpathSync(nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "webda-resource-root-")));
    const cwd = process.cwd();
    try {
      nodeFs.writeFileSync(nodePath.join(tmpDir, "data.webdaunknown"), "raw");
      // Served at the root: there is no bare URL to redirect to the folder
      const adds: string[] = [];
      const svc: any = new (mod.ResourceService as any)(
        "ResourceRoot",
        new ResourceServiceParameters().load({ url: "/", folder: tmpDir })
      );
      svc.addRoute = (url: string) => adds.push(url);
      svc.resolve();
      await svc.init();
      assert.deepStrictEqual(adds, []);
      // A file of unknown type is served as binary
      let head: any;
      await svc._serve({
        parameter: (k: string) => (k === "resource" ? "data.webdaunknown" : undefined),
        writeHead: (_code: number, headers: any) => (head = headers),
        // Read the file to its end: the folder is removed right after, a pending open would fail unhandled
        pipeline: async (stream: any) => {
          for await (const chunk of stream) {
            assert.strictEqual(chunk.toString(), "raw");
          }
        }
      });
      assert.strictEqual(head["content-type"], "application/octet-stream");
      assert.strictEqual(head["content-length"], 3);

      // Without application a relative folder resolves from the current directory
      nodeFs.mkdirSync(nodePath.join(tmpDir, "webui"));
      vi.mocked(process.cwd).mockReturnValue(tmpDir);
      await runWithInstanceStorage({ application: undefined }, async () => {
        const relative: any = new (mod.ResourceService as any)(
          "ResourceCwd",
          new ResourceServiceParameters().load({ url: "/ui", folder: "./webui" })
        );
        relative.resolve();
        assert.strictEqual(relative._resolved, nodePath.join(tmpDir, "webui"));
      });
    } finally {
      vi.mocked(process.cwd).mockReturnValue(cwd);
      nodeFs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

export { ResourceUnitTest };

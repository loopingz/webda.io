import { createServer } from "node:net";
import { OutboundError, outboundRequest } from "@webda/utils";
import { describe, it, expect, vi } from "vitest";
import { ClientRegistry, isPrivateAddress, rateLimitKey } from "./clients.js";
import { OAuthServerParameters, WEBDA_CLI_CLIENT } from "./parameters.js";
import { OAuthError } from "./errors.js";
import { useSchemaDefaults } from "@webda/core/lib/test/objects.js";

useSchemaDefaults();

const params = (p: any = {}) => new OAuthServerParameters().load({ loginUrl: "/login", ...p });

describe("ClientRegistry", () => {
  it("has the built-in webda-cli client only when the application lists it", async () => {
    expect(await new ClientRegistry(params()).get("webda-cli")).toBeUndefined();
    expect(await new ClientRegistry(params({ clients: { "webda-cli": null } })).get("webda-cli")).toBeUndefined();
    const c = await new ClientRegistry(params({ clients: { "webda-cli": {} } })).get("webda-cli");
    expect(c).toMatchObject({ id: "webda-cli", name: "Webda CLI", deviceFlow: true, maxSessionAge: 2592000 });
    // It asks for nothing by itself
    expect(c!.defaultScope).toBeUndefined();
    // The listed definition completes the built-in one
    const narrowed = params({ clients: { "webda-cli": { allowedScopes: "Task.*", maxSessionAge: 3600 } } });
    expect(await new ClientRegistry(narrowed).get("webda-cli")).toMatchObject({
      name: "Webda CLI",
      deviceFlow: true,
      allowedScopes: "Task.*",
      maxSessionAge: 3600
    });
    expect(() => params({ clients: { "webda-cli": [] } })).toThrow(/object/);
    for (const maxSessionAge of [0, -1, "1d"]) {
      expect(() => params({ clients: { "webda-cli": { maxSessionAge } } })).toThrow(/maxSessionAge/);
    }
  });

  it("copies configured clients that are Proxies (config loaded from webda.config.json)", async () => {
    const def = { name: "App", redirect_uris: ["http://127.0.0.1/callback"] };
    const proxied = new Proxy(def, {});
    for (const clients of [{ app: proxied }, new Proxy({ app: proxied }, {})]) {
      const reg = new ClientRegistry(params({ clients }));
      const c = (await reg.get("app"))!;
      expect(c).toMatchObject({ id: "app", name: "App", redirect_uris: ["http://127.0.0.1/callback"] });
      c.redirect_uris!.push("http://evil.com/");
      c.name = "Hacked";
      expect(def).toEqual({ name: "App", redirect_uris: ["http://127.0.0.1/callback"] });
      expect((await reg.get("app"))!.name).toBe("App");
    }
  });

  it("does not resolve inherited object properties as clients", async () => {
    const reg = new ClientRegistry(params());
    expect(await reg.get("__proto__")).toBeUndefined();
    expect(await reg.get("constructor")).toBeUndefined();
    expect(await reg.get("toString")).toBeUndefined();
  });

  it("matches loopback on any port and custom schemes exactly", async () => {
    const reg = new ClientRegistry(
      params({
        clients: { app: { name: "App", redirect_uris: ["http://127.0.0.1/callback", "loopcenter://auth/callback"] } }
      })
    );
    const app = (await reg.get("app"))!;
    expect(reg.matchRedirect(app, "http://127.0.0.1:53121/callback")).toBe(true);
    expect(reg.matchRedirect(app, "http://127.0.0.1/callback")).toBe(true);
    expect(reg.matchRedirect(app, "loopcenter://auth/callback")).toBe(true);
    for (const bad of [
      "http://127.0.0.1.evil.com/callback",
      "http://127.0.0.1:8080/callback/../x",
      "http://127.0.0.1:8080/callback/../callback",
      "http://127.0.0.1:8080/callbackx",
      "http://127.0.0.1:8080/Callback",
      "http://127.0.0.1:8080/callback?x=1",
      "http://127.0.0.1:8080/callback#x",
      "http://127.0.0.1:8080/%63allback",
      "http://localhost@evil.com/callback",
      "http://127.0.0.1@evil.com/callback",
      "http://user@127.0.0.1:8080/callback",
      "http://evil.com/callback",
      "https://127.0.0.1/callback",
      "http://localhost:8080/callback",
      "http://2130706433:8080/callback",
      "http://127.1:8080/callback",
      "HTTP://127.0.0.1:8080/callback",
      "http://127.0.0.1:/callback",
      "http://127.0.0.1:08080/callback",
      "http://127.0.0.1:8080\\callback",
      " http://127.0.0.1:8080/callback",
      "http://127.0.0.1:8080/callback ",
      "loopcenter://auth/callback?x",
      "loopcenter://auth/callback?x=1",
      "loopcenter://auth/callback#x",
      "loopcenter://auth/other",
      "loopcenter://auth/callback/../callback",
      "",
      "not a url"
    ]) {
      expect(reg.matchRedirect(app, bad), bad).toBe(false);
    }
    expect(reg.matchRedirect(app, undefined as any)).toBe(false);
    expect(reg.matchRedirect(app, "http://127.0.0.1:8080/" + "a".repeat(3000))).toBe(false);
  });

  it("matches https redirect URIs exactly and handles localhost and IPv6 loopback", async () => {
    const reg = new ClientRegistry(
      params({
        clients: {
          web: { name: "Web", redirect_uris: ["https://app.example.com/cb"] },
          local: { name: "Local", redirect_uris: ["http://localhost/cb", "http://[::1]/cb"] },
          broken: { name: "Broken", redirect_uris: ["not a url"] }
        }
      })
    );
    const web = (await reg.get("web"))!;
    expect(reg.matchRedirect(web, "https://app.example.com/cb")).toBe(true);
    expect(reg.matchRedirect(web, "https://app.example.com:8443/cb")).toBe(false);
    expect(reg.matchRedirect(web, "https://app.example.com/cb?x=1")).toBe(false);
    const local = (await reg.get("local"))!;
    expect(reg.matchRedirect(local, "http://localhost:1234/cb")).toBe(true);
    expect(reg.matchRedirect(local, "http://[::1]:1234/cb")).toBe(true);
    expect(reg.matchRedirect(local, "http://127.0.0.1:1234/cb")).toBe(false);
    expect(reg.matchRedirect(local, "http://localhost.evil.com:1234/cb")).toBe(false);
    const broken = (await reg.get("broken"))!;
    expect(reg.matchRedirect(broken, "http://127.0.0.1/cb")).toBe(false);
  });

  it("loads client metadata documents", async () => {
    const doc = {
      client_id: "https://mcp.example.com/client.json",
      client_name: "MCP",
      redirect_uris: ["http://127.0.0.1/cb"]
    };
    const fetcher = vi.fn(
      async () => new Response(JSON.stringify(doc), { headers: { "content-type": "application/json" } })
    );
    const reg = new ClientRegistry(params(), fetcher as any, async () => ["93.184.216.34"]);
    const c = await reg.get("https://mcp.example.com/client.json");
    expect(c).toMatchObject({ name: "MCP", metadataDocument: true, deviceFlow: false });
    await reg.get("https://mcp.example.com/client.json");
    expect(fetcher).toHaveBeenCalledTimes(1); // cached
    // Redirects must not be followed
    expect((fetcher.mock.calls[0] as any[])[1]).toMatchObject({ redirect: "manual" });
  });

  it("fetches a metadata document with a request that connects to the checked address", async () => {
    const url = "https://mcp.example.com/client.json";
    const doc = { client_id: url, redirect_uris: ["http://127.0.0.1/cb"] };
    const publicAddress = async () => ["93.184.216.34"];
    const guarded = vi.fn(async () => ({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(doc)) }));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const slowName = async () => {
        vi.setSystemTime(Date.now() + 1000);
        return publicAddress();
      };
      const reg = new ClientRegistry(params(), undefined, slowName, guarded as any);
      expect(await reg.get(url)).toMatchObject({ id: url, metadataDocument: true });
      // What the name took is no longer available to the request
      expect((guarded.mock.calls[0] as any[])[2]).toEqual({ timeout: 4000, maxResponseSize: 65536 });
    } finally {
      vi.useRealTimers();
    }
    // A redirection is an answer, not a document
    const redirected = new ClientRegistry(params(), undefined, publicAddress, (async () => ({
      status: 302,
      headers: { location: "https://elsewhere.example.com/" },
      body: Buffer.alloc(0)
    })) as any);
    expect(await redirected.get(url)).toBeUndefined();
    // A name that answers a private address when the request connects reaches nothing
    let connections = 0;
    const server = createServer(socket => {
      connections++;
      socket.destroy();
    });
    await new Promise<void>(ok => server.listen(22022, "127.0.0.1", ok));
    try {
      const rebinding = new ClientRegistry(
        params({ clientMetadataPorts: [22022] }),
        undefined,
        publicAddress,
        (target, init, policy) =>
          outboundRequest(target, init, policy, ((_host: string, _options: any, callback: any) =>
            callback(null, [{ address: "127.0.0.1", family: 4 }])) as any)
      );
      expect(await rebinding.get("https://rebind.example.com:22022/client.json")).toBeUndefined();
      expect(connections).toBe(0);
    } finally {
      await new Promise(ok => server.close(ok));
    }
    // A host listed by the configuration is fetched as it is
    const listed = vi.fn(
      async () => new Response(JSON.stringify({ ...doc, client_id: "https://internal.example.com/c" }))
    );
    vi.stubGlobal("fetch", listed);
    try {
      const trusted = new ClientRegistry(params({ clientMetadataHosts: ["internal.example.com"] }));
      expect(await trusted.get("https://internal.example.com/c")).toMatchObject({
        id: "https://internal.example.com/c"
      });
      expect(listed).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not let a metadata document claim device flow or scopes", async () => {
    const url = "https://mcp.example.com/client.json";
    const doc = {
      client_id: url,
      redirect_uris: ["http://127.0.0.1/cb"],
      deviceFlow: true,
      allowedScopes: "*",
      defaultScope: "* offline_access"
    };
    const reg = new ClientRegistry(params(), (async () => new Response(JSON.stringify(doc))) as any, async () => [
      "93.184.216.34"
    ]);
    const c = (await reg.get(url))!;
    expect(c.deviceFlow).toBe(false);
    expect(c.allowedScopes).toBeUndefined();
    expect(c.defaultScope).toBeUndefined();
    expect(c.name).toBe("mcp.example.com");
  });

  it("rejects bad metadata documents", async () => {
    const mk = (doc: any, ip = "93.184.216.34") =>
      new ClientRegistry(params(), (async () => new Response(JSON.stringify(doc))) as any, async () => [ip]);
    const url = "https://mcp.example.com/client.json";
    expect(await mk({ client_id: "https://other/x", redirect_uris: [] }).get(url)).toBeUndefined();
    expect(await mk({ client_id: url, redirect_uris: ["http://127.0.0.1/cb"] }, "10.0.0.1").get(url)).toBeUndefined();
    expect(await mk({ client_id: url, redirect_uris: ["x".repeat(70000)] }).get(url)).toBeUndefined();
    expect(await new ClientRegistry(params()).get("http://insecure.example.com/c.json")).toBeUndefined();
    expect(await new ClientRegistry(params({ clientMetadataDocuments: false })).get(url)).toBeUndefined();
    expect(await mk({ client_id: url, redirect_uris: "http://127.0.0.1/cb" }).get(url)).toBeUndefined();
    expect(await mk({ client_id: url, redirect_uris: [1] }).get(url)).toBeUndefined();
    expect(await mk({ client_id: url, redirect_uris: [] }).get(url)).toBeUndefined();
    expect(await mk({ client_id: url, redirect_uris: ["not a url"] }).get(url)).toBeUndefined();
    expect(await mk({ client_id: url, redirect_uris: ["javascript:alert(1)"] }).get(url)).toBeUndefined();
    expect(await mk(null).get(url)).toBeUndefined();
    expect(await mk({ client_id: url, redirect_uris: ["http://evil.example.com/cb"] }).get(url)).toBeUndefined();
    expect(await mk({ client_id: url, redirect_uris: ["https://a.example.com/cb#x"] }).get(url)).toBeUndefined();
    expect(
      await mk({ client_id: url, redirect_uris: Array(21).fill("https://a.example.com/cb") }).get(url)
    ).toBeUndefined();
    const ok = (await mk({
      client_id: url,
      redirect_uris: ["https://a.example.com/cb", "com.example.app:/callback", "http://[::1]/cb"],
      logo_uri: "javascript:alert(1)",
      client_uri: "javascript:alert(1)"
    }).get(url))!;
    expect(ok).toMatchObject({ id: url });
    expect(ok.logo).toBeUndefined();
    expect(ok.client_uri).toBeUndefined();
    // https urls are kept
    const branded = (await mk({
      client_id: url,
      redirect_uris: ["https://a.example.com/cb"],
      logo_uri: "https://a.example.com/logo.png",
      client_uri: "https://a.example.com/"
    }).get(url))!;
    expect(branded.logo).toBe("https://a.example.com/logo.png");
    expect(branded.client_uri).toBe("https://a.example.com/");
    // A response without any body is not a document
    const empty = new ClientRegistry(params(), (async () => new Response(null)) as any, async () => ["93.184.216.34"]);
    expect(await empty.get(url)).toBeUndefined();
  });

  it("accepts the redirect schemes an application owns, and the listed ones", async () => {
    const url = "https://mcp.example.com/client.json";
    const get = (redirect: string, p: any = {}) =>
      new ClientRegistry(
        params(p),
        (async () => new Response(JSON.stringify({ client_id: url, redirect_uris: [redirect] }))) as any,
        async () => ["93.184.216.34"]
      ).get(url);
    for (const accepted of [
      "com.example.app:/cb",
      "cursor://anysphere.cursor-mcp/oauth/callback",
      "vscode://x/y",
      "vscode-insiders://x/y"
    ]) {
      expect(await get(accepted), accepted).toBeDefined();
    }
    const refused = ["view-source:https://a/", "filesystem:https://a/", "intent:x", "ms-settings:privacy"];
    for (const uri of [
      ...refused,
      "mailto:a@b.c",
      "windsurf://x",
      "tel:1",
      "chrome://settings/",
      "x:y",
      "myapp://cb",
      "ftp://a/b"
    ]) {
      expect(await get(uri), uri).toBeUndefined();
    }
    // The configured list replaces the default one
    expect(await get("myapp://cb", { clientRedirectSchemes: ["myapp"] })).toBeDefined();
    expect(await get("cursor://cb", { clientRedirectSchemes: ["myapp"] })).toBeUndefined();
    for (const clientRedirectSchemes of ["myapp", [1], ["my app"], ["myapp:"], ["javascript"], ["http"], ["https"]]) {
      expect(() => params({ clientRedirectSchemes }), `${clientRedirectSchemes}`).toThrow(/clientRedirectSchemes/);
    }
  });

  it("cleans the name of a metadata document client", async () => {
    const url = "https://mcp.example.com/client.json";
    const name = async (client_name: string) =>
      (await new ClientRegistry(
        params(),
        (async () =>
          new Response(JSON.stringify({ client_id: url, client_name, redirect_uris: ["https://a/b"] }))) as any,
        async () => ["93.184.216.34"]
      ).get(url))!.name;
    expect(await name("App\u202Eevil\u200b\n")).toBe("Appevil");
    expect(await name("x".repeat(200))).toBe("x".repeat(100));
    // Nothing left, or nothing to read: the host
    for (const empty of ["\u200b\u2028 ", "\u3164\u2800", "\u115f\u{e0100}", "--", "\u0301"]) {
      expect(await name(empty), JSON.stringify(empty)).toBe("mcp.example.com");
    }
    expect(await name("\u3164\u7ffb\u8b6f 2")).toBe("\u7ffb\u8b6f 2");
  });

  it("removes the redirect URIs that are not accepted, not the client", async () => {
    const url = "https://mcp.example.com/client.json";
    const get = async (redirect_uris: any[]) => {
      const reg = new ClientRegistry(
        params(),
        (async () => new Response(JSON.stringify({ client_id: url, redirect_uris }))) as any,
        async () => ["93.184.216.34"]
      );
      return { asked: (await reg.get(url))?.redirect_uris, refreshed: await reg.getForRefresh(url), reg };
    };
    const accepted = ["https://a.example.com/cb", "http://127.0.0.1:33418"];
    // The text of these is not where a browser goes
    const other = ["http://localhost\\@evil.example/", "https://a.example.com/x/../cb", "HTTPS://a.example.com/cb"];
    const { asked, reg } = await get([...other, accepted[0], "myapp:/cb", 1, accepted[1]]);
    expect(asked).toEqual(accepted);
    expect(reg.matchRedirect((await reg.get(url))!, other[0])).toBe(false);
    // None is left: no authorization, and the client still exists for the tokens it has
    const none = await get(["myapp:/cb"]);
    expect(none.asked).toBeUndefined();
    expect(none.refreshed).toMatchObject({ id: url, redirect_uris: [] });
    expect((await get([])).refreshed).toBeUndefined();
  });

  it("counts the resolution of the name in the time of a document", async () => {
    const url = "https://mcp.example.com/client.json";
    vi.useFakeTimers();
    try {
      let answer: (ips: string[]) => void = () => {};
      const guarded = vi.fn(async () => {
        const body = JSON.stringify({ client_id: url, redirect_uris: ["https://a.example.com/cb"] });
        return { status: 200, headers: {}, body: Buffer.from(body) };
      });
      const resolver = () => new Promise<string[]>(ok => (answer = ok));
      const reg = new ClientRegistry(params(), undefined, resolver, guarded as any);
      const late = reg.getForRefresh(url);
      const refused = expect(late).rejects.toMatchObject({ error: "temporarily_unavailable" });
      await vi.advanceTimersByTimeAsync(5_000);
      await refused;
      expect(guarded).not.toHaveBeenCalled();
      vi.advanceTimersByTime(61_000);
      const read = reg.get(url);
      await vi.advanceTimersByTimeAsync(4_000);
      answer(["93.184.216.34"]);
      expect(await read).toBeDefined();
      expect((guarded.mock.calls as any)[0][2].timeout).toBe(1_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects metadata URLs with credentials, fragments or private literal addresses without fetching", async () => {
    const fetcher = vi.fn(async () => new Response("{}"));
    const resolver = vi.fn(async () => ["93.184.216.34"]);
    const reg = new ClientRegistry(params(), fetcher as any, resolver);
    for (const id of [
      "https://user:pass@mcp.example.com/client.json",
      "https://mcp.example.com/client.json#frag",
      "https://127.0.0.1/client.json",
      "https://[::1]/client.json",
      "https://[::ffff:127.0.0.1]/client.json",
      "https://[::ffff:a00:1]/client.json",
      "https://169.254.169.254/latest/meta-data",
      "https://2130706433/client.json",
      "https://0x7f.1/client.json",
      "https://localhost/client.json",
      "https://"
    ]) {
      expect(await reg.get(id), id).toBeUndefined();
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects when any resolved address is private, or none resolve", async () => {
    const url = "https://mcp.example.com/client.json";
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ client_id: url, redirect_uris: ["https://a/b"] })));
    for (const ips of [[], ["93.184.216.34", "127.0.0.1"], ["fe80::1"], ["::ffff:10.0.0.1"], ["fd00::1"]]) {
      expect(await new ClientRegistry(params(), fetcher as any, async () => ips).get(url), ips.join()).toBeUndefined();
    }
    expect(
      await new ClientRegistry(params(), fetcher as any, async () => {
        throw new Error("ENOTFOUND");
      }).get(url)
    ).toBeUndefined();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("allows private addresses for hosts listed in clientMetadataHosts", async () => {
    const url = "https://internal.example.com/client.json";
    const reg = new ClientRegistry(
      params({ clientMetadataHosts: ["internal.example.com"] }),
      (async () =>
        new Response(JSON.stringify({ client_id: url, redirect_uris: ["https://a.example.com/cb"] }))) as any,
      async () => ["10.0.0.1"]
    );
    expect(await reg.get(url)).toMatchObject({ id: url, metadataDocument: true });
  });

  it("accepts metadata documents only from clientMetadataHosts when the list is non-empty", async () => {
    const fetcher = vi.fn(
      async (u: string) => new Response(JSON.stringify({ client_id: u, redirect_uris: ["https://a.example.com/cb"] }))
    );
    const resolver = vi.fn(async () => ["93.184.216.34"]);
    const reg = new ClientRegistry(params({ clientMetadataHosts: ["Internal.Example.com"] }), fetcher as any, resolver);
    expect(await reg.get("https://public.example.com/client.json")).toBeUndefined();
    expect(fetcher).not.toHaveBeenCalled();
    expect(resolver).not.toHaveBeenCalled();
    // Listed host is matched case-insensitively and bypasses the address check (no DNS lookup)
    expect(await reg.get("https://internal.example.com/client.json")).toMatchObject({ metadataDocument: true });
    expect(resolver).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("rejects client ids longer than 2048 characters without fetching", async () => {
    const fetcher = vi.fn(async () => new Response("{}"));
    const resolver = vi.fn(async () => ["93.184.216.34"]);
    const reg = new ClientRegistry(params(), fetcher as any, resolver);
    expect(await reg.get("https://mcp.example.com/" + "a".repeat(2048))).toBeUndefined();
    expect(fetcher).not.toHaveBeenCalled();
    expect(resolver).not.toHaveBeenCalled();
  });

  it("shares one in-flight fetch for concurrent identical client ids", async () => {
    const url = "https://mcp.example.com/client.json";
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    const fetcher = vi.fn(async () => {
      await gate;
      return new Response(JSON.stringify({ client_id: url, redirect_uris: ["https://a.example.com/cb"] }));
    });
    const reg = new ClientRegistry(params(), fetcher as any, async () => ["93.184.216.34"]);
    const all = Promise.all([reg.get(url), reg.get(url), reg.get(url)]);
    await new Promise(r => setTimeout(r, 10));
    release();
    const results = await all;
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(results.every(c => c?.id === url)).toBe(true);
    // Each caller gets its own copy
    expect(results[0]).not.toBe(results[1]);
  });

  it("caches failures for 60 seconds and successes for clientMetadataCacheTtl", async () => {
    const good = "https://good.example.com/client.json";
    const bad = "https://bad.example.com/client.json";
    const fetcher = vi.fn(async (u: string) =>
      u === good
        ? new Response(JSON.stringify({ client_id: good, redirect_uris: ["https://a.example.com/cb"] }))
        : new Response("nope", { status: 500 })
    );
    const reg = new ClientRegistry(params(), fetcher as any, async () => ["93.184.216.34"]);
    vi.useFakeTimers();
    try {
      await reg.get(good);
      await reg.get(bad);
      expect(fetcher).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(59_000);
      await reg.get(good);
      await reg.get(bad);
      expect(fetcher).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(2_000);
      await reg.get(good);
      await reg.get(bad);
      expect(fetcher).toHaveBeenCalledTimes(3); // only the failure was refetched
      vi.advanceTimersByTime(3600_000);
      await reg.get(good);
      expect(fetcher).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds the cache size and prunes expired entries", async () => {
    const fetcher = vi.fn(async () => new Response("nope", { status: 500 }));
    const reg = new ClientRegistry(params(), fetcher as any, async () => ["93.184.216.34"]);
    const cache = (reg as any).cache as Map<string, unknown>;
    vi.useFakeTimers();
    try {
      for (let i = 0; i < 1005; i++) await reg.get(`https://c${i}.example.com/client.json`);
      expect(cache.size).toBe(1000);
      // Oldest entries were evicted
      expect(cache.has("https://c0.example.com/client.json")).toBe(false);
      expect(cache.has("https://c1004.example.com/client.json")).toBe(true);
      vi.advanceTimersByTime(61_000);
      await reg.get("https://fresh.example.com/client.json");
      expect(cache.size).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns copies so callers cannot mutate configured clients", async () => {
    const reg = new ClientRegistry(
      params({ clients: { "webda-cli": {}, app: { name: "App", redirect_uris: ["https://a.example.com/cb"] } } })
    );
    const cli = (await reg.get("webda-cli"))!;
    cli.redirect_uris.push("https://evil.example.com/cb");
    const app = (await reg.get("app"))!;
    app.redirect_uris.length = 0;
    expect(WEBDA_CLI_CLIENT.redirect_uris).toEqual(["http://127.0.0.1/callback"]);
    expect((await reg.get("webda-cli"))!.redirect_uris).toEqual(["http://127.0.0.1/callback"]);
    expect((await reg.get("app"))!.redirect_uris).toEqual(["https://a.example.com/cb"]);
  });

  it("validates configured clients", () => {
    expect(() => params({ clients: { app: { name: "App" } } })).toThrow(/Invalid OAuth client "app".*redirect_uris/);
    expect(() => params({ clients: { app: { name: "App", redirect_uris: [1] } } })).toThrow(/redirect_uris/);
    expect(() => params({ clients: { app: { redirect_uris: [] } } })).toThrow(/name/);
    expect(() => params({ clients: { app: "x" } })).toThrow(/object/);
    expect(() => params({ clients: { "": { name: "A", redirect_uris: [] } } })).toThrow(/empty client id/);
    expect(() => params({ clients: { "webda-cli": null } })).not.toThrow();
    // A malformed client object never makes matchRedirect throw
    expect(new ClientRegistry(params()).matchRedirect({ id: "x", name: "x" } as any, "http://127.0.0.1/cb")).toBe(
      false
    );
  });

  it("reads the documents on port 443 only, unless others are listed", async () => {
    const fetcher = vi.fn(async (u: string) => {
      return new Response(JSON.stringify({ client_id: u, redirect_uris: ["https://a.example.com/cb"] }));
    });
    const resolver = vi.fn(async () => ["93.184.216.34"]);
    const get = (id: string, p: any = {}) => new ClientRegistry(params(p), fetcher as any, resolver).get(id);
    expect(await get("https://mcp.example.com:22/c")).toBeUndefined();
    expect(await get("https://mcp.example.com:8443/c", { clientMetadataHosts: ["mcp.example.com"] })).toBeUndefined();
    // Not even a name resolution
    expect(resolver).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
    expect(await get("https://93.184.216.34/c")).toBeDefined();
    expect(await get("https://mcp.example.com:443/c")).toBeDefined();
    expect(await get("https://mcp.example.com:8443/c", { clientMetadataPorts: [443, 8443] })).toBeDefined();
  });

  it("limits the documents one address makes the server read, not the others", async () => {
    const fetcher = vi.fn(async (u: string) => {
      return new Response(JSON.stringify({ client_id: u, redirect_uris: ["https://a.example.com/cb"] }));
    });
    const reg = new ClientRegistry(params(), fetcher as any, async () => ["93.184.216.34"]);
    const id = (n: number | string) => `https://mcp.example.com/${n}`;
    vi.useFakeTimers();
    try {
      for (let i = 0; i < 20; i++) expect(await reg.get(id(i), "ip:192.0.2.1")).toBeDefined();
      await expect(reg.get(id(20), "ip:192.0.2.1")).rejects.toMatchObject({ error: "slow_down", statusCode: 429 });
      expect(fetcher).toHaveBeenCalledTimes(20);
      // The clients already read, and the other addresses, are served
      reg.keep(id(3));
      expect(await reg.get(id(3), "ip:192.0.2.1")).toBeDefined();
      expect(await reg.get(id(20), "ip:192.0.2.2")).toBeDefined();
      expect(await reg.get(id(20), "ip:192.0.2.1")).toBeDefined();
      // A client that has tokens is read again whatever the limit, not one that nobody accepted
      vi.advanceTimersByTime(3_601_000);
      for (let i = 100; i < 120; i++) await reg.get(id(i), "ip:192.0.2.1");
      expect(await reg.get(id(3), "ip:192.0.2.1")).toBeDefined();
      await expect(reg.get(id(4), "ip:192.0.2.1")).rejects.toMatchObject({ error: "slow_down" });
      // The window passes
      vi.advanceTimersByTime(601_000);
      reg.prune(Date.now());
      expect((reg as any).requests.size).toBe(0);
      expect(await reg.get(id("new"), "ip:192.0.2.1")).toBeDefined();
      // The last known documents are forgotten after their time
      vi.advanceTimersByTime(86_401_000);
      reg.prune(Date.now());
      expect((reg as any).lastKnown.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  /**
   * Registry whose documents are read when the spec says so
   * @param p - parameters
   * @returns the registry, the documents being read, and how to answer them
   */
  const held = (p: any = {}) => {
    const reading: { url: string; answer: () => void }[] = [];
    const reg = new ClientRegistry(
      params(p),
      ((url: string) =>
        new Promise<Response>(ok => {
          const body = JSON.stringify({ client_id: url, redirect_uris: ["https://a.example.com/cb"] });
          reading.push({ url, answer: () => ok(new Response(body)) });
        })) as any,
      async () => ["93.184.216.34"]
    );
    const started = (n: number) => vi.waitFor(() => expect(reading.length).toBe(n), 10_000);
    return { reg, reading, started };
  };

  it("limits the documents read at the same time, and makes the next ones wait", async () => {
    const { reg, reading, started } = held({ clientMetadataMaxRequests: 8, clientMetadataTimeout: 600 });
    const id = (n: number | string) => `https://mcp.example.com/${n}`;
    const first = [reg.get(id("a1"), "ip:a"), reg.get(id("a2"), "ip:a")];
    // An address has a quarter of them: the others are served
    await expect(reg.get(id("a3"), "ip:a")).rejects.toMatchObject({ error: "slow_down" });
    for (const from of ["b", "c", "d"]) first.push(reg.get(id(`${from}1`), `ip:${from}`), reg.get(id(`${from}2`)));
    // One already running is joined
    first.push(reg.get(id("a1"), "ip:e"));
    await started(8);
    // No place: they wait, a request that waits counts for its address, and as many wait as there are places
    const next = [reg.get(id("e1"), "ip:e"), reg.get(id("e2"), "ip:e")];
    await expect(reg.get(id("e3"), "ip:e")).rejects.toMatchObject({ error: "slow_down" });
    for (const from of ["f", "g", "h"]) next.push(reg.get(id(`${from}1`), `ip:${from}`), reg.get(id(`${from}2`)));
    await expect(reg.get(id("i1"), "ip:i")).rejects.toMatchObject({
      error: "temporarily_unavailable",
      statusCode: 503
    });
    // A request that is refused is not counted
    expect((reg as any).requests.get("ip:i")).toBeUndefined();
    expect(reading.length).toBe(8);
    reading[3].answer();
    await started(9);
    expect(reading[8].url).toBe(id("e1"));
    reading.forEach(({ answer }) => answer());
    expect((await Promise.all(first)).every(Boolean)).toBe(true);
    await started(16);
    reading.forEach(({ answer }) => answer());
    expect((await Promise.all(next)).every(Boolean)).toBe(true);
    expect((reg as any).unknownPlaces.running.size).toBe(0);
  });

  it("never gives every place of the known clients to one address", async () => {
    const { reg, reading, started } = held({ clientMetadataTimeout: 600 });
    const id = (i: number) => `https://c${i}.example.com/c`;
    for (let i = 0; i < 7; i++) {
      const read = reg.get(id(i));
      await started(i + 1);
      reading[i].answer();
      await read;
      reg.keep(id(i));
    }
    (reg as any).cache.clear();
    for (let i = 0; i < 5; i++) void reg.get(id(i), "ip:a");
    await expect(reg.get(id(5), "ip:a")).rejects.toMatchObject({ error: "slow_down" });
    // Its refreshes, and the other addresses, are served; nothing counts in the window
    expect(await reg.getForRefresh(id(5), "ip:a")).toMatchObject({ id: id(5) });
    const other = reg.get(id(6), "ip:b");
    await started(13);
    reading[12].answer();
    expect(await other).toBeDefined();
    expect((reg as any).requests.size).toBe(0);
  });

  it("does not wait for a place longer than a document may take", async () => {
    vi.useFakeTimers();
    try {
      const { reg, reading } = held({ clientMetadataMaxRequests: 1 });
      const running = reg.get("https://a.example.com/c", "ip:a");
      const waiting = reg.get("https://b.example.com/c", "ip:b");
      const refused = expect(waiting).rejects.toMatchObject({ error: "temporarily_unavailable", statusCode: 503 });
      await vi.advanceTimersByTimeAsync(5_000);
      await refused;
      reading[0].answer();
      expect(await running).toBeDefined();
      // The one that left is not started
      expect(reading.length).toBe(1);
      const again = reg.get("https://b.example.com/c", "ip:b");
      await vi.advanceTimersByTimeAsync(0);
      reading[1].answer();
      expect(await again).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("never gives every place to one IPv6 network", async () => {
    const { reg } = held();
    let n = 0;
    const accepted = async (network: (i: number) => string) => {
      let count = 0;
      for (let i = 0; i < 64; i++) {
        const asked = reg.get(`https://c${n++}.example.com/c`, rateLimitKey(network(i)));
        const refused = await Promise.race([asked.catch(err => err), new Promise(ok => setImmediate(ok))]);
        if (!refused) count++;
        else expect(refused).toMatchObject({ error: "slow_down" });
      }
      return count;
    };
    expect(await accepted(() => "2001:db8:1:2::1")).toBe(5);
    expect(await accepted(i => `2001:db8:1:${i.toString(16)}::1`)).toBe(3);
    expect(await accepted(i => `2001:db8:1:${i.toString(16)}00::1`)).toBe(2);
    // Another one has its share
    expect(await accepted(() => "2001:db8:2:2::1")).toBe(5);
  });

  it("limits the documents an IPv6 network makes the server read in the window", async () => {
    const reg = new ClientRegistry(
      params({ clientMetadataRateLimit: 2 }),
      (async () => new Response("", { status: 404 })) as any,
      async () => ["93.184.216.34"]
    );
    let n = 0;
    const read = async (network: (i: number) => string) => {
      for (let i = 0; ; i++) {
        try {
          await reg.get(`https://c${n++}.example.com/c`, rateLimitKey(network(i)));
        } catch (err) {
          expect(err).toMatchObject({ error: "slow_down" });
          return i;
        }
      }
    };
    expect(await read(() => "2001:db8:1:2::1")).toBe(2);
    expect(await read(i => `2001:db8:1:1${i}::1`)).toBe(2);
    expect(await read(i => `2001:db8:1:${i + 1}00::1`)).toBe(4);
    expect(await read(() => "2001:db8:2:2::1")).toBe(2);
  });

  it("reads the documents of the known clients one at a time for each host", async () => {
    const { reg, reading, started } = held({ clientMetadataTimeout: 600 });
    const ids = ["https://a.example.com/1", "https://a.example.com/2", "https://b.example.com/1"];
    const read = ids.map(id => reg.get(id));
    await started(3);
    reading.forEach(({ answer }) => answer());
    await Promise.all(read);
    ids.forEach(id => reg.keep(id));
    (reg as any).cache.clear();
    reading.length = 0;
    // The places of the unknown clients are taken
    for (let i = 0; i < 20; i++) void reg.get(`https://c${i}.example.com/c`);
    await started(20);
    const both = [reg.get(ids[0]), reg.get(ids[0]), reg.get(ids[1]), reg.get(ids[2])];
    await started(22);
    expect(reading.slice(20).map(({ url }) => url)).toEqual([ids[0], ids[2]]);
    // A refresh does not wait for the host: the last document answers
    (reg as any).inflight.delete(ids[1]);
    expect(await reg.getForRefresh(ids[1])).toMatchObject({ id: ids[1] });
    expect(reading.length).toBe(22);
    reading[20].answer();
    await started(23);
    expect(reading[22].url).toBe(ids[1]);
    reading.forEach(({ answer }) => answer());
    expect((await Promise.all(both)).map(client => client!.id)).toEqual([ids[0], ids[0], ids[1], ids[2]]);
  });

  it("answers a refresh with the last document while its host does not answer, for a limited time", async () => {
    const url = "https://mcp.example.com/client.json";
    const document = () =>
      new Response(JSON.stringify({ client_id: url, redirect_uris: ["https://a.example.com/cb"] }));
    let answer: () => Response = document;
    const reg = new ClientRegistry(params(), (async () => answer()) as any, async () => ["93.184.216.34"]);
    const unavailable = { error: "temporarily_unavailable", statusCode: 503 };
    vi.useFakeTimers();
    try {
      expect(await reg.getForRefresh(url)).toBeDefined();
      const outages: (() => Response)[] = [
        () => new Response("", { status: 503 }),
        () => new Response("", { status: 429 }),
        () => new Response("", { status: 403 }),
        () => new Response("", { status: 408 }),
        () => {
          throw new TypeError("fetch failed");
        },
        () => {
          throw new OutboundError("TIMEOUT", "No complete response");
        }
      ];
      for (answer of outages) {
        vi.advanceTimersByTime(3_601_000);
        // A new authorization needs the document: its redirect URIs may have changed
        expect(await reg.get(url)).toBeUndefined();
        expect(await reg.getForRefresh(url)).toMatchObject({ id: url });
      }
      vi.advanceTimersByTime(86_400_000);
      await expect(reg.getForRefresh(url)).rejects.toMatchObject(unavailable);
      // Back, then withdrawn: over at once
      const withdrawals: (() => Response)[] = [
        () => new Response("", { status: 404 }),
        () => new Response("", { status: 410 }),
        () => new Response("<html>"),
        () => new Response("", { status: 302, headers: { location: "https://elsewhere.example.com/" } }),
        () => {
          throw new OutboundError("ADDRESS_REFUSED", "Not public");
        }
      ];
      for (const withdrawn of withdrawals) {
        answer = document;
        vi.advanceTimersByTime(61_000);
        expect(await reg.getForRefresh(url)).toBeDefined();
        answer = withdrawn;
        vi.advanceTimersByTime(3_601_000);
        expect(await reg.getForRefresh(url)).toBeUndefined();
        answer = outages[0];
        vi.advanceTimersByTime(61_000);
        await expect(reg.getForRefresh(url)).rejects.toMatchObject(unavailable);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds the last documents kept", async () => {
    const reg = new ClientRegistry(
      params(),
      (async (u: string) =>
        new Response(JSON.stringify({ client_id: u, redirect_uris: ["https://a.example.com/cb"] }))) as any,
      async () => ["93.184.216.34"]
    );
    const id = (i: number) => `https://c${i}.example.com/c`;
    for (let i = 0; i < 1002; i++) {
      await reg.get(id(i));
      reg.keep(id(i));
    }
    expect((reg as any).lastKnown.size).toBe(1000);
    expect((reg as any).lastKnown.has(id(1))).toBe(false);
    // Only the clients that have tokens are kept: the others take the place of none
    for (let i = 2000; i < 3002; i++) await reg.get(id(i));
    expect((reg as any).cache.has(id(2))).toBe(false);
    expect((reg as any).lastKnown.has(id(2))).toBe(true);
    reg.keep("https://never.example.com/read");
    expect((reg as any).lastKnown.size).toBe(1000);
  });

  it("rejects non-2xx answers, invalid JSON and fetch errors", async () => {
    const url = "https://mcp.example.com/client.json";
    const resolver = async () => ["93.184.216.34"];
    const ok = JSON.stringify({ client_id: url, redirect_uris: ["https://a.example.com/cb"] });
    expect(
      await new ClientRegistry(params(), (async () => new Response(ok, { status: 404 })) as any, resolver).get(url)
    ).toBeUndefined();
    expect(
      await new ClientRegistry(params(), (async () => new Response(ok, { status: 302 })) as any, resolver).get(url)
    ).toBeUndefined();
    expect(
      await new ClientRegistry(params(), (async () => new Response("{not json")) as any, resolver).get(url)
    ).toBeUndefined();
    expect(
      await new ClientRegistry(
        params(),
        (async () => {
          throw new TypeError("fetch failed");
        }) as any,
        resolver
      ).get(url)
    ).toBeUndefined();
  });

  it("enforces the size limit while streaming", async () => {
    const url = "https://mcp.example.com/client.json";
    let pulled = 0;
    const chunk = new Uint8Array(16 * 1024).fill(32);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        if (pulled > 1000) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
      }
    });
    const reg = new ClientRegistry(params(), (async () => new Response(body)) as any, async () => ["93.184.216.34"]);
    expect(await reg.get(url)).toBeUndefined();
    // Stops reading shortly after the 64 KB limit instead of consuming the whole body
    expect(pulled).toBeLessThan(10);
  });

  it("rejects documents announcing a too large Content-Length", async () => {
    const url = "https://mcp.example.com/client.json";
    const fetcher = async () =>
      new Response(JSON.stringify({ client_id: url, redirect_uris: ["https://a.example.com/cb"] }), {
        headers: { "content-length": "999999" }
      });
    expect(await new ClientRegistry(params(), fetcher as any, async () => ["93.184.216.34"]).get(url)).toBeUndefined();
  });

  it("caches failures and expires the cache", async () => {
    const url = "https://mcp.example.com/client.json";
    const fetcher = vi.fn(async () => new Response("nope", { status: 500 }));
    const reg = new ClientRegistry(params({ clientMetadataCacheTtl: 1 }), fetcher as any, async () => [
      "93.184.216.34"
    ]);
    vi.useFakeTimers();
    try {
      expect(await reg.get(url)).toBeUndefined();
      expect(await reg.get(url)).toBeUndefined();
      expect(fetcher).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1500);
      expect(await reg.get(url)).toBeUndefined();
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns undefined for empty or non-string ids", async () => {
    const reg = new ClientRegistry(params());
    expect(await reg.get("")).toBeUndefined();
    expect(await reg.get(undefined as any)).toBeUndefined();
    expect(await reg.get(12 as any)).toBeUndefined();
    const resolved = await (reg as any).resolver("127.0.0.1");
    expect(resolved).toContain("127.0.0.1");
    const invalidUrlDoc = "https://mcp.example.com/client-bad-logo.json";
    const regBadLogo = new ClientRegistry(
      params(),
      (async () =>
        new Response(
          JSON.stringify({
            client_id: invalidUrlDoc,
            redirect_uris: ["https://a.example.com/cb"],
            logo_uri: "not a url"
          })
        )) as any,
      async () => ["93.184.216.34"]
    );
    const client = await regBadLogo.get(invalidUrlDoc);
    expect(client?.logo).toBeUndefined();
  });
});

describe("isPrivateAddress", () => {
  it("classifies addresses", () => {
    for (const ip of [
      "10.1.2.3",
      "127.0.0.1",
      "0.0.0.0",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.1",
      "100.64.0.1",
      "224.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "fc00::1",
      "fd12::1",
      "fe80::1",
      "FE80::1",
      "fec0::1",
      "fe80::1%en0",
      "2002:7f00:1::1",
      "2001:0:4136:e378::1",
      "64:ff9b:1::1",
      "1:2:3",
      "febf::1",
      "ff02::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:8.8.8.8",
      "::127.0.0.1",
      "64:ff9b::a00:1",
      "192.0.0.1",
      "192.0.2.1",
      "198.18.0.1",
      "198.19.255.255",
      "198.51.100.7",
      "203.0.113.7",
      "100::1",
      "2001:db8::1",
      "not an ip",
      undefined as any
    ]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of [
      "8.8.8.8",
      "93.184.216.34",
      "172.32.0.1",
      "100.128.0.1",
      "100.63.0.1",
      "169.253.0.1",
      "172.15.0.1",
      "192.0.1.1",
      "192.1.0.1",
      "198.17.0.1",
      "198.20.0.1",
      "198.51.99.1",
      "198.52.100.1",
      "203.0.112.1",
      "203.1.113.1",
      "100:1::1",
      "100:0:1::1",
      "100:0:0:1::1",
      "2606:4700::1111",
      "2001:4860::8888",
      "64:ff9b::808:808"
    ]) {
      expect(isPrivateAddress(ip), ip).toBe(false);
    }
  });
});

describe("OAuthServerParameters", () => {
  it("applies defaults", () => {
    const p = params();
    expect(p).toMatchObject({
      url: "/oauth",
      loginUrl: "/login",
      clientMetadataDocuments: true,
      clientMetadataHosts: [],
      clientMetadataTimeout: 5,
      clientMetadataCacheTtl: 3600,
      codeTtl: 60,
      deviceCodeTtl: 600,
      devicePollInterval: 5,
      rememberConsent: true,
      rememberConsentTtl: 7776000
    });
    expect(p.clients).toEqual({});
    const custom = params({ url: "/auth2", clients: { x: { name: "X", redirect_uris: [] } } });
    expect(custom.url).toBe("/auth2");
    expect(Object.keys(custom.clients)).toEqual(["x"]);
  });

  it("refuses the parameters of the documents that would be ignored or fail each request", () => {
    const refused = {
      clientMetadataPorts: [443, ["8443"], [0], [70000], [1.5]],
      clientMetadataHosts: ["docs.example.com", [1]],
      clientMetadataTimeout: [0, -1, "5", NaN],
      clientMetadataRateWindow: [0, Infinity],
      clientMetadataRateLimit: [0, 1.5, "20"],
      clientMetadataMaxRequests: [0, -1, "20"],
      clientMetadataCacheTtl: [-1, "3600"],
      clientMetadataStaleTtl: [-1, "1d"]
    };
    for (const [name, values] of Object.entries(refused)) {
      for (const value of values) {
        expect(() => params({ [name]: value }), `${name} ${value}`).toThrow(new RegExp(`Invalid OAuth ${name} `));
      }
    }
    const accepted = { clientMetadataPorts: [443, 8443], clientMetadataStaleTtl: 0, clientMetadataCacheTtl: 0 };
    expect(params({ ...accepted, clientMetadataTimeout: 0.5 })).toMatchObject(accepted);
  });
});

describe("OAuthError", () => {
  it("serializes as RFC 6749 error", () => {
    const err = new OAuthError("invalid_request", "missing client_id");
    expect(err.getResponseCode()).toBe(400);
    expect(err.toJSON()).toEqual({ error: "invalid_request", error_description: "missing client_id" });
    expect(JSON.parse(JSON.stringify(err))).toEqual({
      error: "invalid_request",
      error_description: "missing client_id"
    });
    expect(new OAuthError("invalid_client", "unknown", 401).getResponseCode()).toBe(401);
  });
});

describe("rateLimitKey", () => {
  it("keys IPv4 per address, IPv6 per /64, unknown otherwise", () => {
    expect(rateLimitKey("192.0.2.1")).toBe("ip:192.0.2.1");
    expect(rateLimitKey("2001:db8:1:2::1")).toBe("ip:2001:db8:1:2::/64");
    expect(rateLimitKey("2001:0db8:0001:0002:ffff::1%eth0")).toBe("ip:2001:db8:1:2::/64");
    expect(rateLimitKey("::ffff:192.0.2.1")).toBe("ip:192.0.2.1");
    expect(rateLimitKey(undefined)).toBe("ip:unknown");
    expect(rateLimitKey("not an ip")).toBe("ip:unknown");
  });
});

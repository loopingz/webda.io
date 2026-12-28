import { suite, test } from "@webda/test";
import * as assert from "assert";
import { X509Certificate } from "node:crypto";
import { afterAll } from "vitest";
import {
  getCertificateIssuers,
  parseClientCertificateHeader,
  parseClientCertificateIssuers,
  parseDistinguishedName,
  parsePemCertificates,
  parseSubjectAltName,
  toClientCertificate
} from "./clientcertificate.js";
import { HttpContext } from "./httpcontext.js";
import { createCertificate, createTestCertificates } from "../test/certificates.js";

const certs = createTestCertificates();
afterAll(() => certs.cleanup());

/**
 * @param pem - PEM certificate
 * @returns the base64 DER without armour nor new lines, as Traefik sends it
 */
function stripArmour(pem: string): string {
  return pem.replace(/-----(BEGIN|END) CERTIFICATE-----/g, "").replace(/\s/g, "");
}

@suite
class ClientCertificateTest {
  @test
  distinguishedName() {
    const { attributes, dn } = parseDistinguishedName("O=Webda\nOU=dev\nOU=ops\nCN=alice");
    assert.deepStrictEqual(attributes, { O: "Webda", OU: ["dev", "ops"], CN: "alice" });
    assert.strictEqual(dn, "O=Webda, OU=dev, OU=ops, CN=alice");
    assert.deepStrictEqual(parseDistinguishedName(undefined as any), { attributes: {}, dn: "" });
    // More than two values of the same attribute
    assert.deepStrictEqual(parseDistinguishedName("OU=dev\nOU=ops\nOU=qa\nCN=alice").attributes, {
      OU: ["dev", "ops", "qa"],
      CN: "alice"
    });
    // Node.js quotes values with special characters
    assert.deepStrictEqual(parseDistinguishedName('CN="a, b"').attributes, { CN: "a, b" });
    // Invalid JSON escape inside quotes falls back to stripping quotes
    assert.deepStrictEqual(parseDistinguishedName('CN="bad\\xescape"').attributes, { CN: "bad\\xescape" });
  }

  @test
  subjectAltName() {
    assert.strictEqual(parseSubjectAltName(undefined), undefined);
    assert.deepStrictEqual(
      parseSubjectAltName('DNS:a.example.com, email:a@example.com, URI:"spiffe://x/a,b", URI:"spiffe://x/a\\"b"'),
      ["DNS:a.example.com", "email:a@example.com", "URI:spiffe://x/a,b", 'URI:spiffe://x/a"b']
    );
    // A name without type is kept as is
    assert.deepStrictEqual(parseSubjectAltName("DNS:a.example.com, othername"), ["DNS:a.example.com", "othername"]);
  }

  @test
  fromX509() {
    const cert = toClientCertificate(new X509Certificate(certs.client.pem), true, "tls");
    assert.deepStrictEqual(cert.subject, { O: "Webda", OU: ["dev", "ops"], CN: "alice" });
    assert.strictEqual(cert.subjectDN, "O=Webda, OU=dev, OU=ops, CN=alice");
    assert.strictEqual(cert.issuer.CN, "Webda Test CA");
    assert.strictEqual(cert.issuerDN, "O=Webda, CN=Webda Test CA");
    assert.deepStrictEqual(cert.san, ["email:alice@example.com", "URI:spiffe://example.com/alice"]);
    assert.match(cert.fingerprint256, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    assert.ok(cert.validFrom.getTime() <= Date.now() && cert.validTo.getTime() > Date.now());
    assert.strictEqual(cert.raw?.trim().replace(/\r\n/g, "\n"), certs.client.pem.trim().replace(/\r\n/g, "\n"));
    assert.strictEqual(cert.verified, true);
    assert.strictEqual(cert.source, "tls");
    assert.strictEqual(toClientCertificate(new X509Certificate(certs.bob.pem), false, "proxy").san, undefined);
  }

  @test
  traefikHeader() {
    const leaf = encodeURIComponent(stripArmour(certs.client.pem));
    const chain = `${leaf},${encodeURIComponent(stripArmour(certs.ca.pem))}`;
    assert.strictEqual(parseClientCertificateHeader(chain)?.subject, "O=Webda\nOU=dev\nOU=ops\nCN=alice");
    assert.strictEqual(parseClientCertificateHeader(leaf, "traefik")?.subject.endsWith("CN=alice"), true);
    // Full PEM is accepted too
    assert.ok(parseClientCertificateHeader(encodeURIComponent(certs.client.pem), "traefik"));
    assert.strictEqual(
      parseClientCertificateHeader(encodeURIComponent(`${certs.client.pem}\n${certs.ca.pem}`), "traefik")?.subject,
      "O=Webda\nOU=dev\nOU=ops\nCN=alice"
    );
    assert.throws(() => parseClientCertificateHeader(encodeURIComponent("-----BEGIN CERTIFICATE-----".repeat(10000))));
    assert.strictEqual(parseClientCertificateHeader("", "traefik"), undefined);
    assert.throws(() => parseClientCertificateHeader("bm90LWEtY2VydA%3D%3D", "traefik"));
  }

  @test
  pemHeader() {
    const x509 = parseClientCertificateHeader(encodeURIComponent(certs.bob.pem), "pem-urlencoded");
    assert.strictEqual(x509?.subject, "CN=bob");
    assert.throws(() => parseClientCertificateHeader("garbage", "pem-urlencoded"));
  }

  @test
  xfccHeader() {
    const element = (pem: string) =>
      `By=spiffe://example.com/webda;Hash=abc;Cert="${encodeURIComponent(pem)}";Subject="CN=x"`;
    // The last element was added by the closest proxy
    const value = `${element(certs.untrusted.pem)},${element(certs.client.pem)}`;
    assert.ok(parseClientCertificateHeader(value, "xfcc")?.subject.endsWith("CN=alice"));
    assert.strictEqual(parseClientCertificateHeader("By=spiffe://x;Hash=abc", "xfcc"), undefined);
    // Only separators: no element at all
    assert.strictEqual(parseClientCertificateHeader(" , ,", "xfcc"), undefined);
  }

  @test
  datesAreChecked() {
    const get = (from: number, to: number) => {
      const x509 = new X509Certificate(createCertificate("dated", { from, to }).pem);
      return toClientCertificate(x509, true, "proxy").verified;
    };
    assert.strictEqual(get(-3600000, 3600000), true);
    assert.strictEqual(get(-7200000, -3600000), false, "expired");
    assert.strictEqual(get(3600000, 7200000), false, "not valid yet");
  }

  @test
  issuersAreFoundByTheirSignature() {
    const root = createCertificate("root", { ca: true });
    const middle = createCertificate("middle", { ca: true, issuer: root });
    const leaf = createCertificate("leaf", { issuer: middle });
    const sameName = createCertificate("middle", { ca: true });
    const x509 = (cert: { pem: string }) => new X509Certificate(cert.pem);
    const names = (candidates: { pem: string }[]) =>
      getCertificateIssuers(x509(leaf), candidates.map(x509)).map(cert => cert.subject);
    assert.deepStrictEqual(names([root, sameName, middle]), ["CN=middle", "CN=root"]);
    assert.deepStrictEqual(names([root, sameName]), []);
    assert.deepStrictEqual(
      parsePemCertificates(`${root.pem}\n${middle.pem}`).map(cert => cert.subject),
      ["CN=root", "CN=middle"]
    );
    // What the proxy forwards after the client certificate
    const subjects = (value: string, format: any) =>
      parseClientCertificateIssuers(value, format).map(cert => cert.subject);
    const all = `${leaf.pem}${middle.pem}${root.pem}`;
    const traefik = [leaf, middle, root].map(cert => encodeURIComponent(stripArmour(cert.pem))).join(",");
    const expected = ["CN=middle", "CN=root"];
    assert.deepStrictEqual(subjects(traefik, "traefik"), expected);
    assert.deepStrictEqual(subjects(encodeURIComponent(all), undefined), expected);
    assert.deepStrictEqual(subjects(encodeURIComponent(all), "pem-urlencoded"), expected);
    const xfcc = `Cert="${encodeURIComponent(leaf.pem)}"`;
    assert.deepStrictEqual(subjects(`${xfcc};Chain="${encodeURIComponent(all)}"`, "xfcc"), expected);
    assert.deepStrictEqual(subjects(xfcc, "xfcc"), []);
    assert.deepStrictEqual(subjects(" ,", "xfcc"), []);
    assert.deepStrictEqual(subjects(`${traefik},garbage`, "traefik"), []);
    const cert = toClientCertificate(x509(leaf), true, "proxy", [x509(middle)]);
    assert.strictEqual(cert.chain?.length, 1);
  }

  @test
  httpContext() {
    const ctx = new HttpContext("test.webda.io", "GET", "/");
    assert.strictEqual(ctx.getClientCertificate(), undefined);
    const cert = toClientCertificate(new X509Certificate(certs.client.pem), true, "proxy");
    assert.strictEqual(ctx.setClientCertificate(cert), ctx);
    assert.strictEqual(ctx.getClientCertificate(), cert);
    ctx.setClientCertificate(undefined);
    assert.strictEqual(ctx.getClientCertificate(), undefined);
  }
}

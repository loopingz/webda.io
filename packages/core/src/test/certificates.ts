import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPublicKey, generateKeyPairSync, type KeyObject, randomBytes, sign } from "node:crypto";

/** Key and certificate files of a test certificate */
export interface TestCertificateFiles {
  /** Private key file */
  key: string;
  /** Certificate file */
  cert: string;
  /** PEM content of the certificate */
  pem: string;
}

/** Certificates generated for mTLS tests */
export interface TestCertificates {
  /** Temporary directory holding the files */
  dir: string;
  /** Client CA */
  ca: TestCertificateFiles;
  /** Server certificate for localhost/127.0.0.1 (self-signed) */
  server: TestCertificateFiles;
  /** Client certificate signed by `ca`: O=Webda, OU=dev, OU=ops, CN=alice, email:alice@example.com */
  client: TestCertificateFiles;
  /** Client certificate signed by `ca` without subject alternative name: CN=bob */
  bob: TestCertificateFiles;
  /** Client certificate signed by another CA: CN=mallory */
  untrusted: TestCertificateFiles;
  /** Remove the files */
  cleanup: () => void;
}

const CONFIG = `[req]
distinguished_name = dn
prompt = no
[dn]
CN = unused
[ca]
basicConstraints = critical,CA:TRUE
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash
[server]
basicConstraints = CA:FALSE
subjectAltName = DNS:localhost,IP:127.0.0.1
extendedKeyUsage = serverAuth
[alice]
basicConstraints = CA:FALSE
subjectAltName = email:alice@example.com,URI:spiffe://example.com/alice
extendedKeyUsage = clientAuth
[bob]
basicConstraints = CA:FALSE
extendedKeyUsage = clientAuth
`;

/**
 * Generate a CA, a server certificate and client certificates with openssl
 * @returns the certificates, call cleanup() when done
 */
export function createTestCertificates(): TestCertificates {
  const dir = mkdtempSync(join(tmpdir(), "webda-mtls-"));
  const config = join(dir, "openssl.cnf");
  writeFileSync(config, CONFIG);
  const openssl = (...args: string[]) => execFileSync("openssl", args, { stdio: "pipe", cwd: dir });
  const keyArgs = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"];
  const files = (name: string): TestCertificateFiles => ({
    key: join(dir, `${name}.key`),
    cert: join(dir, `${name}.crt`),
    pem: ""
  });
  const selfSigned = (name: string, subject: string, extensions: string) => {
    const f = files(name);
    openssl(
      "req",
      "-x509",
      "-config",
      config,
      "-extensions",
      extensions,
      ...keyArgs,
      "-keyout",
      f.key,
      "-out",
      f.cert,
      "-days",
      "2",
      "-subj",
      subject
    );
    f.pem = readFileSync(f.cert, "utf-8");
    return f;
  };
  const signed = (name: string, subject: string, extensions: string, ca: TestCertificateFiles) => {
    const f = files(name);
    const csr = join(dir, `${name}.csr`);
    openssl("req", "-new", "-config", config, ...keyArgs, "-keyout", f.key, "-out", csr, "-subj", subject);
    openssl(
      "x509",
      "-req",
      "-in",
      csr,
      "-CA",
      ca.cert,
      "-CAkey",
      ca.key,
      "-set_serial",
      `0x${randomBytes(8).toString("hex")}`,
      "-out",
      f.cert,
      "-days",
      "2",
      "-extfile",
      config,
      "-extensions",
      extensions
    );
    f.pem = readFileSync(f.cert, "utf-8");
    return f;
  };
  const ca = selfSigned("ca", "/O=Webda/CN=Webda Test CA", "ca");
  const otherCa = selfSigned("other-ca", "/CN=Other CA", "ca");
  return {
    dir,
    ca,
    server: selfSigned("server", "/CN=localhost", "server"),
    client: signed("alice", "/O=Webda/OU=dev/OU=ops/CN=alice", "alice", ca),
    bob: signed("bob", "/CN=bob", "bob", ca),
    untrusted: signed("mallory", "/CN=mallory", "bob", otherCa),
    cleanup: () => rmSync(dir, { recursive: true, force: true })
  };
}

/** Certificate made by {@link createCertificate}, with its private key */
export interface GeneratedCertificate {
  /** Common name */
  name: string;
  /** PEM certificate */
  pem: string;
  /** PEM private key */
  key: string;
  /** Private key */
  privateKey: KeyObject;
  /** Serial number, one byte */
  serial: number;
}

/**
 * Encode a DER element
 * @param tag - its tag
 * @param parts - its content
 * @returns the element
 */
function der(tag: number, ...parts: (Buffer | number[])[]): Buffer {
  const content = Buffer.concat(parts.map(part => Buffer.from(part)));
  const { length } = content;
  const size = length < 128 ? [length] : length < 256 ? [0x81, length] : [0x82, length >> 8, length & 255];
  return Buffer.concat([Buffer.from([tag, ...size]), content]);
}

/** ecdsa-with-SHA256 */
const ECDSA_SHA256 = der(0x30, der(6, [0x2a, 0x86, 0x48, 0xce, 0x3d, 4, 3, 2]));

/**
 * Encode a name that only has a common name
 * @param name - the common name
 * @returns the DER name
 */
const derName = (name: string): Buffer =>
  der(0x30, der(0x31, der(0x30, der(6, [0x55, 4, 3]), der(0x0c, Buffer.from(name)))));

/**
 * Encode a date
 * @param date - the date, before 2050
 * @returns the DER UTCTime
 */
const derTime = (date: Date): Buffer =>
  der(
    0x17,
    Buffer.from(
      date
        .toISOString()
        .replace(/[-:T]|\.\d+/g, "")
        .slice(2)
    )
  );

/**
 * Sign a DER content and encode it in PEM
 * @param label - the PEM label
 * @param content - the content to sign
 * @param key - the key of the issuer
 * @returns the PEM
 */
function signPem(label: string, content: Buffer, key: KeyObject): string {
  const signed = der(0x30, content, ECDSA_SHA256, der(3, [0], sign("sha256", content, key)));
  const lines = signed.toString("base64").match(/.{1,64}/g)!;
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

let lastSerial = 0;

/**
 * Make a certificate, without openssl
 * @param name - its common name
 * @param options - how to make it
 * @param options.issuer - the certificate that signs it, itself by default
 * @param options.ca - true for a CA
 * @param options.renew - the certificate of the same name whose key is kept, a new key by default
 * @param options.from - start of validity in milliseconds from now, an hour ago by default
 * @param options.to - end of validity in milliseconds from now, a day by default
 * @returns the certificate
 */
export function createCertificate(
  name: string,
  options: {
    issuer?: GeneratedCertificate;
    ca?: boolean;
    renew?: GeneratedCertificate;
    from?: number;
    to?: number;
  } = {}
): GeneratedCertificate {
  const privateKey = options.renew?.privateKey ?? generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
  const serial = (lastSerial = (lastSerial % 127) + 1);
  const { issuer, ca, from = -3600000, to = 86400000 } = options;
  const constraints = der(0x30, der(6, [0x55, 0x1d, 0x13]), der(1, [255]), der(4, der(0x30, ca ? der(1, [255]) : [])));
  const content = der(
    0x30,
    der(0xa0, der(2, [2])),
    der(2, [serial]),
    ECDSA_SHA256,
    derName(issuer?.name ?? name),
    der(0x30, derTime(new Date(Date.now() + from)), derTime(new Date(Date.now() + to))),
    derName(name),
    createPublicKey(privateKey).export({ type: "spki", format: "der" }),
    der(0xa3, der(0x30, constraints))
  );
  return {
    name,
    pem: signPem("CERTIFICATE", content, issuer?.privateKey ?? privateKey),
    key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    privateKey,
    serial
  };
}

/**
 * Make the revocation list of a CA, without openssl
 * @param ca - the CA
 * @param revoked - the certificates it revokes
 * @returns the PEM list, valid for a day
 */
export function createCrl(ca: GeneratedCertificate, revoked: GeneratedCertificate[] = []): string {
  const now = new Date(Date.now() - 60000);
  const entries = revoked.map(({ serial }) => der(0x30, der(2, [serial]), derTime(now)));
  const content = der(
    0x30,
    der(2, [1]),
    ECDSA_SHA256,
    derName(ca.name),
    derTime(now),
    derTime(new Date(Date.now() + 86400000)),
    ...(entries.length ? [der(0x30, ...entries)] : [])
  );
  return signPem("X509 CRL", content, ca.privateKey);
}

import { lookup as dnsLookup } from "node:dns";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { domainToASCII } from "node:url";

/**
 * What a request to an address chosen outside of the configuration is allowed to reach
 *
 * The defaults suit an address typed by a user: `https` only, public addresses only.
 */
export interface OutboundPolicy {
  /**
   * URL schemes accepted, with their colon
   *
   * @default ["https:"]
   */
  protocols?: string[];
  /**
   * Hosts accepted: an exact name or address, or `*.example.com` for the sub-domains of a name
   *
   * Every host is accepted when it is not set. A listed host is still refused when it resolves to an
   * address that is not public, unless `allowedNetworks` contains it.
   */
  allowedHosts?: string[];
  /**
   * Networks accepted on top of the public addresses, in CIDR notation: `10.0.0.0/8`, `fd00::/8`
   *
   * Loopback, link-local (the cloud metadata services), private, carrier-grade NAT, multicast and
   * reserved addresses are refused unless a network listed here contains them.
   */
  allowedNetworks?: string[];
  /**
   * Milliseconds for the whole exchange: name resolution, connection, request and response
   *
   * @default 10000
   */
  timeout?: number;
  /**
   * Bytes of response body read at most
   *
   * @default 1048576
   */
  maxResponseSize?: number;
}

/**
 * Reason an outbound request was refused or failed
 */
export type OutboundErrorCode =
  | "INVALID_URL"
  | "POLICY_INVALID"
  | "PROTOCOL_REFUSED"
  | "CREDENTIALS_REFUSED"
  | "HOST_REFUSED"
  | "ADDRESS_REFUSED"
  | "TIMEOUT"
  | "RESPONSE_TOO_LARGE";

/**
 * An outbound request refused by its {@link OutboundPolicy}, or one that exceeded its limits
 *
 * The message can be shown to who chose the URL: it never holds what a name resolves to. The one of
 * `POLICY_INVALID` is for the application only: it names the entry of the policy that is wrong.
 */
export class OutboundError extends Error {
  /**
   * The refused address a name resolved to: for the logs of the application, it tells what the name
   * resolves to from inside its network. Not enumerable, so it is not serialized with the error.
   */
  declare public readonly address?: string;
  /**
   * Create the error
   *
   * @param code - the reason
   * @param message - the description
   * @param address - the refused address a name resolved to
   */
  constructor(
    public readonly code: OutboundErrorCode,
    message: string,
    address?: string
  ) {
    super(message);
    this.name = "OutboundError";
    Object.defineProperty(this, "address", { value: address, enumerable: false });
  }
}

/**
 * The request sent by {@link outboundRequest}
 */
export interface OutboundRequestInit {
  /**
   * HTTP method
   *
   * @default "GET"
   */
  method?: string;
  /**
   * Headers of the request: the ones describing the connection or the body framing are ignored
   */
  headers?: Record<string, string | string[] | undefined>;
  /**
   * Body of the request
   */
  body?: string | Uint8Array;
  /**
   * Answer as soon as the status and headers are known, without the body
   *
   * @default false
   */
  discardBody?: boolean;
}

/**
 * The answer of {@link outboundRequest}
 */
export interface OutboundResponse {
  /**
   * HTTP status: a redirection is returned as it is, never followed
   */
  status: number;
  /**
   * Headers of the response, names in lower case
   */
  headers: Record<string, string>;
  /**
   * Body of the response, empty with `discardBody`
   */
  body: Buffer;
}

/**
 * Resolver with the signature of `dns.lookup` called with `all: true`
 */
export type OutboundLookup = (
  hostname: string,
  options: { all: true; family?: number; hints?: number },
  callback: (err: Error | null, addresses: { address: string; family: number }[]) => void
) => void;

/**
 * Networks that are never a public destination
 */
const RESERVED_NETWORKS: [string, number, "ipv4" | "ipv6"][] = [
  ["0.0.0.0", 8, "ipv4"],
  ["10.0.0.0", 8, "ipv4"],
  ["100.64.0.0", 10, "ipv4"],
  ["127.0.0.0", 8, "ipv4"],
  ["169.254.0.0", 16, "ipv4"],
  ["172.16.0.0", 12, "ipv4"],
  ["192.0.0.0", 24, "ipv4"],
  ["192.0.2.0", 24, "ipv4"],
  ["192.88.99.0", 24, "ipv4"],
  ["192.168.0.0", 16, "ipv4"],
  ["198.18.0.0", 15, "ipv4"],
  ["198.51.100.0", 24, "ipv4"],
  ["203.0.113.0", 24, "ipv4"],
  ["224.0.0.0", 3, "ipv4"],
  // An IPv4-mapped address is matched by the IPv4 networks. The other ways to carry IPv4 in IPv6
  // (IPv4-compatible, with the unspecified and loopback addresses, IPv4-translated, NAT64, Teredo,
  // 6to4) are refused whole: the embedded address is not checked
  ["::", 96, "ipv6"],
  ["::ffff:0:0:0", 96, "ipv6"],
  ["64:ff9b::", 96, "ipv6"],
  ["64:ff9b:1::", 48, "ipv6"],
  ["100::", 64, "ipv6"],
  ["2001::", 32, "ipv6"],
  ["2002::", 16, "ipv6"],
  ["2001:db8::", 32, "ipv6"],
  ["3fff::", 20, "ipv6"],
  ["5f00::", 16, "ipv6"],
  ["fc00::", 7, "ipv6"],
  ["fe80::", 10, "ipv6"],
  ["fec0::", 10, "ipv6"],
  ["ff00::", 8, "ipv6"]
];

/**
 * Headers the caller of {@link outboundRequest} cannot set
 */
const CONNECTION_HEADERS = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "upgrade",
  "te",
  "trailer",
  "expect",
  "proxy-authorization",
  "proxy-connection"
]);

let reserved: BlockList | undefined;

/**
 * The reserved networks as a `BlockList`
 *
 * @returns the list
 */
function getReserved(): BlockList {
  if (!reserved) {
    reserved = new BlockList();
    for (const [network, prefix, family] of RESERVED_NETWORKS) {
      reserved.addSubnet(network, prefix, family);
    }
  }
  return reserved;
}

/**
 * A network of `allowedNetworks`: its address, prefix length and family
 */
type OutboundNetwork = { network: string; bits: number; family: "ipv4" | "ipv6" };

/**
 * Read a network in CIDR notation
 *
 * @param cidr - the network: an address, one `/` and a prefix length in digits; a bare address is
 * a network of one
 * @returns the address, its prefix length and its family
 * @throws OutboundError `POLICY_INVALID` when it is anything else: an entry that cannot be read
 * never stands for a network
 */
function parseNetwork(cidr: string): OutboundNetwork {
  const match = /^([^/]+)(?:\/(\d{1,3}))?$/.exec(cidr);
  const version = match ? isIP(match[1]) : 0;
  const size = version === 4 ? 32 : 128;
  const bits = match?.[2] === undefined ? size : Number(match[2]);
  if (!version || bits > size) {
    throw new OutboundError("POLICY_INVALID", `Invalid network '${cidr}' in allowedNetworks`);
  }
  return { network: match![1], bits, family: version === 4 ? "ipv4" : "ipv6" };
}

/**
 * Check that a policy can be applied
 *
 * Call it when the policy is configured, so a mistake stops the application instead of the first
 * request; {@link checkOutboundUrl} and {@link outboundRequest} call it before anything else.
 *
 * @param policy - the policy
 * @throws OutboundError `POLICY_INVALID` when `protocols`, `allowedHosts` or `allowedNetworks` is not a
 * list of strings, or a network is not in CIDR notation
 */
export function checkOutboundPolicy(policy: OutboundPolicy = {}): void {
  for (const name of ["protocols", "allowedHosts", "allowedNetworks"] as const) {
    const list: unknown = policy[name];
    if (list !== undefined && !(Array.isArray(list) && list.every(entry => typeof entry === "string"))) {
      throw new OutboundError("POLICY_INVALID", `Invalid ${name}: a list of strings is expected`);
    }
  }
  policy.allowedNetworks?.forEach(parseNetwork);
}

/**
 * Whether a network contains an address
 *
 * @param cidr - the network
 * @param address - the address
 * @param family - the family of the address
 * @returns true when the network is of the same family and contains the address
 */
function networkContains(cidr: OutboundNetwork, address: string, family: "ipv4" | "ipv6"): boolean {
  if (cidr.family !== family) {
    return false;
  }
  const list = new BlockList();
  list.addSubnet(cidr.network, cidr.bits, family);
  return list.check(address, family);
}

/**
 * Whether a request may connect to an address
 *
 * @param address - an IPv4 or IPv6 address
 * @param allowedNetworks - networks accepted on top of the public addresses, in CIDR notation
 * @returns true for a public address, or one inside `allowedNetworks`
 * @throws OutboundError `POLICY_INVALID` when a network cannot be read, whatever the address
 */
export function isOutboundAddressAllowed(address: string, allowedNetworks: string[] = []): boolean {
  const networks = allowedNetworks.map(parseNetwork);
  const version = isIP(address);
  if (!version) {
    return false;
  }
  const family = version === 4 ? "ipv4" : "ipv6";
  if (networks.some(cidr => networkContains(cidr, address, family))) {
    return true;
  }
  return !getReserved().check(address, family);
}

/**
 * The one spelling of a host to decide with: lower case, ASCII (IDNA) form, without the trailing dot of an absolute
 * name nor the brackets of an IPv6 address
 *
 * @param host - a name or an address
 * @returns the host as the resolver and the address check expect it
 */
export function normalizeOutboundHost(host: string): string {
  let name = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  let end = name.length;
  while (end > 0 && name[end - 1] === ".") {
    end--;
  }
  name = name.slice(0, end);
  return domainToASCII(name) || name.toLowerCase();
}

/**
 * Parse a URL and give its host the spelling of {@link normalizeOutboundHost}
 *
 * Decide on the URL returned and connect to it: `localhost.` and `localhost` are the same host.
 *
 * @param url - the address, not modified
 * @returns the parsed URL
 * @throws TypeError when it is not a URL
 */
export function normalizeOutboundUrl(url: string | URL): URL {
  const target = new URL(url);
  if (target.hostname.endsWith(".")) {
    target.hostname = normalizeOutboundHost(target.hostname);
  }
  return target;
}

/**
 * Check the part of a URL that needs no name resolution: scheme, credentials, host list, and the
 * address when the host is one
 *
 * Use it to refuse an address when it is stored; {@link outboundRequest} checks again, with the
 * resolved address, when it connects.
 *
 * @param url - the address
 * @param policy - what is accepted
 * @returns the parsed URL, with a normalised host (see {@link normalizeOutboundUrl})
 * @throws OutboundError when the policy refuses the URL
 */
export function checkOutboundUrl(url: string | URL, policy: OutboundPolicy = {}): URL {
  checkOutboundPolicy(policy);
  let target: URL;
  try {
    target = normalizeOutboundUrl(url);
  } catch {
    throw new OutboundError("INVALID_URL", "Not a valid URL");
  }
  const protocols = policy.protocols ?? ["https:"];
  if (!["http:", "https:"].includes(target.protocol) || !protocols.includes(target.protocol)) {
    throw new OutboundError("PROTOCOL_REFUSED", `Scheme '${target.protocol}' is not allowed`);
  }
  if (target.username || target.password) {
    throw new OutboundError("CREDENTIALS_REFUSED", "Credentials in the URL are not allowed");
  }
  const host = normalizeOutboundHost(target.hostname);
  if (policy.allowedHosts) {
    const allowed = policy.allowedHosts.some(entry => {
      return entry.startsWith("*.")
        ? host.endsWith(`.${normalizeOutboundHost(entry.substring(2))}`)
        : host === normalizeOutboundHost(entry);
    });
    if (!allowed) {
      throw new OutboundError("HOST_REFUSED", `Host '${host}' is not allowed`);
    }
  }
  if (isIP(host) && !isOutboundAddressAllowed(host, policy.allowedNetworks)) {
    throw new OutboundError("ADDRESS_REFUSED", `Address '${host}' is not allowed`);
  }
  return target;
}

/**
 * Read a response up to a size
 *
 * @param response - the response
 * @param limit - bytes read at most
 * @returns the body
 * @throws OutboundError `RESPONSE_TOO_LARGE` when the body is larger than the limit
 */
function readBody(response: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    response.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new OutboundError("RESPONSE_TOO_LARGE", `Response larger than ${limit} bytes`));
        response.destroy();
        return;
      }
      chunks.push(chunk);
    });
    response.on("end", () => resolve(Buffer.concat(chunks)));
    response.on("error", reject);
  });
}

/**
 * Send an HTTP request to an address that does not come from the configuration: a webhook, a sink, a
 * metadata document, anything a user or a third party named
 *
 * The URL is checked by {@link checkOutboundUrl}, then every address the host resolves to must be
 * public (or inside `allowedNetworks`), and the connection is made to the addresses that were
 * checked: a name cannot resolve to another address between the check and the connection. A
 * redirection is returned, not followed. The request carries only the given headers and body: no
 * cookie, credential or proxy setting of the process. The whole exchange is bounded by `timeout` and
 * the response by `maxResponseSize`.
 *
 * @param url - the address
 * @param init - method, headers and body
 * @param policy - what is accepted
 * @param lookup - name resolver, `dns.lookup` by default
 * @returns status, headers and body of the response
 * @throws OutboundError when the policy refuses the request, or a limit is exceeded
 */
export async function outboundRequest(
  url: string | URL,
  init: OutboundRequestInit = {},
  policy: OutboundPolicy = {},
  lookup: OutboundLookup = dnsLookup as unknown as OutboundLookup
): Promise<OutboundResponse> {
  const target = checkOutboundUrl(url, policy);
  const timeout = policy.timeout ?? 10000;
  const maxResponseSize = policy.maxResponseSize ?? 1048576;
  const headers: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(init.headers ?? {})) {
    if (value !== undefined && !CONNECTION_HEADERS.has(name.toLowerCase())) {
      headers[name] = value;
    }
  }
  const body = init.body === undefined ? undefined : Buffer.from(init.body as any);
  if (body) {
    headers["content-length"] = String(body.length);
  }
  const checkedLookup = (
    hostname: string,
    options: { all?: boolean; family?: number; hints?: number },
    callback: (err: Error | null, address?: any, family?: number) => void
  ) => {
    lookup(hostname, { family: options.family, hints: options.hints, all: true }, (err, addresses) => {
      if (err) {
        callback(err);
        return;
      }
      // The networks of the policy were read before the request: this cannot throw
      const refused = addresses.length
        ? addresses.find(entry => !isOutboundAddressAllowed(entry.address, policy.allowedNetworks))?.address
        : "no address";
      if (refused !== undefined) {
        callback(
          new OutboundError(
            "ADDRESS_REFUSED",
            `Host '${hostname}' resolves to an address that is not allowed`,
            isIP(refused) ? refused : undefined
          )
        );
        return;
      }
      if (options.all) {
        callback(null, addresses);
      } else {
        callback(null, addresses[0].address, addresses[0].family);
      }
    });
  };
  return new Promise<OutboundResponse>((resolve, reject) => {
    const send = target.protocol === "https:" ? httpsRequest : httpRequest;
    const request = send(target, {
      method: init.method ?? "GET",
      headers,
      agent: false,
      lookup: checkedLookup as any
    });
    const timer = setTimeout(() => {
      request.destroy(new OutboundError("TIMEOUT", `No complete response within ${timeout} ms`));
    }, timeout);
    const settle = (action: () => void) => {
      clearTimeout(timer);
      action();
    };
    request.on("error", err => settle(() => reject(err)));
    request.on("response", response => {
      const result = {
        status: response.statusCode as number,
        headers: Object.fromEntries(
          Object.entries(response.headers).map(([name, value]) => [
            name,
            Array.isArray(value) ? value.join(", ") : String(value)
          ])
        )
      };
      if (init.discardBody) {
        response.destroy();
        settle(() => resolve({ ...result, body: Buffer.alloc(0) }));
        return;
      }
      readBody(response, maxResponseSize).then(
        content => settle(() => resolve({ ...result, body: content })),
        err => {
          request.destroy();
          settle(() => reject(err));
        }
      );
    });
    request.end(body);
  });
}

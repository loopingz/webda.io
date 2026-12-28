import { createChecker } from "is-in-subnet";
import { isIP } from "node:net";

/**
 * Create a matcher for a list of CIDRs
 *
 * A bare IP address is read as a single address network: /32 for IPv4, /128 for IPv6. IPv4-mapped IPv6 addresses
 * (`::ffff:10.0.0.1`, as reported by dual-stack Node sockets) match the IPv4 networks. A value that is not an IP address (or is undefined) is never in the
 * networks: the checker does not throw.
 * @param cidrs - the CIDRs or IP addresses
 * @returns a function telling if an IP address belongs to one of the networks
 */
export function createSubnetChecker(cidrs: string[]): (ip: string | undefined) => boolean {
  const check = createChecker(
    cidrs.map(n => {
      const value = n.trim();
      if (value.includes("/")) return value;
      return `${value}/${isIP(value) === 6 ? 128 : 32}`;
    })
  );
  return ip => {
    try {
      return check(<string>ip);
    } catch {
      return false;
    }
  };
}

/**
 * Normalize an IP address to one canonical text form
 *
 * The same address can be written in several ways, which breaks string comparisons and keys built from it:
 *
 * - an IPv6 address is returned lowercase and compressed (`2001:DB8:0:0:0:0:0:1` gives `2001:db8::1`)
 * - an IPv4-mapped IPv6 address, as reported by dual-stack Node sockets for IPv4 clients, is returned as its IPv4
 *   address (`::ffff:10.0.0.1` and `::ffff:a00:1` give `10.0.0.1`)
 * - brackets and a port, as some proxies write them in `X-Forwarded-For`, are removed (`[::1]:443` gives `::1`,
 *   `10.0.0.1:443` gives `10.0.0.1`)
 *
 * An IPv6 zone (`fe80::1%eth0`) is kept. A value that is not an IP address is returned unchanged: it never throws.
 * @param ip - the IP address
 * @returns the canonical address, or the value itself when it is not an IP address
 */
export function normalizeIp<T extends string | undefined>(ip: T): T {
  if (typeof ip !== "string") {
    return ip;
  }
  let value = ip.trim();
  const wrapped = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(value) ?? /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/.exec(value);
  if (wrapped) {
    value = wrapped[1];
  }
  const family = isIP(value);
  if (family === 4) {
    return value as T;
  }
  if (family !== 6) {
    return ip;
  }
  const zoneIndex = value.indexOf("%");
  const zone = zoneIndex === -1 ? "" : value.slice(zoneIndex);
  let address: string;
  try {
    // The URL parser serializes an IPv6 host in its canonical form
    address = new URL(`http://[${zoneIndex === -1 ? value : value.slice(0, zoneIndex)}]`).hostname.slice(1, -1);
  } catch {
    /* v8 ignore next 2 -- an address accepted by isIP is accepted by the URL parser */
    return ip;
  }
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(address);
  if (mapped) {
    const high = parseInt(mapped[1], 16);
    const low = parseInt(mapped[2], 16);
    return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}` as T;
  }
  return (address + zone) as T;
}

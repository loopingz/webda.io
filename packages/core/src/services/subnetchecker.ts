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
export function createSubnetChecker(cidrs: string[]): (ip: string) => boolean {
  const check = createChecker(
    cidrs.map(n => {
      const value = n.trim();
      if (value.includes("/")) return value;
      return `${value}/${isIP(value) === 6 ? 128 : 32}`;
    })
  );
  return ip => {
    try {
      return check(ip);
    } catch {
      return false;
    }
  };
}

/**
 * Normalize an IP address
 *
 * An IPv4-mapped IPv6 address (`::ffff:10.0.0.1`, as reported by dual-stack Node sockets for IPv4 clients) is
 * returned as its IPv4 address, so that it compares and matches like the IPv4 address it stands for. Any other value
 * is returned unchanged, including one that is not an IP address.
 * @param ip - the IP address
 * @returns the IPv4 address for an IPv4-mapped address, the value itself otherwise
 */
export function normalizeIp<T extends string | undefined>(ip: T): T {
  if (typeof ip !== "string" || ip.length < 8 || ip.slice(0, 7).toLowerCase() !== "::ffff:") {
    return ip;
  }
  const mapped = ip.slice(7);
  return isIP(mapped) === 4 ? (mapped as T) : ip;
}

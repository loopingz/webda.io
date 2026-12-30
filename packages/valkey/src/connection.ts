import { SecretString, WebdaError } from "@webda/core";
import { Cluster, Valkey, type ClusterOptions, type RedisOptions } from "iovalkey";

/** A connection to a Valkey server, or to the nodes of a Valkey Cluster */
export type ValkeyClient = Valkey | Cluster;

/**
 * What every service of this package needs to reach Valkey
 */
export interface ValkeyConnectionParameters {
  /**
   * Address of the server: `valkey://[user:password@]host[:port][/database]`, `valkeys://` over TLS. The `redis://`
   * and `rediss://` forms are accepted too
   *
   * Can be encrypted with `webda config encrypt`
   * @example "valkey://localhost:6379"
   */
  url: string | SecretString;
  /**
   * The address is the one of a node of a Valkey Cluster: the other nodes are discovered from it
   *
   * @default false
   */
  cluster?: boolean;
  /**
   * Options given as they are to the client (`iovalkey`): timeouts, TLS, retry strategy, key prefix...
   */
  options?: { [key: string]: any };
}

/**
 * Open a connection
 *
 * The client connects in the background and connects again by itself: its errors are given to `onError`, so that a
 * server that goes away does not end the process.
 * @param params - where the server is
 * @param onError - what receives the errors of the connection
 * @returns the client
 */
export function connectValkey(params: ValkeyConnectionParameters, onError: (err: Error) => void): ValkeyClient {
  const url = (SecretString.unwrap(params.url) as string).replace(/^valkey(s?):\/\//, "redis$1://");
  const options = params.options ?? {};
  const client = params.cluster
    ? new Cluster([url], options as ClusterOptions)
    : new Valkey(url, options as RedisOptions);
  client.on("error", onError);
  return client;
}

/**
 * Close a connection, without waiting for a server that does not answer
 * @param client - the client
 */
export async function closeValkey(client: ValkeyClient | undefined): Promise<void> {
  if (!client || client.status === "end") return;
  await client.quit().catch(() => client.disconnect());
}

/**
 * Get the connection of a service that must be started
 * @param client - the client of the service
 * @returns the client
 * @throws CodeError when the service is not connected
 */
export function requireValkey<C extends ValkeyClient>(client: C | undefined): C {
  if (!client) {
    throw new WebdaError.CodeError("VALKEY_NOT_CONNECTED", "Valkey service is not connected");
  }
  return client;
}

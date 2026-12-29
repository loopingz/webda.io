import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { useLog } from "@webda/workout";

/**
 * An open MCP HTTP session
 */
export interface McpSessionEntry {
  /**
   * Mcp-Session-Id
   */
  id: string;
  /**
   * SDK server bound to this session
   */
  server: Server;
  /**
   * SDK transport bound to this session
   */
  transport: { close(): Promise<void> };
  /**
   * User who initialized the session (undefined = anonymous)
   */
  userId?: string;
  /**
   * Last activity timestamp (ms)
   */
  lastSeen: number;
  /**
   * Origin header values the session transport accepts, never empty: the transport would accept any. It holds this list,
   * which is updated in place
   */
  allowedOrigins?: string[];
  /**
   * Origin of the endpoint for the client that created the session
   */
  origin?: string;
}

/**
 * In-memory MCP sessions with idle eviction
 */
export class McpSessionManager {
  /**
   * Sessions
   */
  protected sessions: Map<string, McpSessionEntry> = new Map();

  /**
   * Create a new McpSessionManager instance
   * @param getTimeout - idle time before eviction in milliseconds, read at each eviction
   * @param now - clock (injectable for tests)
   */
  constructor(
    protected getTimeout: () => number,
    protected now: () => number = () => Date.now()
  ) {}

  /**
   * Add operation
   * @param entry - session to track
   */
  add(entry: McpSessionEntry): void {
    entry.lastSeen = this.now();
    this.sessions.set(entry.id, entry);
  }

  /**
   * Find a session
   * @param id - session id
   * @returns the session or undefined
   */
  get(id: string): McpSessionEntry | undefined {
    return this.sessions.get(id);
  }

  /**
   * Refresh the activity of a session, once a request is accepted
   * @param entry - the session
   */
  touch(entry: McpSessionEntry): void {
    entry.lastSeen = this.now();
  }

  /**
   * Remove operation
   * @param id - session id to forget (does not close it)
   */
  remove(id: string): void {
    this.sessions.delete(id);
  }

  /**
   * Return all sessions
   * @returns all sessions
   */
  all(): McpSessionEntry[] {
    return [...this.sessions.values()];
  }

  /**
   * Close and remove sessions idle longer than the timeout
   * @returns number of evicted sessions
   */
  async evictIdle(): Promise<number> {
    const limit = this.now() - this.getTimeout();
    const idle = this.all().filter(e => e.lastSeen < limit);
    for (const entry of idle) {
      await this.close(entry);
    }
    return idle.length;
  }

  /**
   * Close and remove the least recently used session, preferring anonymous sessions first
   * @param allowEvictingAuthenticated - whether an authenticated session may be evicted when no anonymous session exists
   * @returns the evicted session id, or undefined when there is none
   */
  async evictOldest(allowEvictingAuthenticated: boolean = true): Promise<string | undefined> {
    let oldestAnon: McpSessionEntry | undefined;
    let oldestAny: McpSessionEntry | undefined;
    for (const entry of this.sessions.values()) {
      if (entry.userId === undefined && (!oldestAnon || entry.lastSeen < oldestAnon.lastSeen)) {
        oldestAnon = entry;
      }
      if (!oldestAny || entry.lastSeen < oldestAny.lastSeen) {
        oldestAny = entry;
      }
    }
    const oldest = oldestAnon ?? (allowEvictingAuthenticated ? oldestAny : undefined);
    if (!oldest) {
      return undefined;
    }
    await this.close(oldest);
    return oldest.id;
  }

  /**
   * Close every session
   */
  async closeAll(): Promise<void> {
    for (const entry of this.all()) {
      await this.close(entry);
    }
  }

  /**
   * Close operation
   * @param entry - session to close and remove
   */
  protected async close(entry: McpSessionEntry): Promise<void> {
    this.sessions.delete(entry.id);
    try {
      await entry.transport.close();
      await entry.server.close();
    } catch (err) {
      useLog("WARN", "Failed to close MCP session", entry.id, err);
    }
  }
}

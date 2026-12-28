import type { Writable } from "node:stream";
import type { Http2ServerRequest, Http2ServerResponse } from "node:http2";
import type { IncomingMessage, ServerResponse } from "node:http";
import { excerpt } from "@webda/core";
import { useLog } from "@webda/workout";

/** Largest accepted gRPC message (declared frame length), same as the gRPC default of 4 MiB */
export const GRPC_MAX_MESSAGE_SIZE = 4 * 1024 * 1024;

/**
 * Largest status message, once encoded: it is an HTTP/2 header, and the clients refuse more than 8 KiB of them
 */
export const GRPC_MAX_STATUS_MESSAGE = 4096;

/**
 * Encode a status message for the `grpc-message` header
 *
 * It never throws, as the call would stay without an answer: half of a surrogate pair, that has no encoding, is replaced.
 * A long message keeps its start and its end.
 * @param message - the message
 * @returns its percent-encoding, of {@link GRPC_MAX_STATUS_MESSAGE} characters at most
 */
export function encodeStatusMessage(message: string): string {
  let text = message;
  for (let max = GRPC_MAX_STATUS_MESSAGE / 2; ; max = Math.floor(max / 2)) {
    if (text.length <= GRPC_MAX_STATUS_MESSAGE) {
      const encoded = encodeURI(text.replace(/\p{Surrogate}/gu, "\ufffd"));
      if (encoded.length <= GRPC_MAX_STATUS_MESSAGE) {
        return encoded;
      }
    }
    text = excerpt(message, max);
  }
}

/** Milliseconds per unit of the `grpc-timeout` header */
const TIMEOUT_UNITS: Record<string, number> = { H: 3_600_000, M: 60_000, S: 1000, m: 1, u: 1 / 1000, n: 1 / 1_000_000 };

/**
 * Read the deadline a client gives a call in its `grpc-timeout` header
 * @param header - the header: up to 8 digits and a unit (`H`, `M`, `S`, `m`, `u`, `n`)
 * @returns the timeout in milliseconds, at least 1; undefined when the header is absent or malformed
 */
export function parseGrpcTimeout(header: string | string[] | undefined): number | undefined {
  const match = /^(\d{1,8})([HMSmun])$/.exec(Array.isArray(header) ? header[0] : (header ?? ""));
  return match ? Math.max(1, Math.ceil(Number(match[1]) * TIMEOUT_UNITS[match[2]])) : undefined;
}

/**
 * Parsed gRPC method definition with serializer/deserializer functions.
 */
export interface GrpcMethodDef<Req = any, Res = any> {
  /**
   * Request serialize
   */
  requestSerialize: (msg: Req) => Buffer;
  /**
   * Request deserialize
   */
  requestDeserialize: (buf: Buffer) => Req;
  /**
   * Response serialize
   */
  responseSerialize: (msg: Res) => Buffer;
  /**
   * Response deserialize
   */
  responseDeserialize: (buf: Buffer) => Res;
  /**
   * Whether request stream is enabled
   */
  requestStream: boolean;
  /**
   * Whether response stream is enabled
   */
  responseStream: boolean;
}

/**
 * gRPC bidirectional stream handler.
 *
 * Manages frame parsing (5-byte header: compressed flag + 4-byte big-endian length),
 * message deserialization, and response framing for HTTP/2 gRPC streams.
 *
 * Supports all four gRPC patterns:
 * - Unary (single request, single response)
 * - Server streaming (single request, stream of responses)
 * - Client streaming (stream of requests, single response)
 * - Bidirectional streaming (stream of requests, stream of responses)
 */
export class GrpcStream<RequestType = any, ResponseType = any> {
  /** Sentinel value indicating successful stream setup */
  static OK = Symbol("OK");

  /**
   * On message handler
   */
  private onMessageHandler: (message: RequestType, size: number) => void | Promise<void>;
  /**
   * On end handler
   */
  private onEndHandler?: () => void;
  /**
   * On cancel handler
   */
  private onCancelHandler?: () => void;
  /**
   * Bytes received and not decoded yet, null when there is none
   */
  private chunk: Buffer | null = null;
  /**
   * Buffer that starts with `chunk` and has room after it, null when `chunk` is only a part of what was received
   */
  private storage: Buffer | null = null;
  /**
   * Failed
   */
  private failed = false;
  /**
   * Status listener
   */
  private statusListener?: (status: number) => void;
  /**
   * Called with each message sent
   */
  private sendListener?: () => void;
  /**
   * Response
   */
  private response: ServerResponse | Http2ServerResponse;
  /**
   * Definition
   */
  private definition: GrpcMethodDef<RequestType, ResponseType>;

  /**
   * Create a new GrpcStream to handle a single gRPC request/response lifecycle.
   * @param req - the incoming HTTP/2 request carrying the gRPC frames
   * @param res - the HTTP/2 response used to write gRPC frames and trailers
   * @param definition - protobuf method definition providing serialize/deserialize functions
   */
  constructor(
    req: IncomingMessage | Http2ServerRequest,
    res: ServerResponse | Http2ServerResponse,
    definition: GrpcMethodDef<RequestType, ResponseType>
  ) {
    this.response = res;
    this.definition = definition;

    // Set gRPC response headers
    this.response.setHeader("Content-Type", "application/grpc");
    this.response.setHeader("Grpc-Accept-Encoding", "identity");
    this.response.setHeader("Grpc-Encoding", "identity");

    // Parse incoming gRPC frames (1-byte flag + 4-byte big-endian length + payload); a chunk may hold part of a
    // header, several frames, or both
    req.on("data", (data: Buffer) => {
      // Once the response is over, what the client still sends is dropped
      if (this.failed || (this.response as any).writableEnded) return;
      this.chunk = this.append(data);
      while (this.chunk.length >= 5) {
        const compressed = this.chunk.readUInt8(0);
        const length = this.chunk.readUInt32BE(1);
        // Reject on the header alone: never buffer an oversized or compressed body
        if (compressed) return this.fail(GrpcStatus.UNIMPLEMENTED, "compressed messages are not supported");
        if (length > GRPC_MAX_MESSAGE_SIZE) {
          return this.fail(GrpcStatus.RESOURCE_EXHAUSTED, `message exceeds ${GRPC_MAX_MESSAGE_SIZE} bytes`);
        }
        if (this.chunk.length < 5 + length) break;
        const message = this.chunk.subarray(5, 5 + length);
        this.chunk = this.chunk.subarray(5 + length);
        // The message may be a view of it: never write there again
        this.storage = null;
        let decoded: RequestType;
        try {
          decoded = this.definition.requestDeserialize(message);
        } catch (err) {
          return this.fail(GrpcStatus.INVALID_ARGUMENT, `cannot decode message: ${(err as Error)?.message}`);
        }
        try {
          const result = this.onMessageHandler?.(decoded, length);
          if (result && typeof (result as Promise<void>).catch === "function") {
            (result as Promise<void>).catch(err => this.fail(GrpcStatus.INTERNAL, "message handler failed", err));
          }
        } catch (err) {
          return this.fail(GrpcStatus.INTERNAL, "message handler failed", err);
        }
      }
      if (this.chunk.length === 0) this.chunk = null;
    });

    req.on("end", () => {
      // Never take a truncated message for the end of the messages
      if (this.chunk && !(this.response as any).writableEnded) {
        return this.fail(GrpcStatus.INTERNAL, "the request ended in the middle of a message");
      }
      this.onEndHandler?.();
    });

    // "close" also fires after a normal end: only a close before the response ended is a cancellation
    req.on("close", () => {
      if (!(this.response as any).writableEnded) this.onCancelHandler?.();
    });
  }

  /**
   * Add received bytes to the ones not decoded yet
   *
   * They are written after the previous ones, in a buffer that doubles when it is full: a message in many parts is
   * copied in linear time, and never takes more than twice what was received.
   * @param data - the bytes received
   * @returns all the bytes to decode
   */
  private append(data: Buffer): Buffer {
    if (!this.chunk) {
      return data;
    }
    const length = this.chunk.length + data.length;
    if (!this.storage || this.storage.length < length) {
      this.storage = Buffer.allocUnsafe(Math.max(length, 2 * this.chunk.length));
      this.chunk.copy(this.storage);
    }
    data.copy(this.storage, this.chunk.length);
    return this.storage.subarray(0, length);
  }

  /**
   * Observe the status the response ends with (trailers sent)
   * @param listener - called with the gRPC status code
   */
  onStatus(listener: (status: number) => void): void {
    this.statusListener = listener;
  }

  /**
   * Observe the messages sent to the client
   * @param listener - called before each message is written
   */
  onSend(listener: () => void): void {
    this.sendListener = listener;
  }

  /**
   * Stop processing the stream and end it with an error status
   * @param status - gRPC status code
   * @param message - status message
   * @param err - optional underlying error to log
   */
  private fail(status: number, message: string, err?: unknown): void {
    if (err) useLog("ERROR", `gRPC stream: ${message}`, err);
    if (this.failed) return;
    this.failed = true;
    this.chunk = this.storage = null;
    this.end(status, message);
    // The response is over whatever the client does next: whoever feeds on this stream must stop
    this.onCancelHandler?.();
  }

  /**
   * Register handler for incoming messages
   * @param handler - callback invoked with each deserialized request message
   * @returns this instance for chaining
   */
  onMessage(handler: (message: RequestType, size: number) => void | Promise<void>): this {
    this.onMessageHandler = handler;
    return this;
  }

  /**
   * Register handler for stream end (client finished sending)
   * @param handler - callback invoked when the client closes the send side of the stream
   * @returns this instance for chaining
   */
  onEnd(handler: () => void): this {
    this.onEndHandler = handler;
    return this;
  }

  /**
   * Register handler for stream cancellation (client disconnected)
   * @param handler - callback invoked when the underlying connection is closed by the client
   * @returns this instance for chaining
   */
  onCancel(handler: () => void): this {
    this.onCancelHandler = handler;
    return this;
  }

  /**
   * Send a response message with gRPC framing.
   * @param message - the response message to serialize and send
   * @returns false when the response buffer is full (wait for "drain")
   */
  send(message: ResponseType): boolean {
    this.sendListener?.();
    const responseBuffer = this.definition.responseSerialize(message);
    const frame = Buffer.alloc(5 + responseBuffer.length);
    frame.writeUInt8(0, 0); // Not compressed
    frame.writeUInt32BE(responseBuffer.length, 1);
    responseBuffer.copy(frame, 5);
    return (this.response as Writable).write(frame) !== false;
  }

  /**
   * End the response with gRPC status trailers.
   * @param status - gRPC status code (0 = OK)
   * @param message - optional status message included in grpc-message trailer
   * @returns void
   */
  end(status: number = 0, message?: string): void {
    try {
      this.statusListener?.(status);
    } catch {
      // an observer never breaks the response
    }
    const trailers: Record<string, string> = { "grpc-status": String(status) };
    if (message) {
      trailers["grpc-message"] = encodeStatusMessage(message);
    }
    if (this.response.headersSent === false) {
      // Trailers-Only response: nothing was sent, the status goes in the headers
      for (const [name, value] of Object.entries(trailers)) this.response.setHeader(name, value);
      this.response.end();
      return;
    }
    (this.response as any).addTrailers?.(trailers);
    this.response.end();
  }

  /**
   * Send a single unary response and close the stream.
   * @param message - the response message to serialize and send before closing
   * @returns void
   */
  sendUnary(message: ResponseType): void {
    this.send(message);
    this.end(0);
  }

  /**
   * Send an error response and close the stream.
   * @param status - gRPC status code indicating the error type
   * @param message - human-readable error message included in grpc-message trailer
   * @returns void
   */
  sendError(status: number, message: string): void {
    this.end(status, message);
  }
}

/** gRPC status codes */
export const GrpcStatus = {
  OK: 0,
  CANCELLED: 1,
  UNKNOWN: 2,
  INVALID_ARGUMENT: 3,
  DEADLINE_EXCEEDED: 4,
  NOT_FOUND: 5,
  ALREADY_EXISTS: 6,
  PERMISSION_DENIED: 7,
  RESOURCE_EXHAUSTED: 8,
  FAILED_PRECONDITION: 9,
  ABORTED: 10,
  OUT_OF_RANGE: 11,
  UNIMPLEMENTED: 12,
  INTERNAL: 13,
  UNAVAILABLE: 14,
  DATA_LOSS: 15,
  UNAUTHENTICATED: 16
} as const;

/**
 * Query operation type definition
 */
export type QueryOperation = "query" | "iterate" | "aggregate" | "count" | "deleteMany" | "updateMany";

/**
 * Query execution info interface
 */
export interface QueryExecutionInfo {
  /**
   * Operation
   */
  operation: QueryOperation;
  /** Model identifier (useModelId) */
  model: string;
  /** Bound WebdaQL string (or JSON aggregation spec) */
  query: string;
  /** Wall-clock duration in ms */
  duration: number;
  /** Results returned (query / iterate page), rows counted (count) or rows affected (bulk) */
  count?: number;
  /** True when a continuationToken was returned */
  paginated?: boolean;
  /** Set when the backend threw */
  error?: Error;
}

/**
 * Query monitor options interface
 */
export interface QueryMonitorOptions {
  /** Called after every monitored operation, success or failure */
  onQuery?: (info: QueryExecutionInfo) => void;
  /** Reports a record replaced by the repository */
  warn?: (message: string) => void;
}

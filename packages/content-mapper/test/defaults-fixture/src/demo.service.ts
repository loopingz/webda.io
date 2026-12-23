import { Service, ServiceParameters } from "../core/index.js";

/** Parameters shared by the demo services. */
export class BaseParameters extends ServiceParameters {
  /**
   * Declared on the base class
   * @default 30000
   */
  keepAlive?: number;
}

/** Every way a default can be written. */
export class DemoParameters extends BaseParameters {
  /**
   * @default true
   */
  enabled?: boolean;
  /**
   * An explicit false is a value
   * @default false
   */
  disabled?: boolean;
  /** No tag: neither schema nor runtime gets a synthesized false */
  untagged?: boolean;
  /**
   * @default 3
   */
  retries?: number;
  /**
   * A quoted string is a value
   * @default "us-east-1"
   */
  region?: string;
  /**
   * Unquoted text is a description
   * @default the unit name
   */
  name?: string;
  /**
   * Unquoted, but one of the values
   * @default warn
   */
  level?: "allow" | "warn" | "deny";
  /**
   * Not one of the values
   * @default "never"
   */
  mode?: "always" | "sometimes";
  /**
   * @default ["*"]
   */
  expose?: string[];
  /**
   * @default {"interval": 50, "type": "exponential"}
   */
  delayer?: { interval: number; type: string };
  /**
   * A reference is not checked
   * @default {"sampling": 0.01}
   */
  exporter?: Exporter;
  /**
   * A template is resolved elsewhere
   * @default "dist/${package.version}.zip"
   */
  zipPath?: string;
  /**
   * Wrong type: a description
   * @default "10 MB"
   */
  maxSize?: number;
  /**
   * @default 2.5
   */
  ratio?: number;
  /**
   * Computed from a sibling parameter
   * @default 2*${keepAlive}
   */
  ttl: number;
  /**
   * Interpolated string from a sibling parameter
   * @default "./${region}"
   */
  folder?: string;
  /**
   * Free-text description (not a literal or template)
   * @default twice keepAlive
   */
  proseComputed?: number;
  /**
   * JSON followed by an explanation is a description
   * @default {}
   *
   * Use templates to read them from the environment
   */
  credentials?: Record<string, string>;
  /**
   * Setter declared before getter: input schema reads the setter parameter type
   * @default "10M"
   */
  set sizeLimit(value: number | string) {
    void value;
  }
  get sizeLimit(): number {
    return 0;
  }
  /** Initialized fields keep their initializer */
  port: number = 8080;
}

/** A referenced type. */
export interface Exporter {
  sampling: number;
}

/**
 * Service with defaults
 * @WebdaModda
 */
export class Demo extends Service<DemoParameters> {}

/**
 * Service without any literal default
 * @WebdaModda
 */
export class Plain extends Service<ServiceParameters> {}

/**
 * Service still defining the method nothing calls
 * @WebdaModda
 */
export class Legacy extends Service<DemoParameters> {
  loadParameters(params: any): DemoParameters {
    return new DemoParameters().load(params);
  }
}

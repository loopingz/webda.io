/**
 * A utility class that validates strings against one or more regular expressions,
 * each of them matched against the whole string.
 */
export class RegExpValidator {
  /**
   * Validators
   */
  protected validators: RegExp[];

  /**
   * Create a new RegExpValidator instance
   * @param info - One or more regex pattern strings to validate against.
   */
  constructor(info: string | string[]) {
    info = Array.isArray(info) ? info : [info];
    this.validators = info.map(i => RegExpValidator.getRegExp(i));
  }

  /**
   * Compile a pattern that must match the whole value, each of its alternatives too: `a|b` accepts `a` and `b` only.
   *
   * @param reg - The regex pattern string, with or without its own `^` and `$`.
   * @returns A `RegExp` anchored at both start and end.
   */
  static getRegExp(reg: string): RegExp {
    return new RegExp(`^(?:${reg})$`);
  }

  /**
   * Test whether a value matches at least one of the registered patterns.
   *
   * @param value - The string to validate.
   * @returns `true` if the value matches any pattern; otherwise `false`.
   */
  validate(value: string) {
    return this.validators.some(p => p.test(value));
  }
}
/**
 * Standardized way to allow string/regex validation within configuration
 *
 * If url is prefixed with `regex:` it is considered a regex
 *
 * @example
 * ```typescript
 * class MyServiceParameters extends ServiceParameters {
 *    urls: string[];
 * }
 *
 * class MyService extends Service<MyServiceParameters> {
 *    resolve() {
 *      super.resolve();
 *      this.urlsValidator = new RegExpStringValidator(this.parameters.urls);
 *      return this;
 *    }
 * }
 * ```
 */
export class RegExpStringValidator extends RegExpValidator {
  /**
   * String validators
   */
  stringValidators: string[];

  /**
   * Create a new RegExpStringValidator instance
   * @param info - One or more values. Entries prefixed with `regex:` are treated as regex
   *   patterns (with the prefix stripped); all others are treated as exact-match strings.
   */
  constructor(info: string | string[]) {
    info = Array.isArray(info) ? info : [info];
    super(info.filter(i => i.startsWith("regex:")).map(i => i.substring(6)));
    this.stringValidators = info.filter(i => !i.startsWith("regex:"));
  }

  /**
   * Test whether a value exactly matches one of the plain strings or any of the regex patterns.
   *
   * @param value - The string to validate.
   * @returns `true` if the value matches an exact string or any regex pattern; otherwise `false`.
   */
  validate(value: string) {
    return this.stringValidators.find(p => p === value) !== undefined || super.validate(value);
  }
}

/** Stand-in for the `@webda/core` parameters base. */
export class ServiceParameters {
  /**
   * Type of the service
   */
  type: string;

  /**
   * Load raw configuration into this instance.
   * @param data - raw configuration
   * @returns this
   */
  load(data: any): this {
    Object.assign(this, data);
    return this;
  }
}

/** Stand-in for the `@webda/core` service base. */
export class Service<T extends ServiceParameters = ServiceParameters> {
  parameters!: T;
}

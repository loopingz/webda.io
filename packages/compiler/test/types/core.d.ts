/**
 * Minimal Webda 4 typings for the coreHooks fixture
 */
declare module "@webda/core" {
  export class OperationContext {
    getInput(): Promise<any>;
  }
  export class Service {
    getName(): string;
  }
}

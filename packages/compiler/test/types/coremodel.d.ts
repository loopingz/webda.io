/**
 * Minimal Webda 4 typings for the modelStore fixture
 */
declare module "@webda/core" {
  export class CoreModel {
    uuid: string;
    static query(query: string): Promise<{ results: any[] }>;
    static iterate(query: string): AsyncGenerator<any>;
  }
}

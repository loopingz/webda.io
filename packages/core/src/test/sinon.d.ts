declare module "sinon" {
  export interface SinonSpyCall<TArgs extends any[] = any[], TReturnValue = any> {
    args: TArgs;
    returnValue: TReturnValue;
    exception: any;
    thisValue: any;
    calledWith(...args: any[]): boolean;
    calledWithExactly(...args: any[]): boolean;
    calledWithMatch(...args: any[]): boolean;
    returned(value: any): boolean;
    threw(type?: any): boolean;
  }

  export interface SinonSpy<TArgs extends any[] = any[], TReturnValue = any> {
    (...args: TArgs): TReturnValue;
    callCount: number;
    called: boolean;
    notCalled: boolean;
    calledOnce: boolean;
    calledTwice: boolean;
    calledThrice: boolean;
    firstCall: SinonSpyCall<TArgs, TReturnValue>;
    secondCall: SinonSpyCall<TArgs, TReturnValue>;
    thirdCall: SinonSpyCall<TArgs, TReturnValue>;
    lastCall: SinonSpyCall<TArgs, TReturnValue>;
    args: TArgs[];
    returnValues: TReturnValue[];
    exceptions: any[];
    thisValues: any[];
    getCall(n: number): SinonSpyCall<TArgs, TReturnValue>;
    getCalls(): SinonSpyCall<TArgs, TReturnValue>[];
    calledWith(...args: any[]): boolean;
    calledWithExactly(...args: any[]): boolean;
    calledWithMatch(...args: any[]): boolean;
    neverCalledWith(...args: any[]): boolean;
    returned(value: any): boolean;
    threw(type?: any): boolean;
    resetHistory(): void;
    restore(): void;
    withArgs(...args: any[]): SinonSpy<TArgs, TReturnValue>;
  }

  export interface SinonStub<TArgs extends any[] = any[], TReturnValue = any> extends SinonSpy<TArgs, TReturnValue> {
    returns(obj: any): SinonStub<TArgs, TReturnValue>;
    returnsArg(index: number): SinonStub<TArgs, TReturnValue>;
    returnsThis(): SinonStub<TArgs, TReturnValue>;
    resolves(value?: any): SinonStub<TArgs, TReturnValue>;
    resolvesArg(index: number): SinonStub<TArgs, TReturnValue>;
    resolvesThis(): SinonStub<TArgs, TReturnValue>;
    rejects(error?: any): SinonStub<TArgs, TReturnValue>;
    throws(type?: any): SinonStub<TArgs, TReturnValue>;
    throwsArg(index: number): SinonStub<TArgs, TReturnValue>;
    callsFake(func: (...args: any[]) => any): SinonStub<TArgs, TReturnValue>;
    callsArg(index: number): SinonStub<TArgs, TReturnValue>;
    callsArgWith(index: number, ...args: any[]): SinonStub<TArgs, TReturnValue>;
    callThrough(): SinonStub<TArgs, TReturnValue>;
    get(func: () => any): SinonStub<TArgs, TReturnValue>;
    set(func: (v: any) => void): SinonStub<TArgs, TReturnValue>;
    value(val: any): SinonStub<TArgs, TReturnValue>;
    reset(): void;
    resetBehavior(): void;
    onCall(n: number): SinonStub<TArgs, TReturnValue>;
    onFirstCall(): SinonStub<TArgs, TReturnValue>;
    onSecondCall(): SinonStub<TArgs, TReturnValue>;
    onThirdCall(): SinonStub<TArgs, TReturnValue>;
    withArgs(...args: any[]): SinonStub<TArgs, TReturnValue>;
  }

  export function stub(): SinonStub;
  export function stub<T>(obj: T): SinonStub;
  export function stub<T, K extends keyof T>(
    obj: T,
    method: K
  ): T[K] extends (...args: infer TArgs) => infer TReturnValue ? SinonStub<TArgs, TReturnValue> : SinonStub;

  export function spy(): SinonSpy;
  export function spy(func: (...args: any[]) => any): SinonSpy;
  export function spy<T, K extends keyof T>(obj: T, method: K): SinonSpy;

  export function restore(): void;
  export function useFakeTimers(config?: any): any;
  export function createSandbox(config?: any): any;
  export const match: any;

  const sinon: {
    stub: typeof stub;
    spy: typeof spy;
    restore: typeof restore;
    useFakeTimers: typeof useFakeTimers;
    createSandbox: typeof createSandbox;
    match: typeof match;
  };
  export default sinon;
}

/** Stand-ins: the compiler reads decorators by name. */
export const Restrict: any = Object.assign((..._args: any[]) => {}, { replace: (..._args: any[]) => {} });
/** @param _args - unused */
export const Action: any = (..._args: any[]) => {};
export function Command(..._args: any[]): any {
  return () => {};
}

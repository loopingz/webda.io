import { escapeControlCharacters } from "@webda/workout";

/**
 * Get a terminal that prints text and nothing else
 *
 * What the panels show comes from the application, so from its clients: its control characters are written visibly, and
 * terminal-kit does not read its own markup (`^r`, `%s`) in it. Styles and cursor moves work as usual.
 *
 * @param term - the terminal, or a part of it such as `term.bold`
 * @param owner - the object it was read from
 * @returns the same, safe to print with
 */
export function safeTerminal(term: any, owner?: any): any {
  return new Proxy(term, {
    /**
     * Read a style or a method
     * @param target - the terminal
     * @param key - the name
     * @returns the value, wrapped if it can print
     */
    get(target, key) {
      const value = target[key];
      return typeof value === "function" ? safeTerminal(value, target) : value;
    },
    /**
     * Print a text, or run a command
     * @param target - the function of the terminal
     * @param _self - the wrapper it was read from
     * @param args - its arguments
     * @returns what the function returns, wrapped if it can print: calls can be chained
     */
    apply(target, _self, args) {
      let result: any;
      if (typeof args[0] !== "string") {
        result = Reflect.apply(target, owner, args);
      } else {
        const text = escapeControlCharacters(args[0]);
        result = typeof target.noFormat === "function" ? target.noFormat(text) : Reflect.apply(target, owner, [text]);
      }
      return typeof result === "function" ? safeTerminal(result) : result;
    }
  });
}

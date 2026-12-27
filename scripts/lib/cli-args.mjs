import { parseArgs } from "node:util";

/**
 * Parse the command line of a script. An argument the script does not know, an
 * option without its value and an empty value (an unset shell variable) stop
 * it: passed over, they would leave the default store or no limit in place.
 * A value that starts with "-" has to be written as `--name=-value`.
 * @param {string[]} argv arguments after the script name
 * @param {Record<string, {type: "string"|"boolean", multiple?: boolean, short?: string}>} options as in `util.parseArgs`
 * @param {{positionals?: number}} [limits] how many arguments without an option name are allowed, by default none
 * @returns {{values: Record<string, any>, positionals: string[]}}
 */
export function parseScriptArgs(argv, options, { positionals: allowed = 0 } = {}) {
  const { values, positionals, tokens } = parseArgs({ args: argv, options, strict: false, allowPositionals: true, tokens: true });
  let left = allowed;
  for (const { kind, name, rawName, value, inlineValue } of tokens) {
    if (kind === "option-terminator") continue;
    const known = kind === "positional" ? value !== "" && left-- > 0
      : Object.hasOwn(options, name) && (options[name].type === "boolean" ? value === undefined
        : Boolean(value) && (inlineValue || !value.startsWith("-")));
    if (!known) throw new Error(`unknown or incomplete argument: ${rawName ?? (value || `""`)}`);
  }
  return { values: { ...values }, positionals };
}

/**
 * A whole number from 1 on, or undefined when the option is not given.
 * @param {string|undefined} value
 * @param {string} flag for the message
 * @returns {number|undefined}
 */
export function positiveInteger(value, flag) {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value) || Number(value) < 1 || !Number.isSafeInteger(Number(value))) throw new Error(`${flag} needs a whole number from 1 on`);
  return Number(value);
}

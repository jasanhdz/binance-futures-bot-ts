/** Small argument helpers shared by the research command-line entry points. */

export function wantsHelp(argv: readonly string[]): boolean {
  return argv.includes('--help') || argv.includes('-h');
}

export function printHelp(text: string): void {
  process.stdout.write(`${text.trim()}\n`);
}

/** Value of `--name <value>` or `--name=<value>`, if present. */
export function optionValue(argv: readonly string[], name: string): string | undefined {
  const inline = argv.find((arg) => arg.startsWith(`${name}=`));
  if (inline) return inline.slice(name.length + 1);
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

/** Arguments that are neither options nor option values. */
export function positionalArgs(
  argv: readonly string[],
  optionsWithValues: readonly string[] = [],
): string[] {
  const result: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (optionsWithValues.includes(arg)) {
      index += 1;
      continue;
    }
    if (arg.startsWith('-')) continue;
    result.push(arg);
  }
  return result;
}

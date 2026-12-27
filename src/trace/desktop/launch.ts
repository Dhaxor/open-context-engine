// Only operator-supplied startup arguments may set prices and checks.
// Ignore Electron switches and never interpret a protocol URL as options.
const flags = {
  "--workspace": "workspace",
  "--check": "check",
  "--rates": "rates",
  "--daily-usd": "dailyUsd",
  "--reserve-usd": "reserveUsd",
  "--reserve-models": "reserveModels",
  "--tool-rates": "toolRates",
} as const;

type Launch = { check: string[] } & Partial<
  Record<Exclude<(typeof flags)[keyof typeof flags], "check">, string>
>;

export function desktopLaunch(argv: readonly string[]): Launch {
  const options: Launch = { check: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") break;
    const equals = arg.indexOf("=");
    const flag = equals < 0 ? arg : arg.slice(0, equals);
    if (!Object.hasOwn(flags, flag)) continue;
    const name = flags[flag as keyof typeof flags];
    const value = equals < 0 ? argv[++i] : arg.slice(equals + 1);
    if (!value?.trim() || value.startsWith("--")) throw Error("Provide a value for " + flag + ".");
    if (name === "check") options.check.push(value);
    else {
      if (options[name] !== undefined) throw Error("Use " + flag + " only once.");
      options[name] = value;
    }
  }
  return options;
}

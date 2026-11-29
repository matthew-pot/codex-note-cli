// Shared helpers for the unit tests.
export function rng(seed: number) {
  let s = seed >>> 0 || 1;
  const next = () => {
    // xorshift32
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 0x100000000;
  };
  return {
    next,
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)],
    chance: (p: number) => next() < p,
  };
}
export type Rng = ReturnType<typeof rng>;

// eslint-disable-next-line @typescript-eslint/no-var-requires
export const oracle: any = require("../oracle/cncli-0.5.1.cjs");

/** Translate a Codex Note CLI note into the equivalent Claude Note CLI note (same line count). */
export function toNcli(lines: readonly string[]): string[] {
  return lines.map((l) =>
    l
      .replace(/cxcli:turn=(\d+) state=(\w+) tid=(\S+) hash=(\S+)/, "ncli:turn=$1 state=$2 uid=- aid=$3 hash=$4")
      .replace(/cxcli/g, "ncli"),
  );
}

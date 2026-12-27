import { getTokenDivisibility } from "../mcp/known-pools.js";

// ─── Exact decimal helpers ────────────────────────────────────────────────────
// Radix decimals have up to 18 fractional digits; JavaScript numbers keep about 16 significant
// digits and print small values as "5e-7", which is not a valid manifest Decimal. Amounts are
// therefore handled as integers (BigInt) scaled by 10^18.

const SCALE = 18;
const ONE = 10n ** BigInt(SCALE);

/** Parses a non-negative amount into units of 10^-18. Extra fractional digits are cut. */
export function toUnits(amount: string | number): bigint {
  let text = String(amount).trim();
  if (/^\d+(\.\d*)?e[+-]?\d+$/i.test(text)) text = Number(text).toFixed(SCALE);
  if (!/^\d+(\.\d*)?$/.test(text)) throw new Error(`Invalid amount: "${amount}"`);
  const [int, frac = ""] = text.split(".");
  return BigInt(int) * ONE + BigInt(frac.slice(0, SCALE).padEnd(SCALE, "0"));
}

/** Plain decimal text (never exponent notation) of an amount in units of 10^-18. */
export function fromUnits(units: bigint): string {
  const frac = (units % ONE).toString().padStart(SCALE, "0").replace(/0+$/, "");
  return (units / ONE).toString() + (frac ? `.${frac}` : "");
}

/** Smallest step of a token, in units of 10^-18. */
export function unitStep(divisibility: number): bigint {
  return 10n ** BigInt(SCALE - divisibility);
}

/** Amount rounded down to the divisibility of the token (8 if the token is unknown). */
export function safeDecimal(amount: string | number, tokenAddress: string): string {
  const step = unitStep(getTokenDivisibility(tokenAddress));
  return fromUnits((toUnits(amount) / step) * step);
}

/** Amount rounded up to the divisibility of the token (8 if the token is unknown). */
export function safeDecimalCeil(amount: string | number, tokenAddress: string): string {
  const step = unitStep(getTokenDivisibility(tokenAddress));
  return fromUnits(((toUnits(amount) + step - 1n) / step) * step);
}

/**
 * What reaches the worktop after `transfer_liquidity`: the vault keeps the 0.2 % dev fee of
 * PolicyVault v3. Rounded down, so it never exceeds the real amount. The 1 XRD package royalty is
 * part of the transaction fee and is not taken from the transferred tokens.
 */
export function amountAfterDevFee(amount: string | number, divisibility: number): bigint {
  const step = unitStep(divisibility);
  return ((toUnits(amount) * 998n) / 1000n / step) * step;
}

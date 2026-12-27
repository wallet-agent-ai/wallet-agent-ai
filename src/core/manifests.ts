// ─── Shared manifest pieces for PolicyVault v3 ────────────────────────────────
//
// Every agent transaction starts the same way, and the v3 contract is strict about it:
//   1. Lock a fee from the agent (notarizer) account. This repays the system fee loan, which must
//      happen before any component method can lock fees.
//   2. Create a proof of the agent badge (AWB) and pop it into the named proof "agent_proof".
//   3. Optionally lock part of the fee from the vault: `lock_fee(amount, proof)` needs its own
//      proof, so it gets a clone of "agent_proof". The vault counts the full amount locked against
//      its daily fee cap (not what is actually spent), so keep it small.
//
// Every vault method that moves value takes a Proof as its LAST argument and consumes it.
// Use `vaultProof(name)` to clone "agent_proof" before each such call, so one manifest can make
// several vault calls (two transfer_liquidity, several NFT claims, ...).

// Only the fee actually consumed is charged; the rest of a lock is returned. 8 + 2 = 10 XRD covers
// heavy routes (AGGR swaps with several hops cost ~6 XRD including royalties).
export const DEFAULT_NOTARIZER_FEE_LOCK = "8";
export const DEFAULT_VAULT_FEE_LOCK = "2";
/** Upper bound enforced by the contract for one vault lock_fee call. */
export const MAX_VAULT_FEE_LOCK = 10;

export interface AgentManifestContext {
  vaultAddress: string;
  notarizerAddress: string;
  badgeResourceAddress: string;
  badgeLocalId: string;
  /** XRD locked from the agent account. Default "8" (only what is consumed is charged). */
  notarizerFeeLock?: string;
  /** XRD locked from the vault (counts against the vault's daily fee cap). "0" = none. Default "2". */
  vaultFeeLock?: string;
}

/** Marker lines around the vault fee lock, so it can be removed for a retry without it. */
const VAULT_FEE_BEGIN = "# vault-fee-lock:begin";
const VAULT_FEE_END = "# vault-fee-lock:end";

function assertDecimal(value: string, label: string): void {
  if (!/^\d+(\.\d+)?$/.test(value)) {
    throw new Error(`[manifests] ${label} must be a non-negative decimal string, got "${value}"`);
  }
}

/** Lock fee(s) + agent badge proof. Leaves the named proof "agent_proof" ready for `vaultProof`. */
export function agentPreamble(ctx: AgentManifestContext): string {
  const notarizerFee = ctx.notarizerFeeLock ?? DEFAULT_NOTARIZER_FEE_LOCK;
  const vaultFee = ctx.vaultFeeLock ?? DEFAULT_VAULT_FEE_LOCK;
  assertDecimal(notarizerFee, "notarizerFeeLock");
  assertDecimal(vaultFee, "vaultFeeLock");
  if (parseFloat(vaultFee) > MAX_VAULT_FEE_LOCK) {
    throw new Error(`[manifests] vaultFeeLock ${vaultFee} exceeds the contract maximum of ${MAX_VAULT_FEE_LOCK} XRD`);
  }
  // Adapters build manifests with AGENT_* placeholders that the MCP tools replace later.
  const isPlaceholder = (v: string) => /^AGENT_[A-Z_]+$/.test(v);
  manifestAddress(ctx.vaultAddress, "vaultAddress");
  manifestAddress(ctx.notarizerAddress, "notarizerAddress");
  if (!isPlaceholder(ctx.badgeResourceAddress)) manifestAddress(ctx.badgeResourceAddress, "badgeResourceAddress");
  if (!isPlaceholder(ctx.badgeLocalId)) manifestLocalId(ctx.badgeLocalId);

  const vaultFeeBlock =
    parseFloat(vaultFee) > 0
      ? `
${VAULT_FEE_BEGIN}
CLONE_PROOF
    Proof("agent_proof")
    Proof("fee_proof")
;
CALL_METHOD
    Address("${ctx.vaultAddress}")
    "lock_fee"
    Decimal("${vaultFee}")
    Proof("fee_proof")
;
${VAULT_FEE_END}`
      : "";

  return `CALL_METHOD
    Address("${ctx.notarizerAddress}")
    "lock_fee"
    Decimal("${notarizerFee}")
;
CALL_METHOD
    Address("${ctx.notarizerAddress}")
    "create_proof_of_non_fungibles"
    Address("${ctx.badgeResourceAddress}")
    Array<NonFungibleLocalId>(NonFungibleLocalId("${ctx.badgeLocalId}"))
;
POP_FROM_AUTH_ZONE
    Proof("agent_proof")
;${vaultFeeBlock}`;
}

/** Clones "agent_proof" into `name`, to be passed as the last argument of one vault call. */
export function vaultProof(name: string): string {
  return `CLONE_PROOF
    Proof("agent_proof")
    Proof("${name}")
;`;
}

/**
 * Removes the vault fee lock from a manifest built with `agentPreamble` and raises the agent
 * account lock instead. Used to retry when the vault's daily fee cap is exhausted.
 * Returns null if the manifest has no vault fee lock.
 */
export function withoutVaultFeeLock(manifest: string, notarizerAddress: string, newNotarizerFee: string): string | null {
  const begin = manifest.indexOf(VAULT_FEE_BEGIN);
  const end = manifest.indexOf(VAULT_FEE_END);
  if (begin < 0 || end < 0) return null;
  assertDecimal(newNotarizerFee, "newNotarizerFee");
  const stripped = manifest.slice(0, begin) + manifest.slice(end + VAULT_FEE_END.length);
  const escaped = notarizerAddress.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const feeLine = new RegExp(`(Address\\("${escaped}"\\)\\s*"lock_fee"\\s*Decimal\\(")[^"]*("\\))`);
  return stripped.replace(feeLine, `$1${newNotarizerFee}$2`);
}

// ─── Safe values for manifest text ────────────────────────────────────────────
// Reasons and names can come from an LLM or a user: never paste them raw into a manifest.

/** A manifest string literal, quotes included. The manifest lexer accepts JSON escapes. */
export function manifestString(value: string): string {
  return JSON.stringify(String(value));
}

/** Validates a Radix bech32m address (account_, component_, resource_, package_, ...) and returns it. */
export function manifestAddress(address: string, label = "address"): string {
  if (!/^[a-z]+(_[a-z0-9]+)*1[02-9ac-hj-np-z]{6,}$/.test(address)) {
    throw new Error(`[manifests] Invalid ${label}: "${address}"`);
  }
  return address;
}

/** A positive amount as a Decimal string (no exponent, at most 18 decimals). */
export function manifestDecimal(amount: number | string, label = "amount"): string {
  const n = typeof amount === "string" ? Number(amount) : amount;
  if (!Number.isFinite(n) || n <= 0) throw new Error(`[manifests] ${label} must be a positive number, got "${amount}"`);
  if (typeof amount === "string" && /^\d+(\.\d{1,18})?$/.test(amount)) return amount;
  let s = n.toString();
  if (/e/i.test(s)) s = n.toFixed(18);
  if (s.includes(".")) {
    const [i, d] = s.split(".");
    s = `${i}.${d.slice(0, 18)}`.replace(/\.?0+$/, "");
  }
  return s;
}

/** A NonFungibleLocalId literal value such as #1#, <name>, {...} or [hex]. */
export function manifestLocalId(id: string): string {
  if (!/^(#\d+#|<[A-Za-z0-9_]{1,64}>|\[[0-9a-fA-F]{2,128}\]|\{[0-9a-fA-F-]{36,}\})$/.test(id)) {
    throw new Error(`[manifests] Invalid NonFungibleLocalId: "${id}"`);
  }
  return id;
}

/**
 * True if a transaction failed because the vault could not lock its part of the fee: daily fee
 * cap reached, or not enough XRD in the vault for the lock. Retrying without the vault fee lock
 * (the agent account pays) is safe in both cases.
 */
export function isVaultFeeCapError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return (
    msg.includes("Daily fee cap exceeded") ||
    msg.includes("Insufficient XRD for fees") ||
    msg.includes("No XRD vault for fees")
  );
}

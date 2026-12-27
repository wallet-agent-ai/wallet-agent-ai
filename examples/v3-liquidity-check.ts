/**
 * AgentWallet 3.x — liquidity check against mainnet.
 *
 * Uses the same tools as the agent (wallet_get_pool_ratio, wallet_add_liquidity,
 * wallet_remove_liquidity) but sends every manifest to the Gateway PREVIEW: nothing is signed, nothing
 * is submitted and no fee is paid. A transaction is only sent with --send, one pool at a time.
 *
 * You do not need to own any token. Inside the preview, and only there, the test vault is first
 * filled from one of the largest public holders of each token and its limits are raised. A preview is
 * a dry run on the Gateway: it never changes any balance.
 *
 * Reads .env.agent (NETWORK, COMPONENT_ADDRESS, NOTARIZER_ADDRESS, BADGE_RESOURCE_ADDRESS,
 * BADGE_LOCAL_ID, OWNER_BADGE_ADDRESS). The private key / keystore is only used with --send.
 *
 *   npx tsx examples/v3-liquidity-check.ts                               # Ociswap + DefiPlaza
 *   npx tsx examples/v3-liquidity-check.ts --protocol caviar_quantaswap  # another protocol
 *   npx tsx examples/v3-liquidity-check.ts --pool component_rdx1...      # one pool
 *
 * With --send the real balance of the vault is used:
 *   npx tsx examples/v3-liquidity-check.ts --pool component_rdx1... --amount 5 --send   # REAL add (XRD)
 *   npx tsx examples/v3-liquidity-check.ts --remove component_rdx1...                   # preview
 *   npx tsx examples/v3-liquidity-check.ts --remove component_rdx1... --send            # REAL removal
 */

import { config as loadEnv } from "dotenv";
import { AgentWallet } from "../src";
import { NETWORK_CONFIG } from "../src/network-config";
import { agentPreamble, isVaultFeeCapError, withoutVaultFeeLock } from "../src/core/manifests";
import { fetchEntities, fetchReserves } from "../src/mcp/adapters/liquidity/gateway";
import { safeDecimal } from "../src/tools/utils";
import { createLiquidityTools } from "../src/mcp/tools/liquidity";
import { KNOWN_POOLS_REGISTRY, getPool, resolveTokenSymbol, type KnownPool } from "../src/mcp/known-pools";

const args = process.argv.slice(2);
const has = (name: string) => args.includes(`--${name}`);
const value = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  const next = i >= 0 ? args[i + 1] : undefined;
  return next && !next.startsWith("--") ? next : undefined;
};

loadEnv({ path: value("env") ?? ".env.agent" });

const missing = ["COMPONENT_ADDRESS", "NOTARIZER_ADDRESS", "BADGE_RESOURCE_ADDRESS"].filter((k) => !process.env[k]);
if (missing.length) {
  console.error(`Missing in .env.agent: ${missing.join(", ")}`);
  process.exit(1);
}

const XRD = "resource_rdx1tknxxxxxxxxxradxrdxxxxxxxxx009923554798xxxxxxxxxradxrd";
const VAULT = process.env.COMPONENT_ADDRESS!;
const AGENT = process.env.NOTARIZER_ADDRESS!;
const BADGE = process.env.BADGE_RESOURCE_ADDRESS!;
const BADGE_ID = process.env.BADGE_LOCAL_ID ?? "#1#";
const network = (process.env.NETWORK ?? "mainnet") as keyof typeof NETWORK_CONFIG;
const networkConfig = NETWORK_CONFIG[network];
const OWNER_BADGE = process.env.OWNER_BADGE_ADDRESS;
const send = has("send");
const xrdAmount = value("amount") ?? "1000";

async function gateway(path: string, body: unknown, attempt = 1): Promise<any> {
  const res = await fetch(`${networkConfig.gatewayUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if ((res.status === 429 || res.status >= 502) && attempt < 5) {
    await new Promise((done) => setTimeout(done, 1500 * attempt));
    return gateway(path, body, attempt + 1);
  }
  const text = await res.text();
  if (!res.ok) throw new Error(`Gateway ${path} HTTP ${res.status}: ${text.slice(0, 400)}`);
  return JSON.parse(text);
}

async function preview(manifest: string): Promise<void> {
  const status = await gateway("/status/gateway-status", {});
  const epoch = status.ledger_state.epoch;
  const r = await gateway("/transaction/preview", {
    manifest,
    blobs_hex: [],
    start_epoch_inclusive: epoch,
    end_epoch_exclusive: epoch + 10,
    tip_percentage: 0,
    nonce: Math.floor(Math.random() * 0xffffffff),
    signer_public_keys: [],
    flags: { use_free_credit: true, assume_all_signature_proofs: true, skip_epoch_check: false },
  });
  if (r?.receipt?.status !== "Succeeded") {
    throw new Error(`PREVIEW ${r?.receipt?.status ?? "without receipt"}: ${r?.receipt?.error_message ?? JSON.stringify(r).slice(0, 400)}`);
  }
}

/** Balances of an account or of the vault, in the shape of AgentWallet.getBalance(). */
async function balanceOf(address: string) {
  const data = await gateway("/state/entity/details", {
    addresses: [address],
    aggregation_level: "Vault",
    opt_ins: { non_fungible_include_nfids: true },
  });
  const item = data.items[0];
  const resources = (item?.fungible_resources?.items ?? []).map((f: any) => {
    const exactAmount: string = f.vaults?.items?.[0]?.amount ?? "0";
    return { symbol: f.resource_address, resourceAddress: f.resource_address, amount: parseFloat(exactAmount), exactAmount };
  });
  const nfts = (item?.non_fungible_resources?.items ?? []).map((n: any) => ({
    resourceAddress: n.resource_address,
    ids: (n.vaults?.items ?? []).flatMap((v: any) => v.items ?? []),
  }));
  return { resources, nfts };
}

// ─── Simulated funds (preview only) ───────────────────────────────────────────

interface Need { token: string; amount: string }

const line = (...parts: string[]) => `CALL_METHOD\n    ${parts.join("\n    ")}\n;\n`;
const withdraw = (account: string, n: Need) =>
  line(`Address("${account}")`, `"withdraw"`, `Address("${n.token}")`, `Decimal("${n.amount}")`);

/** Accounts holding most of a resource, largest first. */
async function holders(resource: string): Promise<Array<{ address: string; amount: number }>> {
  const r = await gateway("/extensions/resource-holders/page", { resource_address: resource, limit_per_page: 100 });
  return (r.items ?? [])
    .map((h: any) => ({ address: String(h.holder_address), amount: parseFloat(h.amount ?? "0") }))
    .filter((h: any) => h.address.startsWith("account_"));
}

/** One account per token that a preview can withdraw from. Checked with a preview, then remembered. */
const sources = new Map<string, { address: string; amount: number }>();
async function sourceOf(n: Need): Promise<string> {
  const known = sources.get(n.token);
  if (known && known.amount >= parseFloat(n.amount)) return known.address;
  const candidates = (await holders(n.token)).filter((h) => h.amount >= parseFloat(n.amount)).slice(0, 20);
  for (const c of candidates) {
    try {
      await preview(withdraw(c.address, n) + line(`Address("${c.address}")`, `"deposit_batch"`, `Expression("ENTIRE_WORKTOP")`));
      sources.set(n.token, c);
      return c.address;
    } catch { /* this account needs something else to sign: try the next one */ }
  }
  throw new Error(`NOFUNDS no account holds ${n.amount} ${resolveTokenSymbol(n.token)} for the simulation`);
}

let ownerAccount: string | null = null;

/** Manifest that raises the limits of the tokens and fills the vault. Only ever used in a preview. */
async function setupManifest(needs: Need[]): Promise<string> {
  let text = "";
  if (ownerAccount) {
    text += line(`Address("${ownerAccount}")`, `"create_proof_of_amount"`, `Address("${OWNER_BADGE}")`, `Decimal("1")`);
    for (const n of needs) {
      text += line(`Address("${VAULT}")`, `"set_token_limit"`, `Address("${n.token}")`, `Decimal("1000000000000")`, `Decimal("1000000000000")`);
    }
    // Only the owner badge proof. DROP_AUTH_ZONE_PROOFS would also remove the simulated signatures.
    text += "DROP_AUTH_ZONE_REGULAR_PROOFS;\n";
  }
  for (const n of needs) text += withdraw(await sourceOf(n), n);
  return text + line(`Address("${VAULT}")`, `"deposit_any"`, `Expression("ENTIRE_WORKTOP")`);
}

/**
 * Puts the setup right after the fee locks and the agent badge proof. The engine refuses to lock a fee
 * from a vault already changed in the same transaction, so the vault can only be filled afterwards.
 */
function withSetup(manifest: string, setupText: string): string {
  if (!setupText) return manifest;
  const marker = "# vault-fee-lock:end";
  let at = manifest.indexOf(marker);
  if (at >= 0) at += marker.length;
  else {
    const pop = manifest.indexOf("POP_FROM_AUTH_ZONE");
    at = pop >= 0 ? manifest.indexOf(";", pop) + 1 : -1;
  }
  if (at <= 0) throw new Error("Unexpected manifest: the agent preamble was not found");
  return `${manifest.slice(0, at)}\n${setupText}${manifest.slice(at)}`;
}

let setup = "";
const previewWallet = {
  networkConfig,
  getBalance: () => balanceOf(VAULT),
  submitManifest: async (manifest: string) => {
    try {
      await preview(withSetup(manifest, setup));
    } catch (e) {
      // Same retry as AgentWallet: the agent account pays when the vault cannot lock its part
      const retry = isVaultFeeCapError(e) ? withoutVaultFeeLock(manifest, AGENT, "10") : null;
      if (!retry) throw e;
      await preview(withSetup(retry, setup));
    }
    return "preview-ok";
  },
};

const realWallet = () =>
  new AgentWallet({
    componentAddress: VAULT,
    notarizerAddress: AGENT,
    badgeResourceAddress: BADGE,
    badgeLocalId: BADGE_ID,
    notarizerPrivateKey: process.env.NOTARIZER_PRIVATE_KEY || undefined,
    network: network as any,
  });

const pair = (p: KnownPool) => `${resolveTokenSymbol(p.token0)}/${resolveTokenSymbol(p.token1)}`;

(async () => {
  const removePool = value("remove");
  const onePool = value("pool");
  if (send && !removePool && !onePool) throw new Error("--send needs --pool <component> or --remove <component>");

  const toolList = createLiquidityTools(VAULT, AGENT, BADGE, BADGE_ID, send ? realWallet() : previewWallet);
  const call = async (name: string, params: unknown) => JSON.parse(await toolList.find((t) => t.name === name)!.call(params));
  console.log(`Vault: ${VAULT}\nMode:  ${send ? "REAL TRANSACTION" : "preview (nothing is sent)"}\n`);

  if (removePool) {
    const r = await call("wallet_remove_liquidity", { protocol: getPool(removePool)?.protocol ?? "", poolAddress: removePool, tokenA: "", tokenB: "" });
    console.log(r.success ? `✔ ${r.message}` : `✖ ${r.error ?? r.message}`);
    process.exit(r.success ? 0 : 1);
  }

  const protocols = value("protocol") ? [value("protocol")!] : ["ociswap_precision", "ociswap", "defiPlaza"];
  const pools = onePool ? KNOWN_POOLS_REGISTRY.filter((p) => p.address === onePool) : KNOWN_POOLS_REGISTRY.filter((p) => protocols.includes(p.protocol));
  if (!pools.length) throw new Error("No pool of the SDK list matches");

  if (!send) {
    if (OWNER_BADGE) ownerAccount = (await holders(OWNER_BADGE))[0]?.address ?? null;
    console.log(ownerAccount ? "Limits: raised inside the simulation\n" : "Limits: the real ones of the vault (OWNER_BADGE_ADDRESS not found in .env.agent)\n");
  }

  // Check the simulation itself first. If this fails, the problem is this script, not the SDK.
  if (!send) {
    const probe: Need = { token: XRD, amount: "1" };
    try {
      const preamble = agentPreamble({ vaultAddress: VAULT, notarizerAddress: AGENT, badgeResourceAddress: BADGE, badgeLocalId: BADGE_ID });
      setup = await setupManifest([probe]);
      // Fee locks, setup, and one real agent call that takes the XRD out and puts it back
      await previewWallet.submitManifest(`${preamble}
CALL_METHOD
    Address("${VAULT}")
    "transfer_liquidity"
    Address("${VAULT}")
    Decimal("1")
    Address("${XRD}")
    "simulation check"
    Proof("agent_proof")
;
CALL_METHOD
    Address("${VAULT}")
    "deposit_any"
    Expression("ENTIRE_WORKTOP")
;`);
      console.log("Simulation check: OK\n");
    } catch (e) {
      console.error(`Simulation check FAILED, nothing else was tried:\n${e instanceof Error ? e.message : e}`);
      process.exit(2);
    }
  }

  // Tokens and amounts to try in each pool. DefiPlaza is tried from both sides, because each side
  // has its own pool and only one of them can need a co-token.
  const attempts = async (p: KnownPool): Promise<Need[]> => {
    if (send || p.protocol !== "defiPlaza") {
      return [{ token: [p.token0, p.token1].includes(XRD) ? XRD : p.token0, amount: xrdAmount }];
    }
    // Base / quote come from the pair itself: the order of the SDK list is not always the same.
    const [item] = await fetchEntities(networkConfig.gatewayUrl, [p.address]);
    const field = (name: string): string => item?.details?.state?.fields?.find((f: any) => f.field_name === name)?.value ?? "";
    const out: Need[] = [];
    for (const [token, pool] of [[field("base_address"), field("base_pool")], [field("quote_address"), field("quote_pool")]]) {
      if (!token || !pool) throw new Error(`Could not read the pair ${p.address}`);
      const reserve = (await fetchReserves(networkConfig.gatewayUrl, pool)).get(token) ?? 0;
      out.push({ token, amount: reserve > 0 ? safeDecimal((reserve / 1000).toFixed(18), token) : "0" });
    }
    return out;
  };

  const count = { ok: 0, failed: 0, empty: 0, noFunds: 0, limits: 0 };
  for (const p of pools) {
    let tries: Need[] = [];
    try {
      tries = await attempts(p);
    } catch (e) {
      count.failed++;
      console.log(`✖ ${p.protocol.padEnd(18)} ${pair(p).padEnd(16)} ${p.address}\n    ${e instanceof Error ? e.message : e}`);
    }
    for (const known of tries) {
      await new Promise((done) => setTimeout(done, 200)); // be gentle with the public Gateway
      const label = `${p.protocol.padEnd(18)} ${pair(p).padEnd(16)} with ${resolveTokenSymbol(known.token).padEnd(8)} ${p.address}`;
      if (!(parseFloat(known.amount) > 0)) { count.empty++; console.log(`– ${label}  this side of the pool is empty or almost empty`); continue; }

      const ratio = await call("wallet_get_pool_ratio", { poolAddress: p.address, protocol: p.protocol, knownTokenAddress: known.token, knownAmount: known.amount });
      if (!ratio.success) {
        if (/no liquidity/.test(ratio.error)) { count.empty++; console.log(`– ${label}  no liquidity`); }
        else { count.failed++; console.log(`✖ ${label}\n    ratio: ${ratio.error}`); }
        continue;
      }
      const needs: Need[] = [
        { token: ratio.tokenAAddress, amount: ratio.amountA },
        { token: ratio.tokenBAddress, amount: ratio.amountB },
      ].filter((n) => parseFloat(n.amount) > 0);

      let error = "";
      let txId = "";
      try {
        setup = send ? "" : await setupManifest(needs);
        const r = await call("wallet_add_liquidity", {
          protocol: p.protocol, poolAddress: p.address,
          tokenAAddress: ratio.tokenAAddress, amountA: ratio.amountA,
          tokenBAddress: ratio.tokenBAddress, amountB: ratio.amountB,
        });
        if (r.success) txId = r.txId; else error = r.error;
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
      }

      const amounts = needs.map((n) => `${n.amount} ${resolveTokenSymbol(n.token)}`).join(" + ");
      if (!error) { count.ok++; console.log(`✔ ${label}\n    ${amounts}${send ? `\n    TX ${txId}` : ""}`); }
      else if (error.startsWith("NOFUNDS")) { count.noFunds++; console.log(`– ${label}  ${error.slice(8)}`); }
      else if (!ownerAccount && /per.?transaction|daily cap|limit/i.test(error)) { count.limits++; console.log(`– ${label}  stopped by the vault limits: ${error.slice(0, 200)}`); }
      else { count.failed++; console.log(`✖ ${label}\n    ${amounts}\n    ${error}`); }
    }
  }
  console.log(`\n${count.ok} OK, ${count.failed} failed, ${count.empty} empty, ${count.noFunds} without funds to simulate, ${count.limits} stopped by limits`);
  process.exit(count.failed ? 1 : 0);
})().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});

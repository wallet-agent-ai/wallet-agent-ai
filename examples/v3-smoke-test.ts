/**
 * AgentWallet 3.x — smoke test against a real PolicyVault v3.
 *
 * Reads .env.agent (same variables as the agent: NETWORK, COMPONENT_ADDRESS, NOTARIZER_ADDRESS,
 * BADGE_RESOURCE_ADDRESS, BADGE_LOCAL_ID, optional NOTARIZER_PRIVATE_KEY — otherwise the keystore).
 *
 * Read-only by default. Each flag sends ONE real transaction:
 *   npx tsx examples/v3-smoke-test.ts
 *   npx tsx examples/v3-smoke-test.ts --transfer 1            # 1 XRD vault → agent account (whitelisted)
 *   npx tsx examples/v3-smoke-test.ts --request 1000          # owner approval request (above the limit)
 *   npx tsx examples/v3-smoke-test.ts --stake validator_rdx1... 5
 *   npx tsx examples/v3-smoke-test.ts --unstake validator_rdx1... all   # LSU → claim NFT into the vault
 *   npx tsx examples/v3-smoke-test.ts --claim validator_rdx1...         # after the unbonding period (~1 week)
 *   npx tsx examples/v3-smoke-test.ts --swap XRD HUSDC 5                # needs AGGR_ENDPOINT / AGGR_PARTNER_ID
 *   npx tsx examples/v3-smoke-test.ts --send HUSDC all account_rdx1...  # destination must be whitelisted
 *   npx tsx examples/v3-smoke-test.ts --env path/to/.env.agent
 */

import { config as loadEnv } from "dotenv";
import { AgentWallet } from "../src";

const args = process.argv.slice(2);
/** Values after --name up to the next --flag, or null if --name is absent. */
const flag = (name: string): string[] | null => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return null;
  const rest = args.slice(i + 1);
  const next = rest.findIndex((a) => a.startsWith("--"));
  return next < 0 ? rest : rest.slice(0, next);
};

loadEnv({ path: flag("env")?.[0] ?? ".env.agent" });

const required = ["COMPONENT_ADDRESS", "NOTARIZER_ADDRESS", "BADGE_RESOURCE_ADDRESS"];
const missing = required.filter((k) => !process.env[k]);
if (missing.length) {
  console.error(`Missing in .env.agent: ${missing.join(", ")}`);
  process.exit(1);
}

const wallet = new AgentWallet({
  componentAddress: process.env.COMPONENT_ADDRESS!,
  notarizerAddress: process.env.NOTARIZER_ADDRESS!,
  badgeResourceAddress: process.env.BADGE_RESOURCE_ADDRESS!,
  badgeLocalId: process.env.BADGE_LOCAL_ID ?? "#1#",
  notarizerPrivateKey: process.env.NOTARIZER_PRIVATE_KEY || undefined,
  network: (process.env.NETWORK as any) ?? "mainnet",
  ...(process.env.AGGR_ENDPOINT && process.env.AGGR_PARTNER_ID && {
    aggrConfig: {
      endpoint: process.env.AGGR_ENDPOINT,
      partnerId: process.env.AGGR_PARTNER_ID,
      timeoutMs: Number(process.env.AGGR_TIMEOUT_MS ?? 30000),
    },
  }),
});

const GATEWAY = (process.env.NETWORK ?? "mainnet") === "stokenet" ? "https://stokenet.radixdlt.com" : "https://mainnet.radixdlt.com";

/** Exact balance (string, full precision) of one fungible resource in the vault. */
async function exactVaultAmount(resource: string): Promise<string> {
  const res = await fetch(`${GATEWAY}/state/entity/page/fungible-vaults/`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ address: process.env.COMPONENT_ADDRESS, resource_address: resource }),
  });
  const items = (await res.json())?.items ?? [];
  return items[0]?.amount ?? "0";
}

/** LSU (pool_unit) and claim NFT (claim_nft) resources of a validator, from its metadata. */
async function validatorResources(validator: string): Promise<{ lsu: string; claimNft: string }> {
  const res = await fetch(`${GATEWAY}/state/entity/details`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ addresses: [validator], opt_ins: { explicit_metadata: ["pool_unit", "claim_nft"] } }),
  });
  const item = (await res.json())?.items?.[0];
  const meta = Object.fromEntries((item?.explicit_metadata?.items ?? []).map((m: any) => [m.key, m.value?.typed?.value]));
  const state = item?.details?.state ?? {};
  const lsu = meta.pool_unit ?? state.stake_unit_resource_address;
  const claimNft = meta.claim_nft ?? state.claim_token_resource_address;
  if (!lsu || !claimNft) throw new Error(`Could not read pool_unit / claim_nft of ${validator}`);
  return { lsu, claimNft };
}

async function step<T>(label: string, fn: () => Promise<T>): Promise<T | undefined> {
  try {
    const out = await fn();
    console.log(`✔ ${label}:`, typeof out === "string" ? out : JSON.stringify(out, null, 2));
    return out;
  } catch (e) {
    console.log(`✖ ${label}: ${e instanceof Error ? e.message : String(e)}`);
    return undefined;
  }
}

(async () => {
  console.log(`Vault: ${process.env.COMPONENT_ADDRESS}\nAgent: ${process.env.NOTARIZER_ADDRESS}\n`);

  // ── Read-only ────────────────────────────────────────────────────────────────
  await step("vault config (get_config)", () => wallet.getVaultConfig());
  await step("XRD limits (get_limits)", () => wallet.getLimits("XRD"));
  await step("tokens with own limits (get_token_limits)", () => wallet.getTokenLimits());
  await step("whitelist (get_whitelist)", () => wallet.getWhitelist());
  await step("pending action (get_pending_action)", () => wallet.getPendingAction());
  await step("balance", async () => (await wallet.getBalance()).balances);

  // ── Transactions (only with flags) ──────────────────────────────────────────
  const transfer = flag("transfer");
  if (transfer) {
    const amount = parseFloat(transfer[0] ?? "1");
    await step(`transfer ${amount} XRD → agent account`, async () =>
      wallet.transfer({ to: process.env.NOTARIZER_ADDRESS!, amount, asset: "XRD", reason: "v3 smoke test" }),
    );
    await step("XRD limits after transfer", () => wallet.getLimits("XRD"));
  }

  const request = flag("request");
  if (request) {
    const amount = parseFloat(request[0] ?? "1000");
    await step(`owner approval request ${amount} XRD → agent account`, () =>
      wallet.requestTransferApproval({ to: process.env.NOTARIZER_ADDRESS!, amount, asset: "XRD", reason: "v3 smoke test approval" }),
    );
    await step("pending action after request", () => wallet.getPendingAction());
  }

  const stake = flag("stake");
  if (stake) {
    const [validator, amountStr] = stake;
    if (!validator?.startsWith("validator_")) {
      console.log("✖ --stake needs: validator_rdx1... <amount>");
    } else {
      const { buildStakeManifest } = await import("../src/mcp/builders/staking");
      const cfg = wallet.agentConfig;
      const { manifest, description } = buildStakeManifest({
        validatorAddress: validator,
        amount: amountStr ?? "5",
        vaultAddress: cfg.vaultAddress,
        notarizerAddress: cfg.notarizerAddress,
        badgeResourceAddress: cfg.badgeResourceAddress,
        badgeLocalId: cfg.badgeLocalId,
      });
      await step(description, () => (wallet as any).submitManifest(manifest));
      await step("balance after stake", async () => (await wallet.getBalance()).balances);
    }
  }

  // --unstake validator_rdx1... <lsuAmount|all>
  const unstake = flag("unstake");
  if (unstake) {
    const [validator, amountArg] = unstake;
    if (!validator?.startsWith("validator_")) {
      console.log("✖ --unstake needs: validator_rdx1... <lsuAmount|all>");
    } else {
      const { lsu } = await validatorResources(validator);
      const held = await exactVaultAmount(lsu);
      // "all" unstakes exactly what the vault holds (full-precision string from the Gateway).
      const lsuAmount = !amountArg || amountArg === "all" ? held : amountArg;
      console.log(`LSU ${lsu} held by the vault: ${held}`);
      const { buildUnstakeManifest } = await import("../src/mcp/builders/staking");
      const cfg = wallet.agentConfig;
      const { manifest, description } = buildUnstakeManifest({
        validatorAddress: validator,
        lsuAmount,
        lsuResourceAddress: lsu,
        vaultAddress: cfg.vaultAddress,
        notarizerAddress: cfg.notarizerAddress,
        badgeResourceAddress: cfg.badgeResourceAddress,
        badgeLocalId: cfg.badgeLocalId,
      });
      await step(description, () => (wallet as any).submitManifest(manifest));
      await step("NFTs in the vault after unstake (claim NFT expected)", async () => (await wallet.getBalance()).nfts);
    }
  }

  // --claim validator_rdx1...   (claims every claim NFT of that validator held by the vault)
  const claim = flag("claim");
  if (claim) {
    const [validator] = claim;
    if (!validator?.startsWith("validator_")) {
      console.log("✖ --claim needs: validator_rdx1...");
    } else {
      const { claimNft } = await validatorResources(validator);
      const ids = (await wallet.getBalance()).nfts.filter((n) => n.resourceAddress === claimNft).flatMap((n) => n.ids);
      if (ids.length === 0) {
        console.log(`✖ The vault holds no claim NFT (${claimNft}) of this validator.`);
      } else {
        const { buildClaimManifest } = await import("../src/mcp/builders/staking");
        const cfg = wallet.agentConfig;
        const { manifest, description } = buildClaimManifest({
          validatorAddress: validator,
          claimNftResourceAddress: claimNft,
          claimNftIds: ids,
          vaultAddress: cfg.vaultAddress,
          notarizerAddress: cfg.notarizerAddress,
          badgeResourceAddress: cfg.badgeResourceAddress,
          badgeLocalId: cfg.badgeLocalId,
        });
        // Fails on-chain (nothing lost but the fee) if the unbonding period has not ended yet.
        await step(description, () => (wallet as any).submitManifest(manifest));
        await step("balance after claim", async () => (await wallet.getBalance()).balances);
      }
    }
  }

  // --swap XRD HUSDC 5   (needs AGGR_ENDPOINT and AGGR_PARTNER_ID in .env.agent)
  const swap = flag("swap");
  if (swap) {
    const [fromAsset, toAsset, amountArg] = swap;
    if (!fromAsset || !toAsset || !amountArg) {
      console.log("✖ --swap needs: <fromAsset> <toAsset> <amount>");
    } else {
      await step(`quote ${amountArg} ${fromAsset} → ${toAsset}`, () => wallet.getSwapQuote(fromAsset, toAsset, parseFloat(amountArg)));
      await step(`swap ${amountArg} ${fromAsset} → ${toAsset}`, () =>
        wallet.swap({ fromAsset, toAsset, amount: parseFloat(amountArg), maxSlippage: 1, reason: "v3 smoke test swap" }),
      );
      await step("balance after swap", async () => (await wallet.getBalance()).balances);
    }
  }

  // --send HUSDC 3 account_rdx1...   (the account must be in the vault whitelist)
  const send = flag("send");
  if (send) {
    const [asset, amountArg, to] = send;
    if (!asset || !amountArg || !to?.startsWith("account_")) {
      console.log("✖ --send needs: <asset> <amount|all> account_rdx1...");
    } else {
      const held = await exactVaultAmount(wallet.getAssetAddress(asset));
      // "all": the float can round above the real balance, so cut it to 6 decimals, rounding down.
      const amount = amountArg === "all" ? Math.floor(parseFloat(held) * 1e6) / 1e6 : parseFloat(amountArg);
      await step(`send ${amount} ${asset} → ${to}`, () => wallet.transfer({ to, amount, asset, reason: "v3 smoke test send" }));
      await step("balance after send", async () => (await wallet.getBalance()).balances);
    }
  }
})();

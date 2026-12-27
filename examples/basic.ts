/**
 * AgentWallet for Radix 3.x — basic usage.
 *
 * Owner setup (once): create a PolicyVault v3 at https://wallet-agent-ai.github.io/, fund it, and copy
 * the addresses into .env.agent:
 *   NETWORK=mainnet
 *   COMPONENT_ADDRESS=component_rdx1...        # the PolicyVault
 *   NOTARIZER_ADDRESS=account_rdx1...          # agent account created by `npx agent-wallet init`
 *   BADGE_RESOURCE_ADDRESS=resource_rdx1...    # agent badge (AWB)
 *   BADGE_LOCAL_ID="#1#"
 *   # NOTARIZER_PRIVATE_KEY=...                # optional: otherwise read from the keystore
 *   # AGGR_ENDPOINT=... / AGGR_PARTNER_ID=...  # optional: swaps and conditional orders
 *
 * Run: npx tsx examples/basic.ts
 */

import { config as loadEnv } from "dotenv";
import { AgentWallet, createAgentWalletTools } from "../src";

loadEnv({ path: ".env.agent" });

const { NETWORK, COMPONENT_ADDRESS, NOTARIZER_ADDRESS, BADGE_RESOURCE_ADDRESS, BADGE_LOCAL_ID, NOTARIZER_PRIVATE_KEY, AGGR_ENDPOINT, AGGR_PARTNER_ID } =
  process.env;

if (!COMPONENT_ADDRESS || !NOTARIZER_ADDRESS || !BADGE_RESOURCE_ADDRESS) {
  throw new Error("Missing COMPONENT_ADDRESS, NOTARIZER_ADDRESS or BADGE_RESOURCE_ADDRESS in .env.agent");
}

const wallet = new AgentWallet({
  componentAddress: COMPONENT_ADDRESS,
  notarizerAddress: NOTARIZER_ADDRESS,
  badgeResourceAddress: BADGE_RESOURCE_ADDRESS,
  badgeLocalId: BADGE_LOCAL_ID ?? "#1#",
  notarizerPrivateKey: NOTARIZER_PRIVATE_KEY || undefined,
  network: (NETWORK as any) ?? "mainnet",
  // Optional: fee locks per transaction (defaults "8" and "2"; only what is consumed is charged;
  // vaultFeeLock "0" = the vault never pays fees)
  // notarizerFeeLock: "8",
  // vaultFeeLock: "2",
  ...(AGGR_ENDPOINT && AGGR_PARTNER_ID && {
    aggrConfig: { endpoint: AGGR_ENDPOINT, partnerId: AGGR_PARTNER_ID, timeoutMs: 30000 },
  }),
});

// All tools for your agent framework (LangChain, AutoGen, CrewAI, OpenAI function calling...)
const tools = createAgentWalletTools(wallet);

(async () => {
  const balance = await wallet.getBalance();
  const xrd = await wallet.getLimits("XRD");
  console.log("✓ Vault balance:", balance.balances);
  console.log(`✓ XRD limits: ${xrd.maxPerTransaction} per operation, ${xrd.remainingToday} of ${xrd.dailyCap} left today`);
  console.log("✓ Tools ready for the agent:", tools.map((t) => t.name).join(", "));
})();

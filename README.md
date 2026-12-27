# AgentWallet for Radix

A programmable wallet designed for AI agents operating on the Radix network.
Secure, auditable, and easy to integrate with any agent framework.

---

## What is AgentWallet?

AgentWallet lets you give your AI agent the ability to handle payments and trading
on the Radix network — safely and autonomously — without giving it full control
over your funds.

The owner defines the rules. The agent operates within them. On-chain, always.

> **v3.0 — new PolicyVault.** SDK 3.x works only with vaults created from the PolicyVault v3 package
> (`package_rdx1pkt2x4g5897tvnr2z8ruzypqvvw6hue86as0c88tarfq7wscrxfmjp`, shown on-chain as
> *Agent Wallet Ai Package V4.0*). Vaults from older packages are not compatible: create a new vault and
> move your funds. See [Migrating from 2.x](#migrating-from-2x).

**The agent CAN:**
- ✓ Transfer any assert of the radix net.
- ✓ Swap tokens via AGGR (Astrolescent or your own private instance)
- ✓ Place conditional orders that execute automatically at a target price
- ✓ Check vault balance before operating

- New Adds on  V2.0 
- Stake and Unstake on any validator. In v3 staking is a DeFi outflow: it is bounded by the XRD limits,
  not by the whitelist, so any validator can be used.

- WEFT  protocol , add liquidity , create CDP , add or remove collateral , borrow.  close CDP , burn badge , all !!!  

- Add liquidity and remove on the 3 DEXes from radix ( Ociswap , Caviar and Defiplaza ). Only the 20 most important tokens have theirs contract added to the
  list. But you could add others just telling to your agent what is the radix component where you want to put the liquidity , the token A and B and the dex
  where put ( caviar weight or quanta , ociswap basicpool or precission or defiplaza) and the agent could choose the right tools and steps to do.If in doubs ask
  for help to the agent or on our telegram channel. 

- Add liquidity on LSULP ( first must to have some staking). Tell add liquidity LSU and your agent could put that stakes LSU to LSULP and gain some more APY.
  Same to retire , remove LSU liquidity.   

- New web more simplificated , all info under contract all the time available. All protocols currently whitelisted so user don't need to worry about it. 

- MCP tools develop for more easy futures updates and agent workflow.  

**The agent CANNOT:**
- ✗ Send funds to addresses not in the whitelist (the contract deposits plain transfers itself)
- ✗ Spend more than the limits of each token — per operation and per day — in any outflow, DeFi included
- ✗ Move more NFTs per day than the NFT cap, or make the vault pay more fees per day than the fee cap
- ✗ Access funds beyond what the owner let him on contract
- ✗ Modify its own permissions: anything above the limits is a request the owner approves or rejects

---

## How it works
Owner install the SDK for his agent → init it
↓
Owner deploys PolicyVault → funds it → configures rules
↓
Receives 2 badges: Agent session badge (AWB) and PolicyVault Owner badge (PVOB) 
↓
Agent calls wallet.transfer() / wallet.swap() / wallet.createConditionalOrder()
↓
PolicyVault verifies: active agent badge + within the limits of that token + destination in whitelist (plain transfers)
↓
Transaction executes on Radix — fully auditable on-chain

---

## Architecture

The diagrams below show how ownership, permissions, and funds are split between
the human owner, the agent's notarizer account, and the on-chain PolicyVault.
This separation is what makes AgentWallet safe: the agent never holds your real
funds directly, and every action it takes is checked by the contract itself —
not by the SDK, not by good faith.

### Setup and operating flow

This diagram covers the full lifecycle: from installing the SDK and deploying
the PolicyVault, to the checks the contract performs on every single transaction
the agent attempts.

```mermaid
flowchart TB
  H[Human Owner] --> I[Install SDK and run init]
  I --> N[Create Notarizer/Agent Account]
  H --> D[Open deploy page and configure rules]
  N --> D
  D --> P[Instantiate PolicyVault]

  P --> B1[Mint AWB: Agent Session Badge NFT]
  P --> B2[Mint PVOB: PolicyVault Owner Badge]

  B1 --> L1[AWB lives in Notarizer/Agent Account\nNon-transferable, burn only]
  B2 --> L2[PVOB lives in Human Owner Wallet]

  H --> F[Fund PolicyVault and Agent fee account]
  F --> C[Agent starts operating]

  subgraph AgentCapabilities[What the agent can do]
    C --> T1[Transfer whitelisted assets]
    C --> T2[Swap tokens via AGGR]
    C --> T3[Create conditional orders]
    C --> T4[Stake/Unstake with supported validators]
    C --> T5[Add/Remove liquidity on supported DEXes]
    C --> T6[WEFT operations: CDP, collateral, borrow, close]
  end

  subgraph OnChainChecks[PolicyVault checks every tx on-chain]
    V1[Valid AWB presented]
    V2[Within spend limits and daily cap]
    V3[Destination and protocol allowlisted]
  end

  T1 --> V1
  T2 --> V1
  T3 --> V1
  T4 --> V1
  T5 --> V1
  T6 --> V1

  V1 --> V2 --> V3 --> X[Execute transaction on Radix]
```

### Where the funds actually live

A common point of confusion: the agent's notarizer account does **not** hold
your spendable funds. It only holds enough XRD to pay network fees and signs
transaction intents using its AWB badge. The real funds — the ones the agent
can actually transfer, swap, stake, or provide as liquidity — live inside the
PolicyVault component itself, governed by the rules the owner configured at
instantiation.

```mermaid
flowchart LR
  subgraph H[Human Account]
    PVOB[PVOB badge]
  end

  subgraph A[Agent Account / Notarizer]
    AWB[AWB badge]
    FXRD[Fee XRD only]
  end

  subgraph P[PolicyVault Component]
    RXRD[Real funds for operations\nXRD/tokens]
  end

  H -->|Sends fee buffer XRD| A
  H -->|Funds spendable assets| P

  A -->|Uses AWB + signs tx intent| P
  P -->|Executes transfers/swaps| NET[(Radix Network)]

  A -.-> N1[Note: Agent account does NOT hold real funds]
  H -.-> N2[Note: Owner controls permissions via PVOB]

  classDef note fill:#fff8db,stroke:#c8a03a,stroke-width:1px,stroke-dasharray: 5 3,color:#5b4a1a;
  class N1,N2 note;
```

---

## Requirements

- Node.js 18 or higher
- A Radix wallet with XRD for the deployment fees.
- Your AI agent running on any framework (LangChain, AutoGen, CrewAI, etc.)

---

## Installation

```bash
npm install wallet-agent-ai
npx agent-wallet init 
```

---

## Owner Setup (done once)

Before your agent can operate, you need to deploy and fund the PolicyVault.
This is a one-time setup done by the human owner.

### Step 1 — Deploy the PolicyVault

Go to the deploy page and connect your Radix Wallet:

👉 **https://wallet-agent-ai.github.io/**

Fill in:

- **Agent Name** — agent name

- **Notarized Account** — The agent notarized account created with the installation and init of these sdk 

- **Default limits** — max per operation and daily cap that apply to every token without limits of its own
  (e.g. 100 per operation / 250 per day)

- **Token limits** (optional) — the same two values for specific tokens (e.g. HUSDC 50 / 200).
  A limit of 0 blocks that token.

- **Daily NFT cap** — NFTs the agent can take out per day (LP positions, claim NFTs, WEFT CDP, LSU pool receipt)

- **Daily fee cap** — XRD of transaction fees the vault can pay per day (the rest is paid by the agent account)

- **Whitelist** — accounts the agent can send plain transfers to (the agent account is added automatically)

Click **Instantiate** and approve the transaction in your Radix Wallet.

You will receive:
- `COMPONENT_ADDRESS` — The deployed component address
- `AGENT_BADGE_ADDRESS` — AWB the agent badge resource address
The PVOB go to your account , the AWB to the notarized account of the agent. The AWB cant be moved. Only burn. 
- `POLICY_VAULT_OWNER_BADGE` — PVOB the owner badge resource address, go to the owner wallet.
- `NOTARIZER_ACCOUNT` — The notarized account created on SDK.
Save all. You will need them in the next step creating the .env.agent file just need to copy there.

### Step 2 — Fund the PolicyVault

Send XRD and/or other tokens to your PolicyVault from your Radix Wallet.And some too to the Notarized Agent for fee only. 
These acount need a 25 xrd min account for fees that normally never be used. 
The agent can only spend what you autorized. No more.

### Step 3 — Create your .env.agent file

Create a `.env.agent` file in your agent project
on the package come a example with the required, the 4 required values are created on the init , just copy.

```bash
NETWORK=mainnet 

# On the SDK init you create a account that is for notarize 
and for the instantiate process , these is the account that you must to put on notarized , on aggent account and the privateKey.
The agent dont use the private key for signs , only to intents signature of tx under notarized, the funds for agent are on the component and it could not use outside its limits. 

# Optional because normally is read from keystore created on initof the SDK
#NOTARIZER_PRIVATE_KEY
NOTARIZER_PRIVATE_KEY=XXXXXXXX 


# Required
#NOTARIZER_ADDRESS
NOTARIZER_ADDRESS=account_XXXXXX
#AGENT_ACCOUNT_ADDRESS same as notarized..... 
AGENT_ACCOUNT_ADDRESS=account_XXXX
#COMPONENT_ADDRESS or POLICY_VAULT_ADDRESS SAME 
COMPONENT_ADDRESS=component_XXXXXXX
#BADGE_RESOURCE_ADDRESS
BADGE_RESOURCE_ADDRESS=resource_XXXXXX
#BADGE_LOCAL_ID normaly is #1# always 
BADGE_LOCAL_ID="#1#" 
#OWNER_BADGE_ADDRESS
# Informational only — the agent SDK never uses the owner badge
OWNER_BADGE_ADDRESS=resource_XXX


# Optional — only needed for token swaps and conditional orders
# Use Astrolescent (public) or your own AGGR instance (private)
#Need to ask @djtrebel for a api key on telegram  
AGGR_ENDPOINT=https://api.astrolescent.com
AGGR_PARTNER_ID=XXXX
AGGR_TIMEOUT_MS=30000

```

---

## Available Tools

| Tool | Description |
|---|---|
| `wallet_balance` | Check current vault balance for all assets |
| `wallet_transfer` | Transfer tokens to a whitelisted address |
| `wallet_swap` | Swap tokens via AGGR (requires aggrConfig) |
| `wallet_conditional_order` | Buy or sell automatically at a target price |
| `wallet_get_config` | Limits of one token (per operation, per day, spent, left), NFT and fee caps, frozen |
| `wallet_get_whitelist` | Whitelisted recipients |
| `wallet_get_pending_action` | What is waiting for the owner's approval |
| `wallet_request_owner_approval` | Request approval for a transfer above the limits |
| `wallet_request_whitelist_add` | Ask the owner to whitelist a recipient |
| `wallet_request_limits_change` | Ask the owner to change the limits of a token or the defaults |

Staking, liquidity (Ociswap, Caviar, DefiPlaza, LSU pool) and WEFT lending tools are added by
`createAgentWalletTools` as well; the agent discovers them automatically.


---

## Security Model

AgentWallet uses a **PolicyVault** smart contract deployed on Radix.
Every transaction the agent attempts is verified on-chain before execution:

1. **Badge check** — the agent must present a proof of an **active** agent badge (AWB). The owner can
   deactivate a badge (`revoke_agent`) or recall and burn it, and add a new agent without redeploying.
2. **Limits on every outflow** — plain transfers and DeFi outflows (`transfer_liquidity`) count against
   the per-operation and daily limits **of that token** (its own, or the vault defaults). NFTs taken out
   count against the daily NFT cap; vault-paid fees against the daily fee cap (max 10 XRD per call).
3. **Whitelist** — a plain `transfer` only goes to a whitelisted account, and the contract deposits it
   itself: the transaction cannot redirect the funds.
4. **Owner approval** — anything above the limits is a request (`request_action`): a transfer, a
   whitelist addition, a limits change or a custom request. Only the owner badge can approve it.
5. **Owner only** — withdrawals, freeze, limits, whitelist, badges, NFT burns and vault proofs.

If any check fails, the transaction is rejected by the Radix Engine — not by the SDK.
This means the rules are enforced at the protocol level, not in application code.

A 0.2 % dev fee is taken from every fungible outflow (rounded down to the token's divisibility).

---

## Migrating from 2.x

1. **Create a new vault** with the v3 package (web or manifest) and move the funds from the old vault
   (owner `withdraw` / `emergency_withdraw` on the old one). Old vaults keep their old code.
2. Update `.env.agent` with the new `COMPONENT_ADDRESS` and `BADGE_RESOURCE_ADDRESS`.
3. Code changes, only if you call the SDK directly:
   - `getConfig()` → `getConfig(asset)`: limits are per token. `multisigThreshold` now equals
     `maxPerTransaction`. New: `getLimits(asset)`, `getVaultConfig()`, `getTokenLimits()`.
   - `requestLargeTransfer()` → `requestTransferApproval()` (old name still works, deprecated).
   - `getPendingTransfer()` → `getPendingAction()` (four kinds of request; old name still works).
   - New requests: `requestWhitelistAdd()`, `requestSetLimits()`, `requestCustomAction()`.
4. Fees: each transaction locks up to 8 XRD from the agent account and 2 XRD from the vault; only what
   the transaction consumes is charged, the vault being charged first. Change it with
   `notarizerFeeLock` / `vaultFeeLock` in the `AgentWallet` config (`vaultFeeLock: "0"` = the vault never
   pays fees). When the vault's daily fee cap is reached or it lacks XRD, the SDK retries with the agent
   account paying. Every transaction is previewed first and is not submitted if it would fail.

---

## AGGR Integration

AgentWallet supports both public and private AGGR instances for token swaps.
The integration is identical — only the endpoint URL changes
if you have your own aggr:

```bash
# Public — Astrolescent
AGGR_ENDPOINT=https://api.astrolescent.com

# Private — your own instance 
AGGR_ENDPOINT=http://your-server-ip:3001
```

No code changes required. Just update your `.env` file.

---

## Support this project

If AgentWallet is useful to you, consider supporting development:

**Radix donation address:**
Welcome any donation on XRD or other HTOKENS.

account_rdx128m9tq6xhxtmyx9z25s2xudm9g5pzxrypygzwh7ml8sfst46q0t892
---

## License

GPL3  
Owner: Luis Toro Teijeiro aka linuxx @linuxx_xrd on Telegram 

Built on [Radix](https://radixdlt.com) · Powered by [Scrypto](https://docs.radixdlt.com/docs/scrypto)

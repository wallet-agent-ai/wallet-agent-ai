import { AgentWallet } from "../core/AgentWallet";
import { getTokenDivisibility } from "../mcp/known-pools.js";
import { SupportedAsset, TransferParams, SwapParams, ConditionalOrder } from "../types";
import { createStakingTools } from "../mcp/tools/staking";
import { createLiquidityTools } from "../mcp/tools/liquidity";
import { createWeftLendingTools } from "../mcp/tools/lending";

// Base tool interface — compatible with any agent framework
// that uses the pattern { name, description, call() }
// No direct LangChain dependency required.

export interface AgentTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  call: (params: unknown) => Promise<string>;
}

// ─── Safety checks — called before any TX ────────────────────────────────────
// These prevent the agent from entering retry loops that drain funds via fees.

async function preflightChecks(
  wallet: AgentWallet,
  amount: number,
  asset: string,
  to?: string,
  recipientName?: string,
  mode: "transfer" | "defi" = "transfer"
): Promise<{ error: string | null; recipientName?: string }> {

  // 1. Limits of THIS asset (PolicyVault v3 has per-token limits) and balance
  const config = await wallet.getConfig(asset);
  const balance = await wallet.getBalance();

  // 2. Frozen — hard stop
  if (config.frozen) {
    return {
      error: JSON.stringify({
        success: false,
        error: "The PolicyVault is frozen by the owner. No operations allowed. STOP — do not retry. Notify the user.",
      })
    };
  }

  // 3. XRD balance check — need enough for fees
  const MIN_XRD_FOR_FEES = 10;
  const xrdBalance =
    balance.resources?.find((r: any) => r.symbol === "XRD")?.amount ??
    (balance.balances as any)["XRD"] ??
    0;
  const xrdNeeded = asset === "XRD" ? amount + MIN_XRD_FOR_FEES : MIN_XRD_FOR_FEES;

  if (xrdBalance < xrdNeeded) {
    return {
      error: JSON.stringify({
        success: false,
        error: `Insufficient XRD for fees. Available: ${xrdBalance} XRD. Minimum required: ${xrdNeeded} XRD (${MIN_XRD_FOR_FEES} for fees${asset === "XRD" ? ` + ${amount} to transfer` : ""}). STOP — do not retry with smaller amounts. Notify the owner to deposit more XRD.`,
      })
    };
  }

  // 4. Asset balance check — search by resourceAddress OR symbol
  const assetBalance =
    balance.resources?.find(
      (r: any) => r.resourceAddress === asset || r.symbol === asset
    )?.amount ??
    (balance.balances as any)[asset] ??
    0;

  if (assetBalance < amount) {
    return {
      error: JSON.stringify({
        success: false,
        error: `Insufficient ${asset} balance. Available: ${assetBalance} ${asset}. Requested: ${amount} ${asset}. STOP — do not retry with smaller amounts. Notify the owner to deposit more funds.`,
      })
    };
  }

  // 5. Limits. Transfers above the limits become an owner approval request (wallet.transfer does
  //    it). DeFi operations (swaps, orders) cannot be approved: the contract refuses them.
  if (mode === "defi" && (amount > config.maxPerTransaction || amount > config.remainingToday)) {
    return {
      error: JSON.stringify({
        success: false,
        error: `Amount ${amount} ${asset} exceeds the vault limits for ${asset}: max ${config.maxPerTransaction} per transaction, ${config.remainingToday} left today (daily cap ${config.dailyCap}). STOP — do not split the operation. Notify the user; the owner can raise the limits (wallet_request_limits_change files the request).`,
      })
    };
  }

  // 6. Whitelist check — both name AND address must match
  if (to && recipientName) {
    const whitelist = await wallet.getWhitelist();
    const whitelisted = whitelist.find((w: any) => w.address === to && w.name === recipientName);

    if (!whitelisted) {
      const addressExists = whitelist.find((w: any) => w.address === to);
      const nameExists = whitelist.find((w: any) => w.name === recipientName);

      let reason = "Address and name do not match any whitelisted entry.";
      if (addressExists && !nameExists) reason = `Address exists but name "${recipientName}" does not match. Expected name: "${addressExists.name}".`;
      if (!addressExists && nameExists) reason = `Name "${recipientName}" exists but address does not match.`;
      if (!addressExists && !nameExists) reason = `Neither address "${to}" nor name "${recipientName}" found in whitelist.`;

      return {
        error: JSON.stringify({
          success: false,
          error: `Whitelist validation failed. ${reason} STOP — do not retry. Verify both the address and name with the owner via the web dashboard.`,
        })
      };
    }

    return { error: null, recipientName: whitelisted.name };
  }

  return { error: null };
}

export function createTransferTool(wallet: AgentWallet): AgentTool {
  return {
    name: "wallet_transfer",
    description: `Transfer tokens to an address on the Radix network.
      Use this tool when you need to make a payment or send funds.
      Available assets: any token in KNOWN_TOKENS — use wallet_balance to see what is available.
      IMPORTANT: You must provide BOTH the recipient name AND address exactly as they appear in the whitelist.
      Both must match — if either is wrong the transfer will be rejected.
      Never split a transfer into multiple transactions.
      The vault keeps a 0.2% fee: the recipient receives amount × 0.998.
      If the amount exceeds the per-transaction limit of that asset, or what is left of today's cap,
      owner approval is requested automatically — do not retry.`,
    parameters: {
      type: "object",
      properties: {
        to: {
          type: "string",
          description: "Destination Radix address — must match the whitelisted address exactly",
        },
        recipientName: {
          type: "string",
          description: "Name of the recipient exactly as it appears in the whitelist — must match the address",
        },
        amount: {
          type: "number",
          description: "Amount to transfer — must be the full requested amount, never split",
        },
        asset: {
          type: "string",
          description: "Asset to transfer. Use symbol (XRD, HUSDC) or resource address. Check wallet_balance for available assets.",
        },
        reason: {
          type: "string",
          description: "Reason for the transfer — recorded in the audit log",
        },
      },
      required: ["to", "recipientName", "amount", "asset", "reason"],
    },
    call: async (params: unknown): Promise<string> => {
      const p = params as TransferParams & { recipientName: string };
      try {
        // ── Safety checks ──
        const preflight = await preflightChecks(wallet, p.amount, p.asset, p.to, p.recipientName);
        if (preflight.error) return preflight.error;

        // ── Transfer — truncate amount to token divisibility. wallet.transfer itself requests owner
        //    approval when the amount exceeds the limits of this asset.
        const assetAddress = wallet.getAssetAddress(p.asset as any);
        const div = getTokenDivisibility(assetAddress);
        const factor = Math.pow(10, div);
        const safeAmount = Math.floor(p.amount * factor) / factor;
        const result = await wallet.transfer({ ...p, amount: safeAmount });

        if (result.txId === "pending_owner_approval") {
          wallet.waitForOwnerApproval(
            { to: result.to, amount: String(result.amount), asset: result.asset, reason: result.reason },
            30000
          );
          return JSON.stringify({
            success: false,
            pending: true,
            message: `Transfer of ${result.amount} ${result.asset} to ${preflight.recipientName} (${result.to}) exceeds the vault limits for this asset, so an owner approval request was submitted. The owner must approve it in the web dashboard; you will be notified. STOP — do not split or retry this transfer.`,
          });
        }

        return JSON.stringify({
          success: true,
          txId: result.txId,
          message: `Transfer of ${result.amount} ${result.asset} to ${preflight.recipientName} (${result.to}) completed successfully. TxID: ${result.txId}`,
        });
      } catch (error) {
        return JSON.stringify({
          success: false,
          error: `Transfer failed: ${error}. STOP — do not retry, do not attempt alternatives, do not split. Report this error to the user and wait for instructions.`,
        });
      }
    },
  };
}


// Transfer tool — agent uses this to send payments

// Swap tool — agent uses this to exchange tokens
export function createSwapTool(wallet: AgentWallet): AgentTool {
  return {
    name: "wallet_swap",
    description: `Swap one token for another through the Radix aggregator.
Use this when the user wants to exchange one asset for another.
IMPORTANT: Never retry a failed swap. If the swap fails report the error to the user and STOP.
IMPORTANT: Do NOT call wallet_balance before swapping — use the amount the user specified directly.
If the user says "sell all" or "todo" call wallet_balance ONCE to get the amount, then swap ONCE. Do not retry.`,
    parameters: {
      type: "object",
      properties: {
        fromAsset: {
          type: "string",
          description: "Source asset symbol or resource address. Examples: XRD, HUSDC, or resource_rdx1...",
        },
        toAsset: {
          type: "string",
          description: "Destination asset symbol or resource address. Examples: XRD, HUSDC, or resource_rdx1...",
        },
        amount: {
         anyOf: [{ type: "number" }, { type: "string" }],
         description: "Amount to swap. Example: 10",
        },
        maxSlippage: {
          anyOf: [{ type: "number" }, { type: "string" }],
          description: "Slippage percentage. Default 0.5",
          default: 0.5,
        },
        reason: {
          type: "string",
          description: "Reason for the swap — recorded in the audit log",
        },
      },
      required: ["fromAsset", "toAsset", "amount", "reason"],
    },
    call: async (params: unknown): Promise<string> => {
      const p = params as SwapParams;
      // Coerce strings a numbers
      p.amount = parseFloat(p.amount as any);
      p.maxSlippage = p.maxSlippage ? parseFloat(p.maxSlippage as any) : 0.5;

      try {
        // ── Limits and balances first: a swap above the vault limits fails on-chain and costs fees ──
        const preflight = await preflightChecks(wallet, p.amount, p.fromAsset, undefined, undefined, "defi");
        if (preflight.error) return preflight.error;

        const result = await wallet.swap(p);
    

        return JSON.stringify({
          success: true,
          txId: result.txId,
          message: `Swap of ${result.amountIn} ${result.fromAsset} for ${result.amountOut} ${result.toAsset} completed. Price: ${result.executedPrice}. TxID: ${result.txId}`,
        });
      } catch (error) {
        return JSON.stringify({
          success: false,
          error: `Swap failed: ${error}. STOP — do not retry, do not attempt alternatives. Report this error to the user and wait for instructions.`,
        });
      }
    },
  };
}

// Conditional order tool — agent uses this for automated trading
export function createConditionalOrderTool(wallet: AgentWallet): AgentTool {
  return {
    name: "wallet_conditional_order",
    description: `Create a buy or sell order that executes automatically
      when the price reaches a specified value.
      Use this tool when the user wants to buy or sell at a specific price.
      IMPORTANT: Never retry a failed order automatically.`,
    parameters: {
      type: "object",
      properties: {
        type: {
          type: "string",
          enum: ["buy", "sell"],
          description: "Order type",
        },
        asset: {
          type: "string",
          enum: ["XRD", "HUSDC", "HUSDT", "HWBTC", "HETH"],
          description: "Asset to buy or sell",
        },
        againstAsset: {
          type: "string",
          enum: ["XRD", "HUSDC", "HUSDT", "HWBTC", "HETH"],
          description: "Asset to trade against",
        },
        amount: {
          type: "number",
          description: "Amount",
        },
        triggerPrice: {
          type: "number",
          description: "Price that triggers the order",
        },
        condition: {
          type: "string",
          enum: ["above", "below"],
          description: "above = executes when price rises above trigger, below = when it drops below",
        },
        maxSlippage: {
          type: "number",
          description: "Maximum accepted slippage in percentage",
        },
      },
      required: ["type", "asset", "againstAsset", "amount", "triggerPrice", "condition", "maxSlippage"],
    },
    call: async (params: unknown): Promise<string> => {
      const p = params as ConditionalOrder;
      try {
        // ── Safety checks ──
        const preflight = await preflightChecks(wallet, p.amount, p.asset, undefined, undefined, "defi");
        if (preflight.error) return preflight.error;

        const orderId = await wallet.createConditionalOrder(p);
        return JSON.stringify({
          success: true,
          orderId,
          message: `${p.type.toUpperCase()} order created. Will execute when ${p.asset} is ${p.condition} ${p.triggerPrice}. OrderID: ${orderId}`,
        });
      } catch (error) {
        return JSON.stringify({
          success: false,
          error: `Order creation failed: ${error}. STOP — do not retry. Report this error to the user and wait for instructions.`,
        });
      }
    },
  };
}

// Balance tool — agent checks available funds
export function createBalanceTool(wallet: AgentWallet): AgentTool {
  return {
    name: "wallet_balance",
    description: `Check the current PolicyVault balance.
      Use this tool when you need to know how many funds are available
      before making a transfer, swap, or DeFi operation.
      Returns two fields:
      - balances: { symbol: amount } quick lookup by symbol.
      - resources: [{ symbol, resourceAddress, amount }] full details including resource address.
      IMPORTANT: For any operation needing a resource address (WEFT withdraw, liquidity, etc),
      always use the resourceAddress from the resources array. Never guess or invent addresses.`,
    parameters: {
      type: "object",
      properties: {},
      required: [],
    },
    call: async (): Promise<string> => {
      try {
      const result = await wallet.getBalance();
         return JSON.stringify({
           success: true,
           balances: result.balances,
           resources: result.resources,
           nfts: result.nfts,
           message: `Current balances: ${JSON.stringify(result.balances)}. ` +
                    `Full resource details with addresses: ${JSON.stringify(result.resources)}. ` +
                    `NFTs in vault: ${JSON.stringify(result.nfts)}`,
         });
      } catch (error) {
        return JSON.stringify({
          success: false,
          error: `Error checking balance: ${error}`,
        });
      }
    },
  };
}

// Owner approval tool — agent requests approval for large transfers
export function createOwnerApprovalTool(wallet: AgentWallet): AgentTool {
  return {
    name: "wallet_request_owner_approval",
    description: `Request owner approval for a transfer that exceeds the vault limits of that asset.
      wallet_transfer already does this automatically; use this tool only if the user explicitly asks
      to file an approval request. The destination must be in the whitelist.
      The owner will be notified and must approve the transaction from the web dashboard.
      Only one request can be pending at a time.
      IMPORTANT: Never retry after requesting approval — wait for owner response.`,
    parameters: {
      type: "object",
      properties: {
        to: {
          type: "string",
          description: "Destination Radix address",
        },
        amount: {
          type: "number",
          description: "Amount to transfer",
        },
        asset: {
          type: "string",
          description: "Asset to transfer. Use symbol (XRD, HUSDC) or resource address. Check wallet_balance for available assets.",
        },
        reason: {
          type: "string",
          description: "Reason for the transfer",
        },
      },
      required: ["to", "amount", "asset", "reason"],
    },
    call: async (params: unknown): Promise<string> => {
      const p = params as {
        to: string;
        amount: number;
        asset: SupportedAsset;
        reason: string;
      };
      try {
        const result = await wallet.requestTransferApproval({
          to: p.to,
          amount: p.amount,
          asset: p.asset,
          reason: p.reason,
        });
        wallet.waitForOwnerApproval(
          { to: result.to, amount: String(result.amount), asset: result.asset, reason: result.reason },
          30000
        );

        console.log(
          `[AgentWallet] Owner approval required for transfer of ${result.amount} ${result.asset} to ${result.to}. Reason: ${result.reason}`
        );

        return JSON.stringify({
          success: false,
          pending: true,
          message: `Transfer approval requested. Amount: ${result.amount} ${result.asset} to ${result.to}. Owner approval required — please go to the web dashboard and approve the pending transaction. STOP — do not retry or attempt alternatives.`,
          details: result,
        });
      } catch (error) {
        return JSON.stringify({
          success: false,
          error: `Error requesting large transfer: ${error}. STOP — do not retry.`,
        });
      }
    },
  };
}

// Config tool — agent checks vault configuration
export function createGetConfigTool(wallet: AgentWallet): AgentTool {
  return {
    name: "wallet_get_config",
    description: `Get the PolicyVault limits for one asset and the vault status.
      Limits are per token: each asset has its own max per transaction and daily cap, or the vault defaults.
      Returns max per transaction, daily cap, spent today, left today, whether the asset has its own limits,
      the daily NFT cap, the daily fee cap and the frozen status.
Call this only when the user explicitly asks about limits, config, or vault status.
Do NOT call this automatically before transfers or swaps — those tools handle their own checks internally.`,
    parameters: {
      type: "object",
      properties: {
        asset: {
          type: "string",
          description: "Asset symbol (XRD, HUSDC...) or resource address. Default XRD.",
        },
      },
      required: [],
    },
    call: async (params: unknown): Promise<string> => {
      const p = (params ?? {}) as { asset?: string };
      const asset = p.asset || "XRD";
      try {
        const config = await wallet.getConfig(asset);
        return JSON.stringify({
          success: true,
          config,
          message:
            `${asset}: max per transaction ${config.maxPerTransaction}, daily cap ${config.dailyCap}, ` +
            `spent today ${config.spentToday}, left today ${config.remainingToday} ` +
            `(${config.ownLimits ? "own limits" : "vault default limits"}). ` +
            `Daily NFT cap: ${config.nftDailyCap}. Daily fee cap: ${config.feeDailyCap} XRD. Frozen: ${config.frozen}.`,
        });
      } catch (error) {
        return JSON.stringify({
          success: false,
          error: `Error getting config: ${error}`,
        });
      }
    },
  };
}

// Pending action tool — what is waiting for the owner
export function createGetPendingActionTool(wallet: AgentWallet): AgentTool {
  return {
    name: "wallet_get_pending_action",
    description: `Check whether a request is waiting for the owner's approval (transfer, whitelist addition,
      limits change or custom request). Only one can be pending at a time.
      Use it when the user asks about pending approvals, or before filing a new request.`,
    parameters: { type: "object", properties: {}, required: [] },
    call: async (): Promise<string> => {
      try {
        const pending = await wallet.getPendingAction();
        if (!pending) {
          return JSON.stringify({ success: true, pending: null, message: "Nothing is waiting for owner approval." });
        }
        return JSON.stringify({
          success: true,
          pending,
          message: `Waiting for owner approval: ${JSON.stringify(pending)}`,
        });
      } catch (error) {
        return JSON.stringify({ success: false, error: `Error getting pending action: ${error}` });
      }
    },
  };
}

// Whitelist request tool — ask the owner to add a destination
export function createRequestWhitelistAddTool(wallet: AgentWallet): AgentTool {
  return {
    name: "wallet_request_whitelist_add",
    description: `Ask the owner to add an account to the vault whitelist (needed before wallet_transfer can send to it).
      The owner approves or rejects it in the web dashboard. Only one request can be pending at a time.
      Only use it when the user explicitly asks to add a recipient. Never retry — wait for the owner.`,
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Name for the recipient, as it will appear in the whitelist" },
        address: { type: "string", description: "Radix account address (account_rdx1...)" },
        reason: { type: "string", description: "Why this recipient is needed" },
      },
      required: ["name", "address", "reason"],
    },
    call: async (params: unknown): Promise<string> => {
      const p = params as { name: string; address: string; reason: string };
      try {
        const txId = await wallet.requestWhitelistAdd(p);
        return JSON.stringify({
          success: true,
          pending: true,
          txId,
          message: `Request to whitelist ${p.name} (${p.address}) submitted. The owner must approve it in the web dashboard. STOP — do not retry.`,
        });
      } catch (error) {
        return JSON.stringify({ success: false, error: `Error requesting whitelist addition: ${error}. STOP — do not retry.` });
      }
    },
  };
}

// Limits request tool — ask the owner to change the limits of one asset (or the defaults)
export function createRequestLimitsChangeTool(wallet: AgentWallet): AgentTool {
  return {
    name: "wallet_request_limits_change",
    description: `Ask the owner to change the spending limits of one asset, or the vault default limits
      (used by every asset without its own limits). The owner approves or rejects it in the web dashboard.
      daily_cap must be >= max_per_transaction. Only use it when the user explicitly asks. Never retry.`,
    parameters: {
      type: "object",
      properties: {
        asset: { type: "string", description: "Asset symbol or resource address. Omit to change the default limits." },
        maxPerTransaction: { type: "number", description: "New max per transaction (0 blocks the asset)" },
        dailyCap: { type: "number", description: "New daily cap (>= maxPerTransaction)" },
        reason: { type: "string", description: "Why the change is needed" },
      },
      required: ["maxPerTransaction", "dailyCap", "reason"],
    },
    call: async (params: unknown): Promise<string> => {
      const p = params as { asset?: string; maxPerTransaction: number; dailyCap: number; reason: string };
      try {
        if (p.dailyCap < p.maxPerTransaction) {
          return JSON.stringify({ success: false, error: "dailyCap must be >= maxPerTransaction. Ask the user for valid values." });
        }
        const txId = await wallet.requestSetLimits({
          asset: p.asset || null,
          maxPerTransaction: p.maxPerTransaction,
          dailyCap: p.dailyCap,
          reason: p.reason,
        });
        const target = p.asset ? p.asset : "the default limits";
        return JSON.stringify({
          success: true,
          pending: true,
          txId,
          message: `Request to set ${target} to max ${p.maxPerTransaction} per transaction / ${p.dailyCap} per day submitted. The owner must approve it in the web dashboard. STOP — do not retry.`,
        });
      } catch (error) {
        return JSON.stringify({ success: false, error: `Error requesting limits change: ${error}. STOP — do not retry.` });
      }
    },
  };
}

// Export all tools together — agent adds them all at once
export function createAgentWalletTools(wallet: AgentWallet): AgentTool[] {
  const config = (wallet as any).agentConfig ?? {};

  const vaultAddress: string         = config.vaultAddress        ?? process.env.COMPONENT_ADDRESS         ?? "";
  const notarizerAddress: string     = config.notarizerAddress    ?? process.env.NOTARIZER_ADDRESS          ?? "";
  const badgeResourceAddress: string = config.badgeResourceAddress ?? process.env.BADGE_RESOURCE_ADDRESS   ?? "";
  const badgeLocalId: string         = config.badgeLocalId        ?? process.env.BADGE_LOCAL_ID             ?? "#1#";

  return [
    createGetConfigTool(wallet),
    createBalanceTool(wallet),
    createTransferTool(wallet),
    createOwnerApprovalTool(wallet),
    createGetPendingActionTool(wallet),
    createRequestWhitelistAddTool(wallet),
    createRequestLimitsChangeTool(wallet),
    createSwapTool(wallet),
    createConditionalOrderTool(wallet),
    createCancelOrderTool(wallet),
    createListOrdersTool(wallet),
    createGetWhitelistTool(wallet),
    createGetQuoteTool(wallet),
    ...createStakingTools(vaultAddress, notarizerAddress, badgeResourceAddress, badgeLocalId, wallet),
    ...createLiquidityTools(vaultAddress, notarizerAddress, badgeResourceAddress, badgeLocalId, wallet),
    ...createWeftLendingTools(vaultAddress, notarizerAddress, badgeResourceAddress, badgeLocalId, wallet),  


  ];
}
export function createGetWhitelistTool(wallet: AgentWallet): AgentTool {
  return {
    name: "wallet_get_whitelist",
    description: `Get the list of whitelisted addresses in the PolicyVault.
      Use this tool when the user asks who they can send funds to,
      or when you need to find the name and address of a recipient before transferring.
      Always use this before a transfer if you don't know the exact name and address.`,
    parameters: {
      type: "object",
      properties: {},
      required: [],
    },
    call: async (): Promise<string> => {
      try {
        const whitelist = await wallet.getWhitelist();
        if (whitelist.length === 0) {
          return JSON.stringify({
            success: true,
            whitelist: [],
            message: "No addresses whitelisted yet. The owner must add addresses via the web dashboard.",
          });
        }
        const list = whitelist.map((w: any) => `• ${w.name}: ${w.address}`).join("\n");
        return JSON.stringify({
          success: true,
          whitelist,
          message: `Whitelisted addresses:\n${list}`,
        });
      } catch (error) {
        return JSON.stringify({
          success: false,
          error: `Error getting whitelist: ${error}`,
        });
      }
    },
  };
}
export function createCancelOrderTool(wallet: AgentWallet): AgentTool {
  return {
    name: "wallet_cancel_order",
    description: `Cancel an active conditional order.
      Use this tool when the user wants to cancel a pending order.
      You need the orderId — use wallet_list_orders first if you don't have it.`,
    parameters: {
      type: "object",
      properties: {
        orderId: {
          type: "string",
          description: "The order ID to cancel",
        },
      },
      required: ["orderId"],
    },
    call: async (params: unknown): Promise<string> => {
      const p = params as { orderId: string };
      try {
        const cancelled = wallet.cancelOrder(p.orderId);
        if (!cancelled) {
          return JSON.stringify({
            success: false,
            error: `Order ${p.orderId} not found. Use wallet_list_orders to see active orders.`,
          });
        }
        return JSON.stringify({
          success: true,
          message: `Order ${p.orderId} cancelled successfully.`,
        });
      } catch (error) {
        return JSON.stringify({
          success: false,
          error: `Error cancelling order: ${error}. STOP — do not retry.`,
        });
      }
    },
  };
}

export function createListOrdersTool(wallet: AgentWallet): AgentTool {
  return {
    name: "wallet_list_orders",
    description: `List all active conditional orders.
      Use this tool when the user asks what orders are pending,
      or when you need an orderId to cancel a specific order.`,
    parameters: {
      type: "object",
      properties: {},
      required: [],
    },
    call: async (): Promise<string> => {
      try {
        const orders = wallet.listActiveOrders();
        if (orders.length === 0) {
          return JSON.stringify({
            success: true,
            orders: [],
            message: "No active orders.",
          });
        }
        return JSON.stringify({
          success: true,
          orders,
          message: `Active orders:\n${orders.map(o => `• ${o}`).join("\n")}`,
        });
      } catch (error) {
        return JSON.stringify({
          success: false,
          error: `Error listing orders: ${error}`,
        });
      }
    },
  };
}
export function createGetQuoteTool(wallet: AgentWallet): AgentTool {
  return {
    name: "wallet_get_quote",
    description: `Get the current swap quote/price for a token pair from the Radix aggregator.
      Use this tool before creating a conditional order or swap to know the current market price.
      Returns the current price and expected output amount.`,
    parameters: {
      type: "object",
      properties: {
        fromAsset: {
          type: "string",
          description: "Source asset symbol or resource address. Examples: XRD, HUSDC, or resource_rdx1...",
        },
        toAsset: {
          type: "string",
          description: "Destination asset symbol or resource address. Examples: XRD, HUSDC, or resource_rdx1...",
        },
        amount: {
          type: "number",
          description: "Amount to get quote for",
        },
      },
      required: ["fromAsset", "toAsset", "amount"],
    },
    call: async (params: unknown): Promise<string> => {
      const p = params as { fromAsset: string; toAsset: string; amount: number };
      try {
        const quote = await wallet.getSwapQuote(p.fromAsset, p.toAsset, p.amount);
        return JSON.stringify({
          success: true,
          quote,
          message: `Quote: ${p.amount} ${p.fromAsset} → ${quote.outputTokens} ${p.toAsset}. Current price: ${quote.price} ${p.toAsset}/${p.fromAsset}.`,
        });
      } catch (error) {
        return JSON.stringify({
          success: false,
          error: `Error getting quote: ${error}`,
        });
      }
    },
  };
}



import {
  AgentWalletConfig,
  TransferParams,
  TransferResult,
  SwapParams,
  SwapResult,
  BalanceResult,
  ConditionalOrder,
  NetworkConfig,
  SupportedAsset,
  VaultLimits,
  VaultConfig,
  PendingAction,
} from "../types";
import { AGGRClient, SwapQuote } from "./AGGRClient";
import { RadixClient } from "./RadixClient";
import { NETWORK_CONFIG } from "../network-config.js";
import { KNOWN_TOKENS } from "../mcp/known-pools.js";
import {
  AgentManifestContext,
  DEFAULT_NOTARIZER_FEE_LOCK,
  DEFAULT_VAULT_FEE_LOCK,
  agentPreamble,
  vaultProof,
  withoutVaultFeeLock,
  isVaultFeeCapError,
  manifestString,
  manifestAddress,
  manifestDecimal,
} from "./manifests";

/** Dev fee taken by PolicyVault v3 on every fungible outflow (0.2 %, rounded down). */
export const VAULT_DEV_FEE_RATE = 0.002;

/** Result of a transfer that needs the owner's approval. */
const PENDING_TX_ID = "pending_owner_approval";

export class AgentWallet {
  private config: AgentWalletConfig;
  private networkConfig: NetworkConfig;
  private aggrClient?: AGGRClient;
  private activeOrders: Map<string, () => void>;
  private radixClient: RadixClient;

  constructor(config: AgentWalletConfig) {
    const network = config.network ?? "mainnet";
    if (!NETWORK_CONFIG[network]) {
      throw new Error(`[AgentWallet] Invalid network "${network}". Valid options: mainnet, stokenet, localnet`);
    }

    this.config = { ...config, network };
    this.networkConfig = NETWORK_CONFIG[network];
    this.activeOrders = new Map();

    if (config.aggrConfig) {
      this.aggrClient = new AGGRClient(config.aggrConfig);
    }

    if (config.notarizerPrivateKey) {
      this.radixClient = new RadixClient(config.notarizerPrivateKey, this.networkConfig);
    } else {
      this.radixClient = RadixClient.fromKeystore(this.networkConfig);
    }
  }

  get agentConfig() {
    return {
      vaultAddress: this.config.componentAddress,
      notarizerAddress: this.config.notarizerAddress ?? RadixClient.getAddress(),
      badgeResourceAddress: this.config.badgeResourceAddress,
      badgeLocalId: this.config.badgeLocalId ?? "#1#",
      notarizerFeeLock: this.config.notarizerFeeLock ?? DEFAULT_NOTARIZER_FEE_LOCK,
      vaultFeeLock: this.config.vaultFeeLock ?? DEFAULT_VAULT_FEE_LOCK,
    };
  }

  /** Context for `agentPreamble` with this wallet's addresses and fee settings. */
  private manifestContext(): AgentManifestContext {
    return this.agentConfig;
  }

  // ─── Assets ─────────────────────────────────────────────────────────────────

  // Resource address of an asset. Single source of truth: KNOWN_TOKENS in known-pools.ts
  getAssetAddress(asset: SupportedAsset): string {
    const assetStr = asset.toString();
    if (assetStr.startsWith("resource_")) return assetStr;

    const known = KNOWN_TOKENS.find((t) => t.symbol.toUpperCase() === assetStr.toUpperCase());
    if (known) return known.address;

    throw new Error(`[AgentWallet] Asset "${asset}" not found in KNOWN_TOKENS. Add it to known-pools.ts.`);
  }

  listAssets(): string[] {
    return KNOWN_TOKENS.map((t) => t.symbol);
  }

  // ─── Read-only calls ────────────────────────────────────────────────────────

  /**
   * Calls a read-only vault method through a Gateway preview and returns its programmatic JSON.
   * `args` is the manifest text of the arguments, e.g. `Address("resource_rdx1...")`.
   */
  private async callView(method: string, args = ""): Promise<any> {
    const manifest = `CALL_METHOD
    Address("${this.config.componentAddress}")
    "${method}"
    ${args}
;
`;
    const response = await fetch(`${this.networkConfig.gatewayUrl}/transaction/preview`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        manifest,
        start_epoch_inclusive: 1,
        end_epoch_exclusive: 100,
        nonce: 1,
        signer_public_keys: [],
        notary_public_key: {
          key_type: "EddsaEd25519",
          key_hex: "0000000000000000000000000000000000000000000000000000000000000001",
        },
        notary_is_signatory: true,
        tip_percentage: 0,
        flags: { use_free_credit: true, assume_all_signature_proofs: true, skip_epoch_check: true },
      }),
    });
    const data = await response.json();
    if (data?.receipt?.status !== "Succeeded") {
      throw new Error(`[AgentWallet] ${method} failed: ${data?.receipt?.error_message ?? JSON.stringify(data).slice(0, 300)}`);
    }
    return data.receipt.output?.[0]?.programmatic_json;
  }

  // Balances of the PolicyVault
  async getBalance(): Promise<BalanceResult> {
    const response = await fetch(`${this.networkConfig.gatewayUrl}/state/entity/details`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        addresses: [this.config.componentAddress],
        aggregation_level: "Vault",
        opt_ins: {
          explicit_metadata: ["name", "symbol"],
          non_fungible_include_nfids: true,
          non_fungible_include_metadata: true,
        },
      }),
    });

    const data = await response.json();
    const item = data?.items?.[0];
    const fungibles = item?.fungible_resources?.items || [];
    const nonFungibles = item?.non_fungible_resources?.items || [];

    const balances: Partial<Record<string, number>> = {};
    const resources: BalanceResult["resources"] = [];

    for (const resource of fungibles) {
      const metadata = resource.explicit_metadata?.items || [];
      const symbol = metadata.find((m: any) => m.key === "symbol")?.value?.typed?.value;
      const exactAmount: string = resource.vaults?.items?.[0]?.amount || "0";
      const amount = parseFloat(exactAmount);
      if (amount <= 0) continue;
      const resourceAddress: string = resource.resource_address;
      const label = symbol ?? resourceAddress;
      balances[label] = amount;
      resources.push({ symbol: label, resourceAddress, amount, exactAmount });
    }

    const nfts: Array<{ name: string; resourceAddress: string; ids: string[] }> = [];
    for (const nf of nonFungibles) {
      const resourceAddress: string = nf.resource_address;
      const metadata = nf.explicit_metadata?.items || [];
      const symbol = metadata.find((m: any) => m.key === "symbol")?.value?.typed?.value;
      const name = metadata.find((m: any) => m.key === "name")?.value?.typed?.value;
      const label = symbol ?? name ?? resourceAddress;
      for (const vault of nf.vaults?.items || []) {
        const ids: string[] = vault.items || [];
        if (ids.length === 0) continue;
        nfts.push({ name: label, resourceAddress, ids });
      }
    }

    return { balances, resources, nfts, componentAddress: this.config.componentAddress, timestamp: new Date() };
  }

  /** General vault configuration: default limits, NFT and fee caps, frozen flag, active agents. */
  async getVaultConfig(): Promise<VaultConfig> {
    const out = await this.callView("get_config");
    const [limits, nftCap, feeCap, frozen, agents] = out?.fields ?? [];
    return {
      defaultMaxPerTransaction: parseFloat(limits?.fields?.[0]?.value ?? "0"),
      defaultDailyCap: parseFloat(limits?.fields?.[1]?.value ?? "0"),
      nftDailyCap: parseInt(nftCap?.value ?? "0", 10),
      feeDailyCap: parseFloat(feeCap?.value ?? "0"),
      frozen: frozen?.value === true,
      activeAgentIds: (agents?.elements ?? []).map((e: any) => String(e.value)),
    };
  }

  /** Limits that apply to one asset (its own or the default) and what was spent today. */
  async getLimits(asset: SupportedAsset = "XRD"): Promise<VaultLimits> {
    const resourceAddress = this.getAssetAddress(asset);
    const out = await this.callView("get_limits", `Address("${manifestAddress(resourceAddress, "asset")}")`);
    const [limits, own, spent] = out?.fields ?? [];
    const maxPerTransaction = parseFloat(limits?.fields?.[0]?.value ?? "0");
    const dailyCap = parseFloat(limits?.fields?.[1]?.value ?? "0");
    const spentToday = parseFloat(spent?.value ?? "0");
    return {
      resourceAddress,
      maxPerTransaction,
      dailyCap,
      spentToday,
      remainingToday: Math.max(0, dailyCap - spentToday),
      ownLimits: own?.value === true,
    };
  }

  /**
   * Limits of one asset plus the frozen flag, in the v2 shape the tools already use.
   * v3 has no separate multisig threshold: anything above maxPerTransaction needs the owner,
   * so multisigThreshold === maxPerTransaction.
   */
  async getConfig(asset: SupportedAsset = "XRD"): Promise<{
    asset: string;
    maxPerTransaction: number;
    multisigThreshold: number;
    dailyCap: number;
    spentToday: number;
    remainingToday: number;
    ownLimits: boolean;
    frozen: boolean;
    nftDailyCap: number;
    feeDailyCap: number;
  }> {
    const [limits, vault] = await Promise.all([this.getLimits(asset), this.getVaultConfig()]);
    return {
      asset: asset.toString(),
      maxPerTransaction: limits.maxPerTransaction,
      multisigThreshold: limits.maxPerTransaction,
      dailyCap: limits.dailyCap,
      spentToday: limits.spentToday,
      remainingToday: limits.remainingToday,
      ownLimits: limits.ownLimits,
      frozen: vault.frozen,
      nftDailyCap: vault.nftDailyCap,
      feeDailyCap: vault.feeDailyCap,
    };
  }

  /** Every resource with its own limits (the rest use the default limits). */
  async getTokenLimits(): Promise<Array<{ resourceAddress: string; maxPerTransaction: number; dailyCap: number }>> {
    const out = await this.callView("get_token_limits");
    return (out?.elements ?? []).map((t: any) => ({
      resourceAddress: String(t.fields?.[0]?.value ?? ""),
      maxPerTransaction: parseFloat(t.fields?.[1]?.fields?.[0]?.value ?? "0"),
      dailyCap: parseFloat(t.fields?.[1]?.fields?.[1]?.value ?? "0"),
    }));
  }

  async getWhitelist(): Promise<{ name: string; address: string }[]> {
    const out = await this.callView("get_whitelist");
    return (out?.elements ?? []).map((item: any) => ({
      name: item.fields?.[0]?.value ?? "",
      address: item.fields?.[1]?.value ?? "",
    }));
  }

  async getPendingAction(): Promise<PendingAction | null> {
    const out = await this.callView("get_pending_action");
    if (!out || String(out.variant_id) === "0") return null; // Option::None
    const action = out.fields?.[0];
    const f = action?.fields ?? [];
    switch (String(action?.variant_id)) {
      case "0": {
        const t = f[0]?.fields ?? [];
        return {
          kind: "Transfer",
          to: t[0]?.value,
          amount: t[1]?.value,
          asset: t[2]?.value,
          reason: t[3]?.value,
          requestedAtEpoch: t[4]?.value,
        };
      }
      case "1":
        return { kind: "WhitelistAdd", name: f[0]?.value, address: f[1]?.value, reason: f[2]?.value };
      case "2":
        return {
          kind: "SetLimits",
          resource: String(f[0]?.variant_id) === "1" ? f[0]?.fields?.[0]?.value : null,
          maxPerTransaction: f[1]?.value,
          dailyCap: f[2]?.value,
          reason: f[3]?.value,
        };
      case "3":
        return {
          kind: "Custom",
          actionType: f[0]?.value,
          description: f[1]?.value,
          payload: f[2]?.value,
          requestedAtEpoch: f[3]?.value,
        };
      default:
        throw new Error(`[AgentWallet] Unknown pending action variant: ${JSON.stringify(action).slice(0, 200)}`);
    }
  }

  /** v2 shape of the pending transfer (only Transfer actions). Prefer getPendingAction(). */
  async getPendingTransfer(): Promise<{
    hasPending: boolean;
    to?: string;
    amount?: string;
    asset?: string;
    reason?: string;
    requestedAtEpoch?: string;
  } | null> {
    const pending = await this.getPendingAction();
    if (!pending || pending.kind !== "Transfer") return { hasPending: false };
    return { hasPending: true, ...pending };
  }

  private async checkFunds(): Promise<void> {
    try {
      const limits = await this.getLimits("XRD");
      const balance = await this.getBalance();
      const xrdBalance = balance.balances["XRD"] ?? 0;
      const threshold = limits.maxPerTransaction + 10;
      if (xrdBalance < threshold && this.config.onLowFunds) {
        this.config.onLowFunds([`Low funds in component: ${xrdBalance} XRD. Minimum recommended: ${threshold} XRD`]);
      }
    } catch (err) {
      console.error("[AgentWallet] checkFunds error:", err);
    }
  }

  // ─── Transfers ──────────────────────────────────────────────────────────────

  /**
   * Sends `amount` of `asset` to a whitelisted account. The contract deposits it itself and
   * keeps the 0.2 % dev fee, so the recipient gets amount × 0.998.
   * Above the asset's per-transaction limit, or above what is left of today's cap, it files a
   * pending Transfer for the owner instead (txId "pending_owner_approval", success false).
   */
  async transfer(params: TransferParams): Promise<TransferResult> {
    const assetAddress = this.getAssetAddress(params.asset);
    manifestAddress(params.to, "destination");

    const config = await this.getConfig(params.asset);
    if (config.frozen) {
      throw new Error("[AgentWallet] Contract is frozen. No transfers allowed.");
    }

    const whitelist = await this.getWhitelist();
    if (!whitelist.some((w) => w.address === params.to)) {
      throw new Error(
        `[AgentWallet] Destination ${params.to} is not in the vault whitelist. ` +
          `Ask the owner to add it (requestAction WhitelistAdd) before transferring.`,
      );
    }

    if (params.amount > config.maxPerTransaction || params.amount > config.remainingToday) {
      const why =
        params.amount > config.maxPerTransaction
          ? `exceeds max per transaction (${config.maxPerTransaction})`
          : `exceeds what is left of today's cap (${config.remainingToday} of ${config.dailyCap})`;
      console.log(`[AgentWallet] Amount ${params.amount} ${why}. Requesting owner approval...`);
      await this.requestTransferApproval(params);
      return {
        txId: PENDING_TX_ID,
        amount: params.amount,
        asset: params.asset,
        to: params.to,
        reason: params.reason,
        timestamp: new Date(),
        success: false,
      };
    }

    const manifest = `${agentPreamble(this.manifestContext())}
${vaultProof("transfer_proof")}
CALL_METHOD
    Address("${this.config.componentAddress}")
    "transfer"
    Address("${params.to}")
    Decimal("${manifestDecimal(params.amount)}")
    Address("${assetAddress}")
    ${manifestString(params.reason)}
    Proof("transfer_proof")
;
`;
    const txId = await this.submitManifest(manifest);
    console.log("[AgentWallet] TX committed:", txId);
    this.checkFunds().catch(console.error);
    return {
      txId,
      amount: params.amount,
      asset: params.asset,
      to: params.to,
      reason: params.reason,
      timestamp: new Date(),
      success: true,
    };
  }

  // ─── Owner-approved actions ─────────────────────────────────────────────────

  /** Files a request_action. Only one can be pending at a time; the owner approves or rejects it. */
  private async submitRequestAction(actionManifestValue: string): Promise<string> {
    const manifest = `${agentPreamble(this.manifestContext())}
${vaultProof("request_proof")}
CALL_METHOD
    Address("${this.config.componentAddress}")
    "request_action"
    ${actionManifestValue}
    Proof("request_proof")
;
`;
    return this.submitManifest(manifest);
  }

  /** Pending Transfer (variant 0). On approval the contract deposits it into `to` (minus 0.2 %). */
  async requestTransferApproval(params: TransferParams): Promise<{ requested: boolean; txId: string; to: string; amount: number; asset: string; reason: string }> {
    const assetAddress = this.getAssetAddress(params.asset);
    const txId = await this.submitRequestAction(`Enum<0u8>(
        Tuple(
            Address("${manifestAddress(params.to, "destination")}"),
            Decimal("${manifestDecimal(params.amount)}"),
            Address("${assetAddress}"),
            ${manifestString(params.reason)},
            0u64
        )
    )`);
    console.log(`[AgentWallet] Transfer approval requested: ${params.amount} ${params.asset} → ${params.to}. Owner approval required.`);
    this.checkFunds().catch(console.error);
    return { requested: true, txId, to: params.to, amount: params.amount, asset: params.asset.toString(), reason: params.reason };
  }

  /** v2 name of requestTransferApproval, kept for existing integrations. */
  async requestLargeTransfer(params: TransferParams): Promise<{ requested: boolean; to: string; amount: number; asset: string; reason: string }> {
    return this.requestTransferApproval(params);
  }

  /** Pending WhitelistAdd (variant 1). */
  async requestWhitelistAdd(params: { name: string; address: string; reason: string }): Promise<string> {
    return this.submitRequestAction(`Enum<1u8>(
        ${manifestString(params.name)},
        Address("${manifestAddress(params.address)}"),
        ${manifestString(params.reason)}
    )`);
  }

  /** Pending SetLimits (variant 2). `asset` undefined/null = change the default limits. */
  async requestSetLimits(params: { asset?: SupportedAsset | null; maxPerTransaction: number; dailyCap: number; reason: string }): Promise<string> {
    const resource = params.asset ? `Enum<1u8>(Address("${this.getAssetAddress(params.asset)}"))` : "Enum<0u8>()";
    const max = params.maxPerTransaction === 0 ? "0" : manifestDecimal(params.maxPerTransaction, "maxPerTransaction");
    const cap = params.dailyCap === 0 ? "0" : manifestDecimal(params.dailyCap, "dailyCap");
    return this.submitRequestAction(`Enum<2u8>(
        ${resource},
        Decimal("${max}"),
        Decimal("${cap}"),
        ${manifestString(params.reason)}
    )`);
  }

  /** Pending Custom (variant 3). Approving it only records the owner's consent on-chain. */
  async requestCustomAction(params: { actionType: string; description: string; payload?: string }): Promise<string> {
    return this.submitRequestAction(`Enum<3u8>(
        ${manifestString(params.actionType)},
        ${manifestString(params.description)},
        ${manifestString(params.payload ?? "")},
        0u64
    )`);
  }

  /**
   * Polls the vault's transactions until the owner approves or rejects the pending action.
   * Calls onTransferApproved / onTransferRejected from the config. Returns a stop function.
   */
  waitForOwnerApproval(
    pendingDetails: { to: string; amount: string; asset: string; reason: string },
    intervalMs: number = 30000,
  ): () => void {
    let active = true;
    let fromStateVersion = 0;

    const fetchTxs = async (limit: number) => {
      const response = await fetch(`${this.networkConfig.gatewayUrl}/stream/transactions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          affected_global_entities_filter: [this.config.componentAddress],
          limit_per_page: limit,
          order: "Desc",
          kind_filter: "User",
          opt_ins: { manifest_instructions: true },
        }),
      });
      const data = await response.json();
      return (data?.items || []) as any[];
    };

    const init = async () => {
      try {
        const items = await fetchTxs(1);
        fromStateVersion = items[0]?.state_version ?? 0;
        console.log(`[AgentWallet] waitForOwnerApproval — starting from state_version: ${fromStateVersion}`);
      } catch (err) {
        console.error("[AgentWallet] waitForOwnerApproval init error:", err);
      }
      setTimeout(checkResult, intervalMs);
    };

    const checkResult = async () => {
      if (!active) return;
      try {
        const items = await fetchTxs(10);
        const newItems = items
          .filter((tx) => tx.state_version > fromStateVersion && tx.transaction_status === "CommittedSuccess")
          .sort((a, b) => a.state_version - b.state_version);
        for (const tx of newItems) {
          const instructions: string = tx.manifest_instructions || "";
          if (/"approve_action"/.test(instructions)) {
            active = false;
            this.config.onTransferApproved?.(pendingDetails);
            return;
          }
          if (/"reject_action"/.test(instructions)) {
            active = false;
            this.config.onTransferRejected?.(pendingDetails);
            return;
          }
        }
      } catch (err) {
        console.error("[AgentWallet] waitForOwnerApproval error:", err);
      }
      if (active) setTimeout(checkResult, intervalMs);
    };

    init();
    return () => {
      active = false;
    };
  }

  // ─── Swaps (AGGR) ───────────────────────────────────────────────────────────

  async swap(params: SwapParams): Promise<SwapResult> {
    if (!this.aggrClient) {
      throw new Error("[AgentWallet] AGGR not configured. Pass aggrConfig to use swap.");
    }

    const fromAddress = this.getAssetAddress(params.fromAsset);
    const toAddress = this.getAssetAddress(params.toAsset);

    // transfer_liquidity keeps the 0.2 % dev fee (rounded down), so the bucket that reaches the
    // AGGR is at least amount × 0.998. Quote exactly that.
    const adjustedAmount = params.amount * (1 - VAULT_DEV_FEE_RATE);
    const quote = await this.aggrClient.getSwapQuote(fromAddress, toAddress, adjustedAmount, this.config.componentAddress);

    if ((this.config.aggrConfig as any)?.mockMode) {
      console.log("[AgentWallet] SWAP MOCK — simulated result, no TX");
      return {
        txId: "mock_swap_" + Date.now(),
        fromAsset: params.fromAsset,
        toAsset: params.toAsset,
        amountIn: params.amount,
        amountOut: quote.outputTokens,
        executedPrice: quote.outputTokens / params.amount,
        reason: params.reason,
        timestamp: new Date(),
        success: true,
      };
    }

    // The AGGR manifest withdraws from and deposits back into the vault address. The vault's
    // tokens leave through transfer_liquidity instead (limits + audit event), and whatever the
    // route returns is deposited with deposit_any, so both of the AGGR's own calls on the vault
    // are removed.
    const vault = this.config.componentAddress.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const vaultCall = (methods: string) =>
      new RegExp(`CALL_METHOD\\s+Address\\("${vault}"\\)\\s+"(?:${methods})"[^;]*;`, "g");
    const aggrBody = quote.manifest
      .replace(vaultCall("withdraw|lock_fee"), "")
      .replace(vaultCall("deposit|deposit_batch|try_deposit_or_abort|try_deposit_batch_or_abort|try_deposit_or_refund|try_deposit_batch_or_refund"), "");

    const manifest = `${agentPreamble(this.manifestContext())}
${vaultProof("swap_proof")}
CALL_METHOD
    Address("${this.config.componentAddress}")
    "transfer_liquidity"
    Address("${this.config.componentAddress}")
    Decimal("${manifestDecimal(params.amount)}")
    Address("${fromAddress}")
    ${manifestString(`swap ${params.fromAsset} to ${params.toAsset}: ${params.reason}`)}
    Proof("swap_proof")
;
${aggrBody}
CALL_METHOD
    Address("${this.config.componentAddress}")
    "deposit_any"
    Expression("ENTIRE_WORKTOP")
;
`;

    const txId = await this.submitManifest(manifest);
    this.checkFunds().catch(console.error);
    return {
      txId,
      fromAsset: params.fromAsset,
      toAsset: params.toAsset,
      amountIn: params.amount,
      amountOut: quote.outputTokens,
      executedPrice: quote.outputTokens / params.amount,
      reason: params.reason,
      timestamp: new Date(),
      success: true,
    };
  }

  async getSwapQuote(fromAsset: string, toAsset: string, amount: number): Promise<{ outputTokens: number; price: number }> {
    if (!this.aggrClient) {
      throw new Error("[AgentWallet] AGGR not configured. Pass aggrConfig to use swap quotes.");
    }
    const quote = await this.aggrClient.getSwapQuote(
      this.getAssetAddress(fromAsset),
      this.getAssetAddress(toAsset),
      amount,
      this.config.componentAddress,
    );
    return { outputTokens: quote.outputTokens, price: quote.outputTokens / amount };
  }

  // Conditional order — runs the swap when the trigger price is crossed
  async createConditionalOrder(order: ConditionalOrder): Promise<string> {
    if (!this.aggrClient) {
      throw new Error("[AgentWallet] AGGR not configured. Pass aggrConfig to use conditional orders.");
    }

    const orderId = `order_${Date.now()}`;
    const fromAddress = this.getAssetAddress(order.asset);
    const toAddress = this.getAssetAddress(order.againstAsset);

    const cancelWatch = await this.aggrClient.watchPrice(
      fromAddress,
      toAddress,
      order.amount,
      this.config.componentAddress,
      order.triggerPrice,
      order.condition,
      5000,
      async (quote: SwapQuote) => {
        console.log(`[AgentWallet] Order ${orderId} triggered at price ${quote.outputTokens / order.amount}`);
        this.cancelOrder(orderId);
        if ((this.config.aggrConfig as any)?.mockMode) {
          console.log(`[AgentWallet] MOCK order ${orderId} triggered`);
          return;
        }
        await this.swap({
          fromAsset: order.asset,
          toAsset: order.againstAsset,
          amount: order.amount,
          maxSlippage: order.maxSlippage,
          reason: `conditional order ${orderId} triggered at price ${quote.outputTokens / order.amount}`,
        });
      },
    );

    this.activeOrders.set(orderId, cancelWatch);
    return orderId;
  }

  cancelOrder(orderId: string): boolean {
    const cancel = this.activeOrders.get(orderId);
    if (!cancel) return false;
    cancel();
    this.activeOrders.delete(orderId);
    return true;
  }

  listActiveOrders(): string[] {
    return Array.from(this.activeOrders.keys());
  }

  // ─── Submit ─────────────────────────────────────────────────────────────────

  /**
   * Signs and submits a manifest. If the vault's daily fee cap is exhausted, retries once
   * without the vault fee lock (the agent account pays the whole fee).
   */
  protected async submitManifest(manifest: string): Promise<string> {
    try {
      return await this.radixClient.submitManifest(manifest);
    } catch (err) {
      if (!isVaultFeeCapError(err)) throw err;
      const { notarizerAddress, notarizerFeeLock, vaultFeeLock } = this.agentConfig;
      const fee = String(parseFloat(notarizerFeeLock) + parseFloat(vaultFeeLock));
      const retry = withoutVaultFeeLock(manifest, notarizerAddress, fee);
      if (!retry) throw err;
      console.warn(`[AgentWallet] Vault could not pay its part of the fee (daily cap or low XRD) — retrying with the agent account paying the fee (${fee} XRD locked).`);
      return await this.radixClient.submitManifest(retry);
    }
  }
}

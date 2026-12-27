// AgentWallet for Radix — Main Entry Point v3.0 (PolicyVault v3)
// GPL v3 License — SDK only. Contract is proprietary.

// ─── Core ─────────────────────────────────────────────────────────────────────
export { AgentWallet } from "./core/AgentWallet";
export { AGGRClient } from "./core/AGGRClient";
export { RadixClient } from "./core/RadixClient";
export { agentPreamble, vaultProof, manifestString, manifestAddress, manifestDecimal } from "./core/manifests";

// ─── Tools v1 — transferencias y swaps ───────────────────────────────────────
export {
  createAgentWalletTools,
  createGetConfigTool,
  createBalanceTool,
  createGetWhitelistTool,
  createGetQuoteTool,
  createTransferTool,
  createOwnerApprovalTool,
  createGetPendingActionTool,
  createRequestWhitelistAddTool,
  createRequestLimitsChangeTool,
  createSwapTool,
  createConditionalOrderTool,
  createCancelOrderTool,
  createListOrdersTool,
} from "./tools/LangChainTools";

// ─── MCP Tools v2 — staking, liquidez y lending ──────────────────────────────
export {
  createStakingTools,
  createStakeXrdTool,
  createUnstakeXrdTool,
  createClaimXrdTool,
  createLiquidityTools,
  createAddLiquidityTool,
  createRemoveLiquidityTool,
  createWeftLendingTools,
  createWeftSupplyTool,
  createWeftWithdrawTool,
  createWeftCreateCdpTool,
  createWeftManageCdpTool,
  createWeftCdpHealthTool,
  createWeftGetSupportedTokensTool,
  createWeftBurnCdpTool,
  createWeftCloseCdpTool,
} from "./mcp";

// ─── Tipos v1 ─────────────────────────────────────────────────────────────────
export type {
  AgentWalletConfig,
  AGGRConfig,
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
} from "./types";

// ─── Tipos MCP v2 ─────────────────────────────────────────────────────────────
export type {
  StakeParams,
  UnstakeParams,
  ClaimParams,
  StakeResult,
  Pool,
  LiquidityProtocol,
  AddLiquidityParams,
  RemoveLiquidityParams,
  LiquidityResult,
  LiquidityProvider,
} from "./mcp";

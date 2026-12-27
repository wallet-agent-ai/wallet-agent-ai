# Changelog

All notable changes to AgentWallet for Radix will be documented here.

## [3.0.1] — 2026-12-27

Liquidity fixes. No contract or web changes; vaults and `.env.agent` stay the same.

### Fixed
- **Ociswap Precision, add**: failed for every pool of the built-in list with `tick_lower (0) debe ser
  menor que tick_upper (0)`, because the current price was a fixed 0 instead of being read from the pool.
- **Ociswap Precision, ratio**: `wallet_get_pool_ratio` returned empty token addresses.
- **DefiPlaza, add with co-token**: the two amounts were swapped, so the token in shortage left the vault
  with the amount meant for the other token. The co-token amount now follows the ratio of the pool that
  receives it.
- **Caviar / Ociswap two-token pools, ratio**: reserves are read from the inner native pool.
- **Caviar QuantaSwap, add**: bins take the 0.2 % dev fee of the v3 vault into account and are rounded
  down, so they never add up to more than what the pool receives.
- **Caviar LSU Pool**: the LSULP tokens and the credit receipt are listed as one position;
  `wallet_remove_liquidity` reported them as two and could not continue.
- Small amounts were written in exponent notation (`5e-7`), which is not a valid manifest Decimal.
- Removing a position uses the exact LP balance of the ledger instead of a rounded number.
- The 1 XRD package royalty is no longer subtracted from the tokens: it is part of the transaction fee.

### Changed
- Default range of Ociswap Precision: from price / 1.2 to price × 1.2.
- Two-token pools: tokens are put in the order of the pool, and tokens that are not in it are refused.
- Gateway errors and unreadable pools stop the operation instead of continuing with default values.

### Added
- `BalanceResult.resources[].exactAmount`: full-precision balance as text.
- `examples/v3-liquidity-check.ts`: checks the liquidity tools against mainnet with previews.

---

## [3.0.0] — 2026-12-27

Requires a **PolicyVault v3** (package `package_rdx1pkt2x4g5897tvnr2z8ruzypqvvw6hue86as0c88tarfq7wscrxfmjp`).
Vaults created with v1/v2 packages keep their old code and are **not compatible** with this SDK:
create a new vault and move the funds.

### Contract (PolicyVault v3)
- Whitelist enforced: `transfer` deposits into the whitelisted account itself and returns nothing,
  so the funds cannot be redirected by the manifest.
- Limits on every outflow (`transfer`, `transfer_liquidity`), **per token** with an owner-set default.
- Daily NFT cap (`transfer_nft_liquidity`) and daily fee cap for `lock_fee` (max 10 XRD per call).
- `lock_fee`, `burn_nft`, `create_proof_*` are no longer public: agent badge / owner only.
- `request_action` / `approve_action` / `reject_action` with four kinds: Transfer, WhitelistAdd,
  SetLimits, Custom. An approved Transfer is deposited by the contract.
- Owner can add agents (`add_agent`) and deactivate them (`revoke_agent`) without redeploying.
- Dev fee 0.2 % on fungible outflows (rounded down to the token divisibility).
- Removed: `transfer_batch`, `transfer_with_owner`, `request_large_transfer`, `get_pending_transfer`,
  `approve_transfer`, `reject_transfer`, `update_limits`, `reset_daily_cap`.

### Added
- `core/manifests.ts` — shared manifest pieces: `agentPreamble`, `vaultProof`, and safe
  `manifestString` / `manifestAddress` / `manifestDecimal` / `manifestLocalId`.
- `AgentWallet.getLimits(asset)`, `getVaultConfig()`, `getTokenLimits()`, `getPendingAction()`.
- `AgentWallet.requestTransferApproval()`, `requestWhitelistAdd()`, `requestSetLimits()`,
  `requestCustomAction()`.
- Tools `wallet_get_pending_action`, `wallet_request_whitelist_add`, `wallet_request_limits_change`.
- Config `notarizerFeeLock` (default `"8"`) and `vaultFeeLock` (default `"2"`, `"0"` = the vault never
  pays fees). Only the fee actually consumed is charged. If the vault's daily fee cap is reached or it
  lacks XRD for its lock, the transaction is retried once with the agent account paying the whole fee.
- `RadixClient.submitManifest` previews every transaction and does not submit it if the preview fails,
  so predictable failures cost no fees.
- Types `VaultLimits`, `VaultConfig`, `PendingAction`.
- `scripts/admin` (repo only, not published): signs owner/admin manifests with an encrypted key.

### Changed
- Every manifest locks the vault fee **with** an agent badge proof (v3 requirement): 2 XRD from the
  vault (was 8) and 8 XRD from the agent account (was 2).
- `transfer` checks the whitelist and the limits of the asset before sending; above the
  per-transaction limit or what is left of today's cap it files an owner approval request.
- `getConfig(asset)` reads the real per-token limits; `multisigThreshold` equals `maxPerTransaction`
  (v3 has no separate threshold).
- Staking: stake / unstake use `transfer_liquidity`, claim uses `transfer_nft_liquidity`.
- Swaps use `transfer_liquidity`; the AGGR's own calls on the vault are replaced by `deposit_any`.
- WEFT: supply / withdraw / collateral use `transfer_liquidity`; create CDP gets its empty XRD bucket
  from the worktop; manage CDP takes the CDP NFT out with `transfer_nft_liquidity`, proves it from the
  bucket and returns it.
- Caviar LSU pool: the credit receipt is handled the same way as the WEFT CDP.
- `wallet_swap` and `wallet_conditional_order` stop before sending when the amount exceeds the vault
  limits (the contract would reject it and the fee would be lost).
- `waitForOwnerApproval` watches `approve_action` / `reject_action` in committed transactions only.

### Fixed
- Manifest injection: reasons and names from the agent are escaped; addresses, amounts and NFT ids
  are validated before being written into a manifest.
- Claim used `transfer_nft`, which does not exist in any deployed contract.

### Deprecated
- `requestLargeTransfer()` → use `requestTransferApproval()`.
- `getPendingTransfer()` → use `getPendingAction()`.

---

## [2.0.0] — 2026-05-29

### Added
- Caviar QuantaSwap adapter — add/remove liquidity with concentrated bins
- Ociswap PrecisionPool adapter — add/remove liquidity with tick ranges
- DefiPlaza adapter — add/remove liquidity, shortage detection, co-token support
- Caviar LSU Pool dedicated tools — `wallet_lsu_add` / `wallet_lsu_remove`
- WEFT Finance adapter — Supply, Withdraw, Create CDP, Borrow, Repay, Remove Collateral, Health
- `known-pools.ts` — single source of truth: 130 pools + 32 tokens + helpers
- `network-config.ts` — network configuration extracted from AgentWallet
- `wallet_get_pool_info` — dynamic pool info with WeightedPool vs Ociswap detection
- `wallet_get_pair_state` — DefiPlaza pair state query tool
- NFT LP receipt support for QuantaSwap and PrecisionPool remove liquidity

### Fixed
- `safeDecimal` / `safeDecimalCeil` — uses token divisibility from known-pools registry
- `wallet_balance` — returns `resources` with addresses and `nfts` with correct labels
- `wallet_remove_liquidity` — auto-detects LP token from vault, passes `lpNftId` to adapters
- Token order detection in Caviar QuantaSwap — X/Y contract order resolved from Gateway vaults
- Royalty fee (1 XRD) discounted from effective amount when token is XRD in `transfer_liquidity`
- `weftWithdraw` — correct w2-token address
- `weftManageCdp` — validates empty addresses
- CDP health timeout 15s
- NFT labels correct in balance response
- `wallet_get_pool_info` — timeout and correct WeightedPool vs Ociswap detection
- Swap `amount` / `maxSlippage` — accepts string and number
- `liquidity.ts` — migrated from 3 separate KNOWN_POOLS registries to unified KNOWN_POOLS_REGISTRY
- DefiPlaza co-token manifest — replaced `transfer_batch` with two `transfer_liquidity` calls

### Removed
- `config.ts` — eliminated, replaced by `network-config.ts`
- `KNOWN_POOLS`, `KNOWN_PRECISION_POOLS`, `KNOWN_QUANTASWAP_POOLS` — replaced by `KNOWN_POOLS_REGISTRY`

---

## [1.0.0] — 2026-05-10

### Added
- Staking adapter — Stake / Unstake XRD with validator
- Claim stake tool — claim unstaked XRD after unbonding period
- TwoPool adapter — Caviar WeightedPool add/remove liquidity
- TwoPool adapter — Ociswap BasicPool add/remove liquidity
- `wallet_lsu_add` / `wallet_lsu_remove` tools for Caviar LSU Pool
- Swap integration via AGGRClient — Astrolescent and private AGGR
- Conditional orders — price-triggered swaps
- Badge management — issue, revoke, renew agent badges
- Multi-asset support expanded: LSU tokens, DFP2, ASTRL and custom assets

### Fixed
- PolicyVault royalty handling — correct XRD deduction per operation
- RadixClient transaction polling — improved status detection
- AGGRClient — retry logic on timeout

---

## [0.1.0] — 2026-05-04

### Added
- PolicyVault Scrypto contract with multi-asset support
- NFT agent badge with expiration, revocation and renewal
- Two-level spend limits: max per transaction and daily cap
- Emergency freeze and unfreeze
- Multisig support for large transfers with owner approval
- On-chain audit log via Scrypto events
- Package royalties — 0.25 XRD per operation
- Developer fee vault — 0.20% on swaps
- AgentWallet TypeScript SDK
- AGGRClient — supports Astrolescent and private AGGR instances
- RadixClient — transaction signing and submission
- LangChain-compatible tools: balance, transfer, swap, conditional orders
- Badge management tools: issue, revoke, renew
- Multi-asset support: XRD, HUSDC, HUSDT, HWBTC, HETH
- Custom asset registration via registerAsset()
- Support for mainnet, stokenet

import type { StakeParams, UnstakeParams, ClaimParams, StakeResult } from "../types";
import {
  agentPreamble,
  vaultProof,
  manifestAddress,
  manifestDecimal,
  manifestLocalId,
} from "../../core/manifests";

// PolicyVault v3: validators are not accounts, so XRD / LSU / claim NFTs leave the vault through
// transfer_liquidity / transfer_nft_liquidity (bounded by the vault limits, never by the
// whitelist). Whatever the validator returns is deposited back into the vault with deposit_any.

const XRD_STOKENET = "resource_tdx_2_1tknxxxxxxxxxradxrdxxxxxxxxx009923554798xxxxxxxxxtfd2jc";
const XRD_MAINNET = "resource_rdx1tknxxxxxxxxxradxrdxxxxxxxxx009923554798xxxxxxxxxradxrd";

function xrdAddress(notarizerAddress: string): string {
  return notarizerAddress.includes("tdx_2") ? XRD_STOKENET : XRD_MAINNET;
}

function preamble(params: StakeParams | UnstakeParams | ClaimParams): string {
  return agentPreamble({
    vaultAddress: params.vaultAddress,
    notarizerAddress: params.notarizerAddress,
    badgeResourceAddress: params.badgeResourceAddress,
    badgeLocalId: params.badgeLocalId,
    notarizerFeeLock: params.notarizerFeeLock,
    vaultFeeLock: params.vaultFeeLock,
  });
}

function depositBackIntoVault(vaultAddress: string): string {
  return `CALL_METHOD
    Address("${vaultAddress}")
    "deposit_any"
    Expression("ENTIRE_WORKTOP")
;`;
}

export function buildStakeManifest(params: StakeParams): StakeResult {
  const validator = manifestAddress(params.validatorAddress, "validatorAddress");
  const amount = manifestDecimal(params.amount);
  const xrd = xrdAddress(params.notarizerAddress);

  // The vault keeps 0.2 % of the XRD as dev fee: the validator stakes amount × 0.998.
  const manifest = `${preamble(params)}
${vaultProof("stake_proof")}
CALL_METHOD
    Address("${params.vaultAddress}")
    "transfer_liquidity"
    Address("${validator}")
    Decimal("${amount}")
    Address("${xrd}")
    "stake xrd"
    Proof("stake_proof")
;
TAKE_ALL_FROM_WORKTOP
    Address("${xrd}")
    Bucket("xrd_bucket")
;
CALL_METHOD
    Address("${validator}")
    "stake"
    Bucket("xrd_bucket")
;
${depositBackIntoVault(params.vaultAddress)}
`;

  return {
    manifest,
    description: `Stake ${amount} XRD (minus 0.2 % vault fee) with validator ${validator.slice(0, 30)}...`,
  };
}

export function buildUnstakeManifest(params: UnstakeParams): StakeResult {
  const validator = manifestAddress(params.validatorAddress, "validatorAddress");
  const lsu = manifestAddress(params.lsuResourceAddress, "lsuResourceAddress");
  const amount = manifestDecimal(params.lsuAmount, "lsuAmount");

  // The LSU leaves through transfer_liquidity (0.2 % dev fee in LSU); the claim NFT the
  // validator returns goes back into the vault.
  const manifest = `${preamble(params)}
${vaultProof("unstake_proof")}
CALL_METHOD
    Address("${params.vaultAddress}")
    "transfer_liquidity"
    Address("${validator}")
    Decimal("${amount}")
    Address("${lsu}")
    "unstake lsu"
    Proof("unstake_proof")
;
TAKE_ALL_FROM_WORKTOP
    Address("${lsu}")
    Bucket("lsu_bucket")
;
CALL_METHOD
    Address("${validator}")
    "unstake"
    Bucket("lsu_bucket")
;
${depositBackIntoVault(params.vaultAddress)}
`;

  return {
    manifest,
    description: `Unstake ${amount} LSU (minus 0.2 % vault fee) from validator ${validator.slice(0, 30)}...`,
  };
}

export function buildClaimManifest(params: ClaimParams): StakeResult {
  const validator = manifestAddress(params.validatorAddress, "validatorAddress");
  const claimNft = manifestAddress(params.claimNftResourceAddress, "claimNftResourceAddress");
  if (!params.claimNftIds?.length) throw new Error("claimNftIds cannot be empty");

  // One transfer_nft_liquidity per claim NFT; each counts against the vault's daily NFT cap.
  const claims = params.claimNftIds
    .map((id, index) => {
      const localId = manifestLocalId(id);
      return `${vaultProof(`claim_proof_${index}`)}
CALL_METHOD
    Address("${params.vaultAddress}")
    "transfer_nft_liquidity"
    Address("${validator}")
    Address("${claimNft}")
    NonFungibleLocalId("${localId}")
    "claim xrd unbonded"
    Proof("claim_proof_${index}")
;
TAKE_ALL_FROM_WORKTOP
    Address("${claimNft}")
    Bucket("claim_nft_bucket_${index}")
;
CALL_METHOD
    Address("${validator}")
    "claim_xrd"
    Bucket("claim_nft_bucket_${index}")
;`;
    })
    .join("\n");

  const manifest = `${preamble(params)}
${claims}
${depositBackIntoVault(params.vaultAddress)}
`;

  return {
    manifest,
    description: `Claim XRD from validator ${validator.slice(0, 30)}... — ${params.claimNftIds.length} NFT(s) (each counts against the daily NFT cap)`,
  };
}

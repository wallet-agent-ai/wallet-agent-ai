// ─── Caviar QuantaSwap Adapter ────────────────────────────────────────────────
// Implementa add_liquidity y remove_liquidity para Caviar QuantaSwap.
// Concentrated liquidity con bins — similar a Ociswap PrecisionPool pero
// la liquidez se distribuye en múltiples bins en una sola TX.
//
// Package mainnet: package_rdx1p4r9rkp0cq67wmlve544zgy0l45mswn6h798qdqm47x4762h383wa3
// Blueprint: QuantaSwap
//
// Firma de add_liquidity:
//   add_liquidity(
//     bucket_x: Bucket,
//     bucket_y: Bucket,
//     bins: Array<Tuple(bin_id: U32, amount_x: Decimal, amount_y: Decimal)>
//   )
//   → devuelve NFT de posición LP (liquidity_receipt)
//
// Firma de remove_liquidity:
//   remove_liquidity(receipt_bucket: Bucket)
//   → devuelve token_x + token_y
//
// ─── Orden de tokens ──────────────────────────────────────────────────────────
// Caviar QuantaSwap define X e Y internamente — NO siempre coincide con el
// orden en que el usuario pasa los tokens. El adapter detecta el orden real
// comparando tokenAAddress con poolInfo.tokenXAddress (obtenido del Gateway
// leyendo los vaults tokens_x / tokens_y del contrato).
// Si están invertidos, se intercambian amounts y addresses antes de construir
// el manifest y calcular los bins.
//
// ─── Fees ────────────────────────────────────────────────────────────────────
// PolicyVault v3 keeps a 0.2 % dev fee of each transfer_liquidity, so the pool gets amount × 0.998.
// The bins must not add up to more than that. The 1 XRD package royalty is part of the transaction
// fee: it is not taken from the tokens.
// ─────────────────────────────────────────────────────────────────────────────

import type {
  LiquidityProvider,
  LiquidityProtocol,
  Pool,
  AddLiquidityParams,
  RemoveLiquidityParams,
  LiquidityResult,
} from "../../types";
import { KNOWN_POOLS_REGISTRY, getTokenDivisibility } from "../../known-pools.js";
import { amountAfterDevFee, fromUnits, toUnits, unitStep } from "../../../tools/utils";
import { fetchEntities, fetchVaultResources, orderTokens, requireBothAmounts } from "./gateway";
import { agentPreamble, vaultProof } from "../../../core/manifests";

// ─── Tipos internos ───────────────────────────────────────────────────────────

export interface QuantaSwapInfo {
  componentAddress: string;
  tokenXAddress: string;  // X según el contrato (tokens_x vault)
  tokenYAddress: string;  // Y según el contrato (tokens_y vault)
  lpReceiptAddress: string;
  binSpan: number;
  activeBin: number;
}

export interface BinAllocation {
  binId: number;
  amountX: string;
  amountY: string;
}

// ─── Helper: obtener info del pool dinámicamente ──────────────────────────────

export async function fetchQuantaSwapInfo(
  componentAddress: string,
  gatewayUrl: string
): Promise<QuantaSwapInfo> {
  const [item] = await fetchEntities(gatewayUrl, [componentAddress]);
  const fields: any[] = item?.details?.state?.fields ?? [];
  const getField = (name: string) => fields.find((f: any) => f.field_name === name);

  const binSpan = parseInt(getField("bin_span")?.value ?? "", 10);
  const current = getField("tick_index")?.fields?.find((f: any) => f.field_name === "current");
  const activeBin = current?.variant_name === "Some"
    ? parseInt(current?.fields?.[0]?.fields?.[0]?.value ?? "", 10)
    : NaN;
  if (!(binSpan > 0) || !(activeBin > 0)) {
    throw new Error(`Could not read the bin span / active bin of the QuantaSwap pool ${componentAddress}`);
  }

  const [tokenXAddress, tokenYAddress] = await fetchVaultResources(gatewayUrl, [
    getField("tokens_x")?.value ?? "",
    getField("tokens_y")?.value ?? "",
  ]);
  if (!tokenXAddress || !tokenYAddress) {
    throw new Error(`Could not read the tokens of the QuantaSwap pool ${componentAddress}`);
  }

  return {
    componentAddress,
    tokenXAddress,
    tokenYAddress,
    lpReceiptAddress: getField("liquidity_receipt_manager")?.value ?? "",
    binSpan,
    activeBin,
  };
}

// ─── Helper: distribución triangular ponderada ────────────────────────────────
// amountX → bins superiores al activo (solo token X)
// amountY → bins inferiores al activo (solo token Y)
// bin activo → ambos tokens con peso máximo
// Every bin is rounded DOWN, so the bins never add up to more than amountX / amountY.
export function calculateBinAllocations(
  activeBin: number,
  binSpan: number,
  amountX: number | string,
  amountY: number | string,
  binsAbove: number = 30,
  binsBelow: number = 30,
  divisibilityX: number = 8,
  divisibilityY: number = 8,
): BinAllocation[] {
  const allocations: BinAllocation[] = [];

  // Smallest amount per bin according to the divisibility of the token
  const minPerBin = (divisibility: number) => (divisibility <= 6 ? toUnits("0.01") : unitStep(divisibility));

  // Fewer bins for small amounts, so that each one gets at least the minimum
  const effectiveBins = (units: bigint, wanted: number, divisibility: number): number => {
    if (units <= 0n) return wanted;
    const affordable = units / minPerBin(divisibility) / 2n;
    return affordable >= BigInt(wanted) ? wanted : Math.max(1, Number(affordable));
  };

  const unitsX = toUnits(amountX);
  const unitsY = toUnits(amountY);
  const effectiveBinsAbove = effectiveBins(unitsX, binsAbove, divisibilityX);
  const effectiveBinsBelow = effectiveBins(unitsY, binsBelow, divisibilityY);

  // Triangular weights: n for the active bin, then n, n-1, ..., 1
  const totalWeight = (bins: number) => BigInt((bins * (bins + 1)) / 2 + bins);
  const share = (units: bigint, weight: number, bins: number, divisibility: number): string => {
    const step = unitStep(divisibility);
    return fromUnits(((units * BigInt(weight)) / totalWeight(bins) / step) * step);
  };

  // Bin activo — ambos tokens, peso máximo
  allocations.push({
    binId:   activeBin,
    amountX: share(unitsX, effectiveBinsAbove, effectiveBinsAbove, divisibilityX),
    amountY: share(unitsY, effectiveBinsBelow, effectiveBinsBelow, divisibilityY),
  });

  // Bins superiores — solo token X
  for (let i = 1; i <= effectiveBinsAbove; i++) {
    allocations.push({
      binId:   activeBin + i * binSpan,
      amountX: share(unitsX, effectiveBinsAbove + 1 - i, effectiveBinsAbove, divisibilityX),
      amountY: "0",
    });
  }

  // Bins inferiores — solo token Y
  for (let i = 1; i <= effectiveBinsBelow; i++) {
    allocations.push({
      binId:   activeBin - i * binSpan,
      amountX: "0",
      amountY: share(unitsY, effectiveBinsBelow + 1 - i, effectiveBinsBelow, divisibilityY),
    });
  }

  return allocations;
}



// ─── Adapter ──────────────────────────────────────────────────────────────────

export class CaviarQuantaSwapAdapter implements LiquidityProvider {
  readonly protocol: LiquidityProtocol = "caviar_quantaswap" as LiquidityProtocol;
  private gatewayUrl: string;

  constructor(gatewayUrl: string) {
    this.gatewayUrl = gatewayUrl;
  }

  async getPools(): Promise<Pool[]> {
    return KNOWN_POOLS_REGISTRY
      .filter(p => p.protocol === "caviar_quantaswap")
      .map(p => ({
        poolAddress:    p.address,
        name:           "Caviar QuantaSwap",
        tokenAAddress:  p.token0,
        tokenBAddress:  p.token1,
        lpTokenAddress: p.ticksKvs ?? "",
        protocol:       "caviar_quantaswap" as LiquidityProtocol,
      }));
  }

  async getPoolInfo(poolAddress: string): Promise<QuantaSwapInfo> {
    return fetchQuantaSwapInfo(poolAddress, this.gatewayUrl);
  }

  // ─── addLiquidity ───────────────────────────────────────────────────────────
  //
  // 1. Read the pool and put tokens and amounts in its X / Y order.
  // 2. Work out what reaches the pool after the 0.2 % dev fee of the vault.
  // 3. Split those amounts into bins (rounded down) and build the manifest. Whatever the pool does
  //    not use comes back to the vault.

  async addLiquidity(params: AddLiquidityParams & {
    bins?: BinAllocation[];
    binsAbove?: number;
    binsBelow?: number;
  }): Promise<LiquidityResult> {
    const {
      poolAddress,
      tokenAAddress,
      amountA,
      tokenBAddress,
      amountB,
      vaultAddress,
      notarizerAddress,
    } = params;

    const BADGE_PLACEHOLDER_RESOURCE = "AGENT_BADGE_RESOURCE_ADDRESS";
    const BADGE_PLACEHOLDER_ID       = "AGENT_BADGE_LOCAL_ID";

    requireBothAmounts(amountA, amountB);
    const poolInfo = await this.getPoolInfo(poolAddress);
    const { tokenX, amountX, tokenY, amountY, swapped } = orderTokens(
      { tokenX: poolInfo.tokenXAddress, tokenY: poolInfo.tokenYAddress },
      { token: tokenAAddress, amount: amountA },
      { token: tokenBAddress, amount: amountB },
    );
    const divX = getTokenDivisibility(tokenX);
    const divY = getTokenDivisibility(tokenY);
    const receivedX = fromUnits(amountAfterDevFee(amountX, divX));
    const receivedY = fromUnits(amountAfterDevFee(amountY, divY));

    let bins: BinAllocation[];
    let usingDefaultDistribution = false;

    if ((params as any).bins && (params as any).bins.length > 0) {
      bins = (params as any).bins;
    } else {
      usingDefaultDistribution = true;
      bins = calculateBinAllocations(
        poolInfo.activeBin,
        poolInfo.binSpan,
        receivedX,
        receivedY,
        (params as any).binsAbove ?? 30,
        (params as any).binsBelow ?? 30,
        divX,
        divY,
      );
    }

    // Filtrar bins con binId negativo o sin liquidez
    const binsManifest = bins
      .filter(b => (parseFloat(b.amountX) > 0 || parseFloat(b.amountY) > 0) && b.binId > 0)
      .map(b =>
        `        Tuple(\n            ${b.binId}u32,\n            Decimal("${b.amountX}"),\n            Decimal("${b.amountY}")\n        )`
      )
      .join(",\n");

    // bucket_x = tokenX del contrato, bucket_y = tokenY del contrato
    const manifest = `${agentPreamble({ vaultAddress: vaultAddress, notarizerAddress: notarizerAddress, badgeResourceAddress: BADGE_PLACEHOLDER_RESOURCE, badgeLocalId: BADGE_PLACEHOLDER_ID })}
CLONE_PROOF
    Proof("agent_proof")
    Proof("proof_x")
;
CALL_METHOD
    Address("${vaultAddress}")
    "transfer_liquidity"
    Address("${poolAddress}")
    Decimal("${amountX}")
    Address("${tokenX}")
    "caviar quantaswap add liquidity X"
    Proof("proof_x")
;
CALL_METHOD
    Address("${vaultAddress}")
    "transfer_liquidity"
    Address("${poolAddress}")
    Decimal("${amountY}")
    Address("${tokenY}")
    "caviar quantaswap add liquidity Y"
    Proof("agent_proof")
;
TAKE_ALL_FROM_WORKTOP
    Address("${tokenX}")
    Bucket("bucket_x")
;
TAKE_ALL_FROM_WORKTOP
    Address("${tokenY}")
    Bucket("bucket_y")
;
CALL_METHOD
    Address("${poolAddress}")
    "add_liquidity"
    Bucket("bucket_x")
    Bucket("bucket_y")
    Array<Tuple>(
${binsManifest}
    )
;
CALL_METHOD
    Address("${vaultAddress}")
    "deposit_any"
    Expression("ENTIRE_WORKTOP")
;`;

    const distDesc = usingDefaultDistribution
      ? `distribución triangular automática ±30 bins (bin activo: ${poolInfo.activeBin})`
      : `${bins.length} bins custom`;

    const orderNote = swapped ? " | tokens invertidos detectados y corregidos" : "";

    return {
      manifest,
      description:
        `Caviar QuantaSwap add_liquidity: ${receivedX} tokenX + ${receivedY} tokenY | ` +
        `${distDesc}${orderNote} | El recibo LP NFT se guardará en el vault.`,
    };
  }

  // ─── removeLiquidity ────────────────────────────────────────────────────────

  async removeLiquidity(params: RemoveLiquidityParams & {
    lpNftId?: string;
  }): Promise<LiquidityResult> {
    const {
      poolAddress,
      lpTokenAddress,
      lpAmount,
      vaultAddress,
      notarizerAddress,
    } = params;

    const BADGE_PLACEHOLDER_RESOURCE = "AGENT_BADGE_RESOURCE_ADDRESS";
    const BADGE_PLACEHOLDER_ID       = "AGENT_BADGE_LOCAL_ID";

    const nftId = (params as any).lpNftId ?? lpAmount;

    if (!nftId) {
      throw new Error(
        "Para Caviar QuantaSwap remove_liquidity necesitas el ID del NFT de recibo LP. " +
        "Usa wallet_balance para encontrarlo."
      );
    }

    const manifest = `${agentPreamble({ vaultAddress: vaultAddress, notarizerAddress: notarizerAddress, badgeResourceAddress: BADGE_PLACEHOLDER_RESOURCE, badgeLocalId: BADGE_PLACEHOLDER_ID })}
CALL_METHOD
    Address("${vaultAddress}")
    "transfer_nft_liquidity"
    Address("${poolAddress}")
    Address("${lpTokenAddress}")
    NonFungibleLocalId("${nftId}")
    "caviar quantaswap remove liquidity"
    Proof("agent_proof")
;
TAKE_ALL_FROM_WORKTOP
    Address("${lpTokenAddress}")
    Bucket("lp_bucket")
;
CALL_METHOD
    Address("${poolAddress}")
    "remove_liquidity"
    Bucket("lp_bucket")
;
CALL_METHOD
    Address("${vaultAddress}")
    "deposit_any"
    Expression("ENTIRE_WORKTOP")
;`;

    return {
      manifest,
      description:
        `Caviar QuantaSwap remove_liquidity: recibo NFT ${nftId} → tokenX + tokenY al vault`,
    };
  }
}

// ─── Instancia singleton ──────────────────────────────────────────────────────

let _quantaSwapAdapter: CaviarQuantaSwapAdapter | null = null;

export function getQuantaSwapAdapter(gatewayUrl: string): CaviarQuantaSwapAdapter {
  if (!_quantaSwapAdapter) {
    _quantaSwapAdapter = new CaviarQuantaSwapAdapter(gatewayUrl);
  }
  return _quantaSwapAdapter;
}

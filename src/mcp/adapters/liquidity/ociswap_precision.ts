// ─── Ociswap PrecisionPool Adapter ────────────────────────────────────────────
// Implementa add_liquidity y remove_liquidity para Ociswap V2 PrecisionPool.
// Concentrated liquidity — las posiciones se definen por rangos de ticks (I32).
// Las posiciones LP son NFTs del lp_manager del pool.
//
// Package mainnet: package_rdx1p5l6dp3slnh9ycd7gk700czwlck9tujn0zpdnd0efw09n2zdnn0lzx
// Blueprint: PrecisionPool
//
// Firma de add_liquidity:
//   add_liquidity(tick_lower: I32, tick_upper: I32, bucket_x: Bucket, bucket_y: Bucket)
//   → devuelve NFT posición LP + remainder de tokens
//
// Firma de remove_liquidity:
//   remove_liquidity(lp_nft_bucket: Bucket)
//   → devuelve token_x + token_y + fees acumulados
//
// ─── Cómo obtener info del pool ───────────────────────────────────────────────
// GET /state/entity/details?addresses=[component_address]
//   → state.fields:
//     - x_liquidity vault → token X address via fungible_resources
//     - y_liquidity vault → token Y address
//     - tick_spacing (U32) → múltiplo requerido para ticks
//     - price_sqrt (PreciseDecimal) → precio actual (de aquí sale el tick actual)
//     - active_tick (Option<I32>) → tick INICIALIZADO más cercano por debajo del precio; no es el
//       tick del precio actual, así que no sirve para centrar un rango
//     - lp_manager (ResourceAddress) → NFT resource de posiciones LP
//     - input_fee_rate (Decimal)
//
// ─── Fees ─────────────────────────────────────────────────────────────────────
// PolicyVault v3 keeps a 0.2 % dev fee of each transfer_liquidity. The 1 XRD package royalty is part
// of the transaction fee: it is not taken from the tokens that reach the pool.
// ─────────────────────────────────────────────────────────────────────────────

import type {
  LiquidityProvider,
  LiquidityProtocol,
  Pool,
  AddLiquidityParams,
  RemoveLiquidityParams,
  LiquidityResult,
} from "../../types";
import { KNOWN_POOLS_REGISTRY } from "../../known-pools.js";
import { fetchEntities, fetchVaultResources, orderTokens, requireBothAmounts } from "./gateway";
import { agentPreamble, vaultProof } from "../../../core/manifests";

// ─── Constantes ───────────────────────────────────────────────────────────────

/** Each tick is a price step of 0.01 % (price = 1.0001^tick). */
const TICK_BASE = 1.0001;
const MAX_TICK = 887272;
/** Default range: from price / 1.2 to price × 1.2. */
const DEFAULT_RANGE_FACTOR = 1.2;

// ─── Tipos internos ───────────────────────────────────────────────────────────

export interface PrecisionPoolInfo {
  componentAddress: string;
  tokenXAddress: string;
  tokenYAddress: string;
  lpManagerAddress: string; // NFT resource de posiciones LP
  tickSpacing: number;
  activeTick: number; // tick of the current price, computed from price_sqrt
  priceSqrt: string;
  fee: string;
}

export interface PrecisionAddLiquidityParams extends AddLiquidityParams {
  tickLower?: number; // Si no se provee: de precio / 1.2 a precio × 1.2
  tickUpper?: number;
  lpNftId?: string;   // Para remove: ID del NFT de posición e.g. "#2#"
}

// ─── Helper: obtener info del pool dinámicamente ──────────────────────────────

export async function fetchPrecisionPoolInfo(
  componentAddress: string,
  gatewayUrl: string
): Promise<PrecisionPoolInfo> {
  const [item] = await fetchEntities(gatewayUrl, [componentAddress]);
  const fields: any[] = item?.details?.state?.fields ?? [];
  const value = (name: string) => fields.find((f: any) => f.field_name === name)?.value;

  const tickSpacing = parseInt(value("tick_spacing") ?? "", 10);
  const priceSqrt = value("price_sqrt") ?? "0";
  if (!(tickSpacing > 0) || !(parseFloat(priceSqrt) > 0)) {
    throw new Error(`Could not read tick_spacing / price_sqrt of the Ociswap pool ${componentAddress}`);
  }

  const [tokenXAddress, tokenYAddress] = await fetchVaultResources(gatewayUrl, [
    value("x_liquidity") ?? "",
    value("y_liquidity") ?? "",
  ]);
  if (!tokenXAddress || !tokenYAddress) {
    throw new Error(`Could not read the tokens of the Ociswap pool ${componentAddress}`);
  }

  return {
    componentAddress,
    tokenXAddress,
    tokenYAddress,
    lpManagerAddress: value("lp_manager") ?? "",
    tickSpacing,
    activeTick: Math.floor((2 * Math.log(parseFloat(priceSqrt))) / Math.log(TICK_BASE)),
    priceSqrt,
    fee: value("input_fee_rate") ?? "0",
  };
}

// ─── Helper: default tick range ───────────────────────────────────────────────
// From price / 1.2 to price × 1.2. The range is symmetric in ticks, so both sides take the same
// value and the amounts given by wallet_get_pool_ratio leave almost no remainder.

export function getDefaultTickRange(
  currentTick: number,
  tickSpacing: number
): { tickLower: number; tickUpper: number } {
  const halfRange = Math.log(DEFAULT_RANGE_FACTOR) / Math.log(TICK_BASE);
  const limit = Math.floor(MAX_TICK / tickSpacing) * tickSpacing;

  const tickLower = Math.max(-limit, Math.floor((currentTick - halfRange) / tickSpacing) * tickSpacing);
  const tickUpper = Math.min(limit, Math.ceil((currentTick + halfRange) / tickSpacing) * tickSpacing);

  return { tickLower, tickUpper };
}

// ─── Adapter ──────────────────────────────────────────────────────────────────

export class OciswapPrecisionAdapter implements LiquidityProvider {
  readonly protocol: LiquidityProtocol = "ociswap";
  private gatewayUrl: string;

  constructor(gatewayUrl: string) {
    this.gatewayUrl = gatewayUrl;
  }

  async getPools(): Promise<Pool[]> {
    return KNOWN_POOLS_REGISTRY
      .filter(p => p.protocol === "ociswap_precision")
      .map(p => ({
        poolAddress:    p.address,
        name:           "Ociswap PrecisionPool",
        tokenAAddress:  p.token0,
        tokenBAddress:  p.token1,
        lpTokenAddress: p.ticksKvs ?? "",
        protocol:       "ociswap_precision" as LiquidityProtocol,
      }));
  }

  async getPoolInfo(poolAddress: string): Promise<PrecisionPoolInfo> {
    // Always from the ledger: the registry has neither the current price nor the tick spacing.
    return fetchPrecisionPoolInfo(poolAddress, this.gatewayUrl);
  }

  // ─── addLiquidity ───────────────────────────────────────────────────────────
  // Si el usuario no provee ticks, el rango va de precio / 1.2 a precio × 1.2.
  // El pool devuelve el remainder del token sobrante al worktop → vault.
  // La posición LP es un NFT que se deposita en el vault via deposit_any.
  // The contract rejects the buckets if they are not in its own X / Y order.

  async addLiquidity(params: AddLiquidityParams & {
    tickLower?: number;
    tickUpper?: number;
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
    const { tokenX, amountX, tokenY, amountY } = orderTokens(
      { tokenX: poolInfo.tokenXAddress, tokenY: poolInfo.tokenYAddress },
      { token: tokenAAddress, amount: amountA },
      { token: tokenBAddress, amount: amountB },
    );

    let tickLower = (params as any).tickLower;
    let tickUpper = (params as any).tickUpper;
    let usingDefaultRange = false;

    if (tickLower === undefined || tickUpper === undefined) {
      const range = getDefaultTickRange(poolInfo.activeTick, poolInfo.tickSpacing);
      tickLower = range.tickLower;
      tickUpper = range.tickUpper;
      usingDefaultRange = true;
    }

    // Validar que los ticks son múltiplos de tickSpacing
    if (tickLower % poolInfo.tickSpacing !== 0 || tickUpper % poolInfo.tickSpacing !== 0) {
      throw new Error(
        `Los ticks deben ser múltiplos de ${poolInfo.tickSpacing}. ` +
        `tick_lower=${tickLower}, tick_upper=${tickUpper}`
      );
    }

    if (tickLower >= tickUpper) {
      throw new Error(`tick_lower (${tickLower}) debe ser menor que tick_upper (${tickUpper})`);
    }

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
    "ociswap add liquidity X"
    Proof("proof_x")
;
CALL_METHOD
    Address("${vaultAddress}")
    "transfer_liquidity"
    Address("${poolAddress}")
    Decimal("${amountY}")
    Address("${tokenY}")
    "ociswap add liquidity Y"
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
    ${tickLower}i32
    ${tickUpper}i32
    Bucket("bucket_x")
    Bucket("bucket_y")
;
CALL_METHOD
    Address("${vaultAddress}")
    "deposit_any"
    Expression("ENTIRE_WORKTOP")
;`;

    const rangeDesc = usingDefaultRange
      ? `rango automático precio ÷1.2 a ×1.2 [${tickLower}, ${tickUpper}]`
      : `rango [${tickLower}, ${tickUpper}]`;

    return {
      manifest,
      description:
        `Ociswap PrecisionPool add_liquidity: ${amountX} tokenX + ${amountY} tokenY | ` +
        `${rangeDesc} | La posición LP NFT se guardará en el vault.`,
    };
  }

  // ─── removeLiquidity ────────────────────────────────────────────────────────
  // El LP es un NFT — se usa transfer_nft del vault para sacarlo.
  // El pool devuelve tokenX + tokenY + fees acumulados al worktop → vault.

  async removeLiquidity(params: RemoveLiquidityParams & {
    lpNftId?: string;
  }): Promise<LiquidityResult> {
    const {
      poolAddress,
      lpTokenAddress, // lp_manager NFT resource address
      lpAmount,       // en este caso el NFT ID e.g. "#2#"
      vaultAddress,
      notarizerAddress,
    } = params;

    const BADGE_PLACEHOLDER_RESOURCE = "AGENT_BADGE_RESOURCE_ADDRESS";
    const BADGE_PLACEHOLDER_ID       = "AGENT_BADGE_LOCAL_ID";

    // lpAmount se usa como NFT ID para PrecisionPool
    const nftId = (params as any).lpNftId ?? lpAmount;

    if (!nftId) {
      throw new Error(
        "Para Ociswap PrecisionPool remove_liquidity necesitas el ID del NFT de posición LP. " +
        "Usa wallet_balance para encontrarlo — busca tokens del resource del lp_manager."
      );
    }

    const manifest = `${agentPreamble({ vaultAddress: vaultAddress, notarizerAddress: notarizerAddress, badgeResourceAddress: BADGE_PLACEHOLDER_RESOURCE, badgeLocalId: BADGE_PLACEHOLDER_ID })}
CALL_METHOD
    Address("${vaultAddress}")
    "transfer_nft_liquidity"
    Address("${poolAddress}")
    Address("${lpTokenAddress}")
    NonFungibleLocalId("${nftId}")
    "ociswap remove liquidity"
    Proof("agent_proof")
;
TAKE_NON_FUNGIBLES_FROM_WORKTOP
    Address("${lpTokenAddress}")
    Array<NonFungibleLocalId>(NonFungibleLocalId("${nftId}"))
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
        `Ociswap PrecisionPool remove_liquidity: posición NFT ${nftId} → tokenX + tokenY + fees al vault`,
    };
  }
}

// ─── Instancia singleton ──────────────────────────────────────────────────────

let _precisionAdapter: OciswapPrecisionAdapter | null = null;

export function getPrecisionAdapter(gatewayUrl: string): OciswapPrecisionAdapter {
  if (!_precisionAdapter) {
    _precisionAdapter = new OciswapPrecisionAdapter(gatewayUrl);
  }
  return _precisionAdapter;
}

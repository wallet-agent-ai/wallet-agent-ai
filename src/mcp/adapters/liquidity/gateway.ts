// ─── Gateway helpers shared by the liquidity adapters and tools ───────────────

const GATEWAY_TIMEOUT_MS = 15000;

/** POST /state/entity/details. Throws on timeout or HTTP error instead of returning empty data. */
export async function fetchEntities(
  gatewayUrl: string,
  addresses: string[],
  options: Record<string, unknown> = {},
): Promise<any[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GATEWAY_TIMEOUT_MS);
  try {
    const res = await fetch(`${gatewayUrl}/state/entity/details`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ addresses, ...options }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Gateway HTTP ${res.status} reading ${addresses.join(", ")}`);
    const data = (await res.json()) as any;
    return data?.items ?? [];
  } catch (err: any) {
    if (err?.name === "AbortError") throw new Error(`Gateway did not answer in ${GATEWAY_TIMEOUT_MS / 1000}s`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** Resource held by each internal vault, in the order asked. "" if it cannot be read. */
export async function fetchVaultResources(gatewayUrl: string, vaults: string[]): Promise<string[]> {
  if (vaults.some((v) => !v)) return vaults.map(() => "");
  const items = await fetchEntities(gatewayUrl, vaults);
  return vaults.map((vault) => {
    const item = items.find((i: any) => i.address === vault);
    // The Gateway reports the resource of an internal vault in `details.resource_address`.
    return item?.details?.resource_address ?? item?.fungible_resources?.items?.[0]?.resource_address ?? "";
  });
}

/** Fungible reserves (resource address → amount) owned directly by a pool or component. */
export async function fetchReserves(gatewayUrl: string, address: string): Promise<Map<string, number>> {
  const [item] = await fetchEntities(gatewayUrl, [address], { aggregation_level: "Vault" });
  const reserves = new Map<string, number>();
  for (const f of item?.fungible_resources?.items ?? []) {
    const total = (f.vaults?.items ?? []).reduce((sum: number, v: any) => sum + parseFloat(v.amount ?? "0"), 0);
    reserves.set(f.resource_address, total);
  }
  return reserves;
}

export interface OrderedTokens {
  tokenX: string;
  amountX: string;
  tokenY: string;
  amountY: string;
  /** True if the caller passed the tokens in the opposite order to the pool. */
  swapped: boolean;
}

/** Puts tokens and amounts in the X / Y order of the pool. Throws if a token is not in the pool. */
export function orderTokens(
  pool: { tokenX: string; tokenY: string },
  a: { token: string; amount: string },
  b: { token: string; amount: string },
): OrderedTokens {
  if (a.token === pool.tokenX && b.token === pool.tokenY) {
    return { tokenX: a.token, amountX: a.amount, tokenY: b.token, amountY: b.amount, swapped: false };
  }
  if (a.token === pool.tokenY && b.token === pool.tokenX) {
    return { tokenX: b.token, amountX: b.amount, tokenY: a.token, amountY: a.amount, swapped: true };
  }
  throw new Error(
    `Tokens do not match the pool. Pool: ${pool.tokenX} / ${pool.tokenY}. Received: ${a.token} / ${b.token}.`,
  );
}

/** Throws unless both amounts are greater than zero. */
export function requireBothAmounts(amountA: string | undefined, amountB: string | undefined): void {
  if (!(parseFloat(amountA ?? "0") > 0) || !(parseFloat(amountB ?? "0") > 0)) {
    throw new Error(`This pool needs both tokens with an amount greater than 0 (received ${amountA} and ${amountB}).`);
  }
}

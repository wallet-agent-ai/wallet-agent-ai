#!/usr/bin/env -S npx tsx
/**
 * wallet-agent-ai — admin CLI (package owner only, NOT published to npm).
 *
 * Signs and submits manifests with the ADMIN key (the dApp definition account that holds the
 * package owner badge). The admin key lives encrypted in ~/.agent-wallet/admin.json only while
 * you need it: `key set` puts it there, `key remove` deletes it.
 *
 * Usage (from the repo root):
 *   npm run admin -- key set   [--network mainnet] [--expect account_rdx1...]
 *   npm run admin -- key show
 *   npm run admin -- key remove
 *   npm run admin -- submit  <file.rtm> [--var NAME=value ...] [--yes]
 *   npm run admin -- publish <file.wasm> <file.rpd> [--owner-badge resource_rdx1...] [--yes]
 *
 * Every transaction is previewed on the Gateway first (status, fee, new entities) and only sent
 * after you confirm. The fee is locked automatically from the admin account unless the manifest
 * already contains a "lock_fee" instruction.
 *
 * Manifest variables: ${NAME} is replaced by, in increasing priority:
 *   built-ins (ADMIN_ACCOUNT, NETWORK)  <  scripts/admin/vars.<network>.json  <  --var NAME=value
 * Any ${NAME} left unresolved aborts the command before anything is signed.
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as crypto from "crypto";
import {
  PrivateKey,
  RadixEngineToolkit,
  TransactionBuilder,
  TransactionHeader,
  TransactionManifest,
  ManifestSborStringRepresentation,
  generateRandomNonce,
  hash,
} from "@steleaio/radix-engine-toolkit";
import { Keystore, KeystoreData } from "../../src/keystore/Keystore";
import { getNetworkConfig, NetworkConfig } from "../../src/network-config";

// ─── Paths and types ───────────────────────────────────────────────────────────

const ADMIN_FILE = path.join(os.homedir(), ".agent-wallet", "admin.json");
const VARS_DIR = __dirname;

interface AdminKeyFile extends KeystoreData {
  network: string;
  publicKeyHex: string;
  createdAt: string;
}

interface PreviewResult {
  status: string;
  errorMessage?: string;
  feeXrd: number;
  newEntities: string[];
}

// ─── Small helpers ─────────────────────────────────────────────────────────────

function fail(message: string): never {
  console.error(`\n✖ ${message}`);
  process.exit(1);
}

function parseArgs(argv: string[]): { positional: string[]; flags: Record<string, string[]> } {
  const positional: string[] = [];
  const flags: Record<string, string[]> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const name = a.slice(2);
      const next = argv[i + 1];
      const value = next !== undefined && !next.startsWith("--") ? (i++, next) : "true";
      (flags[name] ??= []).push(value);
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function flag(flags: Record<string, string[]>, name: string): string | undefined {
  return flags[name]?.[flags[name].length - 1];
}

/** Input read but not consumed yet (piped input can deliver several lines in one chunk). */
let pendingInput = "";

/** Reads one line from the terminal. With hidden=true the typed characters are not echoed. */
function prompt(question: string, hidden = false): Promise<string> {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stdout.write(question);
    if (!hidden || !stdin.isTTY) {
      const takeLine = (): boolean => {
        const nl = pendingInput.indexOf("\n");
        if (nl < 0) return false;
        const line = pendingInput.slice(0, nl).replace(/\r$/, "");
        pendingInput = pendingInput.slice(nl + 1);
        if (hidden) process.stdout.write("\n");
        resolve(line);
        return true;
      };
      if (takeLine()) return;
      const onEnd = () => fail("Input closed before an answer was given. Nothing was saved or sent.");
      const onData = (chunk: Buffer) => {
        pendingInput += chunk.toString("utf8");
        if (takeLine()) {
          stdin.removeListener("data", onData);
          stdin.removeListener("end", onEnd);
          stdin.pause();
        }
      };
      stdin.resume();
      stdin.on("data", onData);
      stdin.once("end", onEnd);
      return;
    }
    let value = "";
    stdin.setRawMode(true);
    stdin.resume();
    const onKey = (key: Buffer) => {
      const s = key.toString("utf8");
      for (const ch of s) {
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.removeListener("data", onKey);
          process.stdout.write("\n");
          resolve(value);
          return;
        }
        if (ch === "\u0003") {
          // Ctrl+C
          stdin.setRawMode(false);
          process.stdout.write("\n");
          process.exit(130);
        }
        if (ch === "\u007f" || ch === "\b") {
          value = value.slice(0, -1);
        } else {
          value += ch;
        }
      }
    };
    stdin.on("data", onKey);
  });
}

async function confirm(question: string, autoYes: boolean): Promise<boolean> {
  if (autoYes) return true;
  const answer = (await prompt(`${question} (y/N) `)).trim().toLowerCase();
  return answer === "y" || answer === "yes" || answer === "s" || answer === "si" || answer === "sí";
}

function dashboardUrl(network: string, address: string): string {
  const base = network === "stokenet" ? "https://stokenet-dashboard.radixdlt.com" : "https://dashboard.radixdlt.com";
  const kind = address.startsWith("package_")
    ? "package"
    : address.startsWith("resource_")
      ? "resource"
      : address.startsWith("account_")
        ? "account"
        : address.startsWith("txid_")
          ? "transaction"
          : "component";
  return `${base}/${kind}/${address}`;
}

// ─── Admin key file ────────────────────────────────────────────────────────────

async function deriveAddress(privateKeyHex: string, networkId: number): Promise<{ address: string; publicKeyHex: string }> {
  const key = new PrivateKey.Ed25519(privateKeyHex);
  const address = await RadixEngineToolkit.Derive.virtualAccountAddressFromPublicKey(key.publicKey(), networkId);
  return { address, publicKeyHex: key.publicKeyHex() };
}

function loadAdminFile(): AdminKeyFile {
  if (!fs.existsSync(ADMIN_FILE)) {
    fail(`No admin key at ${ADMIN_FILE}. Put it there first:  npm run admin -- key set`);
  }
  return JSON.parse(fs.readFileSync(ADMIN_FILE, "utf-8")) as AdminKeyFile;
}

/** Decrypts the admin key and checks it still derives the account stored at `key set` time. */
async function unlockAdmin(): Promise<{ file: AdminKeyFile; privateKeyHex: string; network: NetworkConfig }> {
  const file = loadAdminFile();
  const network = getNetworkConfig(file.network);
  const password = await prompt(`Admin password for ${file.address}: `, true);
  let privateKeyHex: string;
  try {
    privateKeyHex = Keystore.decrypt(file, password);
  } catch {
    fail("Wrong password (or admin.json is corrupt).");
  }
  const { address } = await deriveAddress(privateKeyHex, network.networkId);
  if (address !== file.address) {
    fail(`The decrypted key derives ${address}, not ${file.address}. Aborting.`);
  }
  return { file, privateKeyHex, network };
}

async function keySet(flags: Record<string, string[]>): Promise<void> {
  const networkName = flag(flags, "network") ?? "mainnet";
  const network = getNetworkConfig(networkName);
  const expected = flag(flags, "expect");
  console.log(`Admin key file: ${ADMIN_FILE}`);
  if (!process.stdin.isTTY) {
    console.log("⚠ stdin is not a terminal: typed input will be visible. Run it in a normal terminal.");
  }

  if (fs.existsSync(ADMIN_FILE)) {
    const existing = JSON.parse(fs.readFileSync(ADMIN_FILE, "utf-8")) as AdminKeyFile;
    if (!(await confirm(`An admin key for ${existing.address} already exists. Replace it?`, false))) return;
  }

  const privateKeyHex = (await prompt("Admin private key (Ed25519, 64 hex chars, hidden): ", true)).trim().replace(/^0x/, "");
  if (!/^[0-9a-fA-F]{64}$/.test(privateKeyHex)) fail("The private key must be exactly 64 hexadecimal characters.");

  const { address, publicKeyHex } = await deriveAddress(privateKeyHex, network.networkId);
  console.log(`\nThis key controls: ${address}  (${networkName})`);
  if (expected && expected !== address) fail(`Expected ${expected}. Not saved.`);
  if (!expected && !(await confirm("Is this your admin (dApp definition) account?", false))) fail("Not saved.");

  const password = await prompt("New password for admin.json (min 12 chars, hidden): ", true);
  if (password.length < 12) fail("Password too short (min 12 characters).");
  const again = await prompt("Repeat password: ", true);
  if (again !== password) fail("Passwords do not match.");

  const data: AdminKeyFile = {
    version: 1,
    address,
    network: networkName,
    publicKeyHex,
    createdAt: new Date().toISOString(),
    ...Keystore.encrypt(privateKeyHex, password),
  };
  try {
    fs.mkdirSync(path.dirname(ADMIN_FILE), { recursive: true, mode: 0o700 });
    fs.writeFileSync(ADMIN_FILE, JSON.stringify(data, null, 2), { mode: 0o600 });
  } catch (e) {
    fail(`Could not write ${ADMIN_FILE}: ${e instanceof Error ? e.message : String(e)}`);
  }
  // Read it back: the file must exist and decrypt to the same key with the password just set.
  const check = JSON.parse(fs.readFileSync(ADMIN_FILE, "utf-8")) as AdminKeyFile;
  if (check.address !== address || Keystore.decrypt(check, password) !== privateKeyHex) {
    fail(`${ADMIN_FILE} was written but does not read back correctly. Run key set again.`);
  }
  console.log(`\n✔ Admin key saved (encrypted) and verified in ${ADMIN_FILE}`);
  console.log("  Remove it when you are done:  npm run admin -- key remove");
}

function keyShow(): void {
  if (!fs.existsSync(ADMIN_FILE)) {
    console.log("No admin key stored.");
    return;
  }
  const f = JSON.parse(fs.readFileSync(ADMIN_FILE, "utf-8")) as AdminKeyFile;
  console.log(`Admin account: ${f.address}\nNetwork:       ${f.network}\nStored since:  ${f.createdAt}\nFile:          ${ADMIN_FILE}`);
}

async function keyRemove(): Promise<void> {
  if (!fs.existsSync(ADMIN_FILE)) {
    console.log("No admin key stored.");
    return;
  }
  const size = fs.statSync(ADMIN_FILE).size;
  fs.writeFileSync(ADMIN_FILE, crypto.randomBytes(size)); // overwrite before unlinking
  fs.unlinkSync(ADMIN_FILE);
  console.log(`✔ Admin key removed (${ADMIN_FILE}).`);
}

// ─── Manifest variables ────────────────────────────────────────────────────────

function loadVars(networkName: string, adminAccount: string, flags: Record<string, string[]>): Record<string, string> {
  const vars: Record<string, string> = { ADMIN_ACCOUNT: adminAccount, NETWORK: networkName };
  const varsFile = path.join(VARS_DIR, `vars.${networkName}.json`);
  if (fs.existsSync(varsFile)) {
    const fileVars = JSON.parse(fs.readFileSync(varsFile, "utf-8")) as Record<string, string>;
    for (const [k, v] of Object.entries(fileVars)) if (!k.startsWith("_")) vars[k] = String(v);
  }
  for (const kv of flags["var"] ?? []) {
    const eq = kv.indexOf("=");
    if (eq <= 0) fail(`Bad --var "${kv}". Use --var NAME=value`);
    vars[kv.slice(0, eq)] = kv.slice(eq + 1);
  }
  return vars;
}

function applyVars(manifest: string, vars: Record<string, string>): string {
  const out = manifest.replace(/\$\{([A-Z0-9_]+)\}/g, (m, name: string) => (name in vars ? vars[name] : m));
  const unresolved = [...new Set(out.match(/\$\{[A-Z0-9_]+\}/g) ?? [])];
  if (unresolved.length) fail(`Unresolved variables: ${unresolved.join(", ")}  (use --var NAME=value or vars.<network>.json)`);
  return out;
}

// ─── Gateway ───────────────────────────────────────────────────────────────────

async function gateway<T = any>(network: NetworkConfig, route: string, body: unknown): Promise<T> {
  const res = await fetch(`${network.gatewayUrl}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": "wallet-agent-ai-admin" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    fail(`Gateway ${route} returned non-JSON (HTTP ${res.status}): ${text.slice(0, 300)}`);
  }
  if (!res.ok) fail(`Gateway ${route} HTTP ${res.status}: ${JSON.stringify(data).slice(0, 800)}`);
  return data as T;
}

async function currentEpoch(network: NetworkConfig): Promise<number> {
  const s = await gateway(network, "/status/gateway-status", {});
  return s.ledger_state.epoch as number;
}

function sumFees(feeSummary: Record<string, unknown> | undefined): number {
  if (!feeSummary) return 0;
  return Object.entries(feeSummary)
    .filter(([k]) => k.startsWith("xrd_total_"))
    .reduce((acc, [, v]) => acc + Number(v ?? 0), 0);
}

async function preview(
  network: NetworkConfig,
  manifest: string,
  blobs: Uint8Array[],
  publicKeyHex: string,
  useFreeCredit: boolean,
): Promise<PreviewResult> {
  const epoch = await currentEpoch(network);
  const r = await gateway(network, "/transaction/preview", {
    manifest,
    blobs_hex: blobs.map((b) => Buffer.from(b).toString("hex")),
    start_epoch_inclusive: epoch,
    end_epoch_exclusive: epoch + 10,
    notary_public_key: { key_type: "EddsaEd25519", key_hex: publicKeyHex },
    notary_is_signatory: true,
    tip_percentage: 0,
    nonce: generateRandomNonce(),
    signer_public_keys: [],
    flags: { use_free_credit: useFreeCredit, assume_all_signature_proofs: false, skip_epoch_check: false },
  });
  const receipt = r.receipt ?? {};
  const newEntities: string[] = (receipt.state_updates?.new_global_entities ?? []).map(
    (e: any) => e.entity_address as string,
  );
  return {
    status: String(receipt.status),
    errorMessage: receipt.error_message,
    feeXrd: sumFees(receipt.fee_summary),
    newEntities,
  };
}

// ─── Build, sign, submit ───────────────────────────────────────────────────────

/** Makes Radix Engine Toolkit errors readable (keeps only the toolkit's own error text). */
function toolkitError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  const i = msg.indexOf("response is");
  return i >= 0 ? msg.slice(i + "response is".length).trim() : msg;
}

/**
 * Builds, notarizes and compiles the transaction locally. This is also the syntax check: the
 * local toolkit compiles the text manifest, so a manifest it cannot parse fails here, before any
 * preview or submit.
 */
async function buildSigned(
  network: NetworkConfig,
  privateKeyHex: string,
  manifestText: string,
  blobs: Uint8Array[],
): Promise<{ intentHash: string; compiled: Uint8Array }> {
  const key = new PrivateKey.Ed25519(privateKeyHex);
  const epoch = await currentEpoch(network);
  const header: TransactionHeader = {
    networkId: network.networkId,
    startEpochInclusive: epoch,
    endEpochExclusive: epoch + 10,
    nonce: generateRandomNonce(),
    notaryPublicKey: key.publicKey(),
    notaryIsSignatory: true,
    tipPercentage: 0,
  };
  const manifest: TransactionManifest = { instructions: { kind: "String", value: manifestText }, blobs };
  try {
    const tx = await TransactionBuilder.new().then((b) => b.header(header).manifest(manifest).notarize(key));
    const intentHash = (await RadixEngineToolkit.NotarizedTransaction.intentHash(tx)).id;
    const compiled = await RadixEngineToolkit.NotarizedTransaction.compile(tx);
    return { intentHash, compiled };
  } catch (e) {
    fail(`The manifest does not compile (nothing was sent):\n  ${toolkitError(e)}`);
  }
}

async function submitCompiled(network: NetworkConfig, intentHash: string, compiled: Uint8Array): Promise<string> {
  await gateway(network, "/transaction/submit", { notarized_transaction_hex: Buffer.from(compiled).toString("hex") });
  console.log(`  submitted ${intentHash}, waiting for commit...`);

  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    const s = await gateway(network, "/transaction/status", { intent_hash: intentHash });
    const status = s.intent_status ?? s.status;
    if (status === "CommittedSuccess") return intentHash;
    if (status === "CommittedFailure" || status === "PermanentlyRejected") {
      fail(`Transaction ${intentHash} ${status}: ${s.error_message ?? JSON.stringify(s).slice(0, 500)}`);
    }
  }
  fail(`Transaction ${intentHash} not committed after 120 s — check it on the dashboard.`);
}

async function committedNewEntities(network: NetworkConfig, intentHash: string): Promise<string[]> {
  const d = await gateway(network, "/transaction/committed-details", {
    intent_hash: intentHash,
    opt_ins: { receipt_state_changes: true },
  });
  return (d.transaction?.receipt?.state_updates?.new_global_entities ?? []).map((e: any) => e.entity_address as string);
}

/**
 * Preview → (auto lock_fee) → preview again → confirm → submit → print new entities.
 */
async function runTransaction(
  label: string,
  manifestText: string,
  blobs: Uint8Array[],
  autoYes: boolean,
  unlocked: { file: AdminKeyFile; privateKeyHex: string; network: NetworkConfig },
): Promise<void> {
  const { file, privateKeyHex, network } = unlocked;
  let manifest = manifestText.trim() + "\n";

  if (!/"lock_fee"/.test(manifest)) {
    // Local compile check, then a 1st preview with free credit only to measure the fee.
    await buildSigned(network, privateKeyHex, manifest, blobs);
    const estimate = await preview(network, manifest, blobs, file.publicKeyHex, true);
    if (estimate.status !== "Succeeded") {
      fail(`Preview failed (${estimate.status}): ${estimate.errorMessage ?? "no message"}`);
    }
    const lock = Math.ceil((estimate.feeXrd * 1.25 + 0.5) * 100) / 100;
    manifest = `CALL_METHOD\n    Address("${file.address}")\n    "lock_fee"\n    Decimal("${lock}")\n;\n` + manifest;
  }

  // Compile locally first; the same compiled transaction is the one submitted after the preview.
  const signed = await buildSigned(network, privateKeyHex, manifest, blobs);
  const p = await preview(network, manifest, blobs, file.publicKeyHex, false);
  console.log(`\n── ${label} ─────────────────────────────`);
  console.log(manifest.length > 4000 ? manifest.slice(0, 1500) + "\n  [... long manifest, middle omitted ...]\n" + manifest.slice(-800) : manifest);
  console.log(`Signer:        ${file.address}`);
  console.log(`Network:       ${file.network}`);
  console.log(`Preview:       ${p.status}${p.errorMessage ? " — " + p.errorMessage : ""}`);
  console.log(`Estimated fee: ${p.feeXrd.toFixed(4)} XRD`);
  if (p.newEntities.length) console.log(`New entities:  ${p.newEntities.join("\n               ")}  (addresses are final only after commit)`);
  if (p.status !== "Succeeded") fail("Preview did not succeed. Nothing was sent.");

  if (!(await confirm(`\nSign and submit to ${file.network}?`, autoYes))) {
    console.log("Cancelled. Nothing was sent.");
    return;
  }
  const intentHash = await submitCompiled(network, signed.intentHash, signed.compiled);
  console.log(`\n✔ Committed: ${intentHash}\n  ${dashboardUrl(file.network, intentHash)}`);
  const created = await committedNewEntities(network, intentHash);
  for (const a of created) console.log(`  created: ${a}\n           ${dashboardUrl(file.network, a)}`);
}

// ─── Commands ──────────────────────────────────────────────────────────────────

async function cmdSubmit(positional: string[], flags: Record<string, string[]>): Promise<void> {
  const file = positional[0];
  if (!file) fail("Usage: npm run admin -- submit <file.rtm> [--var NAME=value ...] [--yes]");
  if (!fs.existsSync(file)) fail(`File not found: ${file}`);

  const unlocked = await unlockAdmin();
  const vars = loadVars(unlocked.file.network, unlocked.file.address, flags);
  const manifest = applyVars(fs.readFileSync(file, "utf-8"), vars);
  await runTransaction(path.basename(file), manifest, [], flag(flags, "yes") === "true", unlocked);
}

async function cmdPublish(positional: string[], flags: Record<string, string[]>): Promise<void> {
  const [wasmPath, rpdPath] = positional;
  if (!wasmPath || !rpdPath) fail("Usage: npm run admin -- publish <file.wasm> <file.rpd> [--owner-badge resource_rdx1...] [--yes]");
  for (const p of [wasmPath, rpdPath]) if (!fs.existsSync(p)) fail(`File not found: ${p}`);

  const unlocked = await unlockAdmin();
  const vars = loadVars(unlocked.file.network, unlocked.file.address, flags);
  const ownerBadge = flag(flags, "owner-badge") ?? vars["OWNER_BADGE"];
  if (!ownerBadge || !ownerBadge.startsWith("resource_")) {
    fail("Owner badge missing: pass --owner-badge resource_rdx1... or set OWNER_BADGE in vars.<network>.json");
  }

  const wasm = new Uint8Array(fs.readFileSync(wasmPath));
  const rpd = new Uint8Array(fs.readFileSync(rpdPath));
  const codeHash = Buffer.from(hash(wasm)).toString("hex");
  // The .rpd file is the manifest-SBOR encoded PackageDefinition (scrypto-compiler: manifest_encode).
  const definition = await RadixEngineToolkit.ManifestSbor.decodeToString(
    rpd,
    unlocked.network.networkId,
    ManifestSborStringRepresentation.ManifestString,
  );

  // Owner role: Updatable(Protected(Require(Resource(ownerBadge)))) — same shape as the current
  // package (owner = badge, updatable by owner). Numeric discriminators avoid enum-name differences.
  const manifest = `
PUBLISH_PACKAGE_ADVANCED
    Enum<2u8>(
        Enum<2u8>(
            Enum<0u8>(
                Enum<0u8>(
                    Enum<1u8>(
                        Address("${ownerBadge}")
                    )
                )
            )
        )
    )
    ${definition}
    Blob("${codeHash}")
    Map<String, Tuple>()
    Enum<0u8>()
;
`;
  console.log(`WASM: ${wasmPath} (${wasm.length} bytes, blake2b ${codeHash})`);
  console.log(`RPD:  ${rpdPath} (${rpd.length} bytes)`);
  console.log(`Owner badge: ${ownerBadge}`);
  await runTransaction("publish package", manifest, [wasm], flag(flags, "yes") === "true", unlocked);
  console.log("\nNext: set the package metadata →  npm run admin -- submit scripts/admin/manifests/set-package-metadata.rtm --var PACKAGE=<new package>");
}

async function main(): Promise<void> {
  const [command, sub, ...rest] = process.argv.slice(2);
  if (command === "key") {
    const { flags } = parseArgs(rest);
    if (sub === "set") return keySet(flags);
    if (sub === "show") return keyShow();
    if (sub === "remove") return keyRemove();
    fail("Usage: npm run admin -- key set|show|remove");
  }
  const { positional, flags } = parseArgs([sub, ...rest].filter((x) => x !== undefined));
  if (command === "submit") return cmdSubmit(positional, flags);
  if (command === "publish") return cmdPublish(positional, flags);
  console.log(fs.readFileSync(__filename, "utf-8").split("*/")[0].replace(/^#!.*\n\/\*\*?/, "").replace(/^ \* ?/gm, ""));
  process.exit(command ? 1 : 0);
}

main().catch((e) => fail(e instanceof Error ? e.message : String(e)));

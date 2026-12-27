# Admin CLI (package owner only)

Signs and submits transactions with the **admin key**: the dApp definition account that holds the
package owner badge. It is not part of the npm package (`files` in `package.json` only publishes
`dist/`), so SDK users never see it.

## The admin key: only while you need it

```bash
npm run admin -- key set      # asks for the private key (hex) and a password, stores it encrypted
npm run admin -- key show     # which account is stored
npm run admin -- key remove   # overwrites and deletes the file
```

- Stored in `~/.agent-wallet/admin.json` (AES-256-GCM + scrypt, same scheme as the agent keystore,
  file mode 600). It is a different file from the agent keystore (`keystore.json`).
- `key set` shows the account the key controls before saving. With `--expect account_rdx1...` it
  refuses to save a key for any other account.
- Every command decrypts the key and checks it still derives the same account before signing.

## Submitting a manifest

```bash
npm run admin -- submit scripts/admin/manifests/<file>.rtm [--var NAME=value ...] [--yes]
```

1. Replaces `${NAME}` variables: built-ins (`ADMIN_ACCOUNT`, `NETWORK`), then
   `scripts/admin/vars.<network>.json`, then `--var` (highest priority). Any unresolved variable
   aborts before signing.
2. Compiles the transaction locally (a manifest the toolkit cannot parse fails here).
3. If the manifest has no `lock_fee`, measures the fee with a free-credit preview and locks
   `fee × 1.25 + 0.5` XRD from the admin account.
4. Previews it on the Gateway and shows the manifest, status, fee and new entities.
5. Asks for confirmation (`--yes` skips it), submits the same compiled transaction and prints the
   entities it created, with dashboard links.

## Publishing a new package version

```bash
scrypto build
npm run admin -- publish target/wasm32-unknown-unknown/release/policy_vault.wasm \
                         target/wasm32-unknown-unknown/release/policy_vault.rpd
```

- Owner role: `OWNER_BADGE` (proofs use its id `OWNER_BADGE_ID`, `#0#` on mainnet) from `vars.<network>.json` (or `--owner-badge`), updatable by the
  owner, the same as the current package.
- The preview shows the real fee before anything is sent. Publishing costs much more than a normal
  transaction: make sure the admin account has enough XRD.
- Then set the metadata (below) and update `PACKAGE` in `vars.<network>.json`.

## Manifests

| File | What it does |
|---|---|
| `instantiate-collector.rtm` | New `DevFeeCollector` from `PACKAGE`, owned by `OWNER_BADGE` |
| `set-package-metadata.rtm` | `name`, `description`, `tags`, `dapp_definition` of `PACKAGE` |
| `claim-entities.rtm` | **Replaces** `claimed_entities` of the dApp definition account |
| `withdraw-collector-fees.rtm` | All fees of `ASSET` (default XRD) from `DEV_FEE_COLLECTOR` |
| `claim-package-royalties.rtm` | Package royalties into the admin account |
| `instantiate-vault.rtm` | New PolicyVault (owner badge to the admin account); needs `--var AGENT_ACCOUNT=...` |
| `fund-vault.rtm` | Deposits XRD from the admin account into a vault (`--var VAULT=... --var AMOUNT=...`) |
| `add-to-whitelist.rtm` | Owner whitelists an account directly (`--var VAULT=... --var VAULT_OWNER_BADGE=... --var WL_NAME=... --var WL_ADDRESS=...`) |
| `approve-action.rtm` / `reject-action.rtm` | Owner approves / rejects a vault's pending action (`--var VAULT=... --var VAULT_OWNER_BADGE=...`) |

Examples:

```bash
npm run admin -- submit scripts/admin/manifests/set-package-metadata.rtm --var PACKAGE_NAME="Agent Wallet Ai Package V5.0"
npm run admin -- submit scripts/admin/manifests/withdraw-collector-fees.rtm --var ASSET=resource_rdx1...
```

Any other `.rtm` file works the same way. Metadata enum names accepted by the local toolkit are
`Metadata::String`, `Metadata::StringArray`, `Metadata::Address`, `Metadata::AddressArray`, …
(`Metadata::GlobalAddress` is **not** a valid name).

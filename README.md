# Clanker Legacy Rewards

Scan, claim, and swap **legacy (v0–v3.1) Clanker creator fees** for a given creator address on Base — using [Bankr](https://bankr.bot) to sign and submit transactions, so you never need to export a raw private key.

## Background

Clanker tokens deployed before the current version accrue creator fees through a separate mechanism from the standard LP fee-sharing used today: a contract called `ClankerSafeErc20Spender` holds accumulated fees **in the token itself** (not WETH) for each legacy token, gated by a Merkle-proof-based creator registry. Claiming requires:

1. `initializeTokenCreator(token, newCreator, proof)` — a one-time registration per token, authenticated against a Merkle root built from Clanker's published creator snapshot (bundled with the `clanker-sdk` npm package).
2. `tokenCreatorTransfer(safe, token, recipient)` — moves the accumulated balance from whichever Safe wallet holds it to your recipient address.

There's no on-chain registry mapping each token to its Safe, so this repo discovers the correct Safe empirically (see `KNOWN_SAFES` in `scan-legacy-rewards.mjs`) by checking which one actually holds a nonzero balance.

## What's in here

| Script | Purpose |
|---|---|
| `scan-legacy-rewards.mjs` | Read-only. Finds every legacy token recorded for `CREATOR_ADDRESS`, checks live on-chain state, computes Merkle proofs, and reports what's actually claimable. No wallet or API key needed. |
| `claim-legacy-rewards.mjs` | Submits the real `initializeTokenCreator` + `tokenCreatorTransfer` transactions for everything the scan found, via Bankr's Wallet API. Idempotent — safe to re-run, it skips anything already done. |
| `swap-to-eth.mjs` | Swaps claimed token balances to ETH via Bankr's Agent API, which routes through Uniswap and — importantly — refuses tokens with no real liquidity rather than executing a near-worthless swap. |
| `force-swap.mjs` | For tokens you've already confirmed are illiquid but still want swapped anyway. Bypasses Bankr's safety check and swaps directly via Uniswap V3 `SwapRouter02` with **zero slippage protection**. Only use this on tokens you've already verified are effectively worthless — see warning in the file. |

## Setup

```bash
npm install
```

You'll need a [Bankr](https://bankr.bot/api) API key:
- **Wallet API** access, **read-write** (not the read-only default) — required for `claim`, `swap`, and `force-swap`.
- **Agent API** access — required only for `swap-to-eth.mjs` (the Uniswap-routed swap with liquidity safety checks).

**Never commit your API key or paste it anywhere public.** Store it in a local `.env` file (already gitignored) or an environment variable:

```
BANKR_API_KEY=bk_your_key_here
```

## Usage

```bash
# 1. Scan (read-only, no key needed)
CREATOR_ADDRESS=0xYourCreatorAddress node scan-legacy-rewards.mjs > final-report.json

# 2. Review final-report.json, then claim
RECIPIENT_ADDRESS=0xYourRecipient BANKR_API_KEY=bk_... node claim-legacy-rewards.mjs

# 3. Swap claimed tokens to ETH (needs Agent API access on your key)
RECIPIENT_ADDRESS=0xYourRecipient BANKR_API_KEY=bk_... node swap-to-eth.mjs

# 4. Optional: force-swap known-illiquid leftovers directly via Uniswap
RECIPIENT_ADDRESS=0xYourRecipient BANKR_API_KEY=bk_... node force-swap.mjs
```

`CREATOR_ADDRESS` and `RECIPIENT_ADDRESS` are usually the same wallet, but don't have to be — `claim-legacy-rewards.mjs` sets `RECIPIENT_ADDRESS` as both the destination for claimed tokens and the new on-chain creator record.

### Environment variables

| Variable | Required for | Description |
|---|---|---|
| `CREATOR_ADDRESS` | scan | The 0x address to look up legacy tokens for |
| `RECIPIENT_ADDRESS` | claim, swap, force-swap | Destination for claimed/swapped funds; must match the address your `BANKR_API_KEY` controls, since the Merkle proof validates against `msg.sender` |
| `BANKR_API_KEY` | claim, swap, force-swap | Your Bankr API key (read-write, Wallet API + Agent API as noted above) |
| `BANKR_API_URL` | all (Bankr) | Defaults to `https://api.bankr.bot` |
| `RPC_URL` | all | Defaults to `https://mainnet.base.org`; the public endpoint rate-limits under heavy load, all scripts retry automatically but a private RPC will be faster and more reliable |

## Important notes

- **Real money moves here.** Every step past the scan submits actual on-chain transactions. Read the scripts before running them.
- The `msg.sender` on the `initializeTokenCreator` call must exactly match the address recorded as the token's creator in Clanker's snapshot — the Merkle proof will not validate for any other address, even if you pass a different `newCreator`.
- Many legacy tokens are years-old, abandoned meme coins with zero real liquidity. `scan-legacy-rewards.mjs` will still report them as claimable if a nonzero token balance sits in a known Safe — that doesn't mean the tokens are worth anything.
- `force-swap.mjs` sets `amountOutMinimum` to `0`, meaning **no slippage or MEV protection**. Only use it on tokens you've already confirmed have negligible real liquidity (e.g. by checking a pool's actual paired-asset reserves, not just its `liquidity()` value, which can look nonzero while holding almost nothing of value).

## License

MIT

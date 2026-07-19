// Submits real on-chain transactions either via Bankr's Wallet API, or directly
// with a local private key - whichever is configured. Requires RECIPIENT_ADDRESS
// plus EITHER BANKR_API_KEY OR PRIVATE_KEY in the environment (never hardcode a
// key or address here, and never accept a private key pasted into a chat -
// only from an env var or .env file).
//
// Handles BOTH independent reward mechanisms found by scan-legacy-rewards.mjs:
//
// Mechanism 1 - for each CLAIMABLE token in final-report.json, sorted by amount
// descending:
//   0. Live on-chain check: is it already initialized to RECIPIENT, unset, or mismatched?
//   1. (if unset) initializeTokenCreator(token, newCreator=RECIPIENT, proof)
//   2. Live balance check on the safe; skip if already zero.
//   3. tokenCreatorTransfer(safe, token, recipient=RECIPIENT)
// Stops submitting new claims if the wallet's ETH balance drops below a safety buffer,
// so partial runs still capture the highest-value tokens first.
//
// Mechanism 2 - for every entry with an `lpFeeFactory` field (regardless of its
// mechanism-1 status), calls factory.claimRewards(token) directly. There's no
// init step and no way to check the payout in advance - a separate, delayed,
// well-retried absolute-balance pass runs afterward to report what actually
// arrived (see the comment further down for why an immediate diff is unreliable).
//
// Usage (Bankr):       RECIPIENT_ADDRESS=0x... BANKR_API_KEY=bk_... node claim-legacy-rewards.mjs
// Usage (local signer): RECIPIENT_ADDRESS=0x... PRIVATE_KEY=0x... node claim-legacy-rewards.mjs
// If both are set, PRIVATE_KEY takes priority.

import { readFileSync } from 'node:fs';
import { createPublicClient, createWalletClient, http, parseAbi, encodeFunctionData, formatEther, formatUnits } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base } from 'viem/chains';
import { LEGACY_FEE_CLAIMS_ADDRESS } from 'clanker-sdk/legacyFeeClaims';

const RECIPIENT = process.env.RECIPIENT_ADDRESS; // recipient of claimed tokens, and the new on-chain creator record
const CHAIN_ID = 8453; // Base
const ZERO = '0x0000000000000000000000000000000000000000';
const MIN_ETH_BUFFER = 30_000_000_000_000n; // 0.00003 ETH safety margin per remaining tx, Base gas is cheap
const RPC_URL = process.env.RPC_URL || 'https://mainnet.base.org';
const BANKR_API_URL = process.env.BANKR_API_URL || 'https://api.bankr.bot';
const BANKR_API_KEY = process.env.BANKR_API_KEY;
const PRIVATE_KEY = process.env.PRIVATE_KEY;
const LP_FEE_FACTORIES = {
  v2: '0x732560fa1d1A76350b1A500155BA978031B53833',
  v3: '0x375C15db32D28cEcdcAB5C03Ab889bf15cbD2c5E',
  v3_1: '0x2A787b2362021cC3eEa3C24C4748a6cD5B687382',
};

if (!RECIPIENT || !/^0x[0-9a-fA-F]{40}$/.test(RECIPIENT)) {
  console.error('Set RECIPIENT_ADDRESS to a valid 0x address before running this script.');
  process.exit(1);
}
if (!BANKR_API_KEY && !PRIVATE_KEY) {
  console.error('Set either BANKR_API_KEY or PRIVATE_KEY in the environment. Aborting before sending anything.');
  process.exit(1);
}

let localAccount = null;
if (PRIVATE_KEY) {
  localAccount = privateKeyToAccount(PRIVATE_KEY);
  if (localAccount.address.toLowerCase() !== RECIPIENT.toLowerCase()) {
    console.error(
      `PRIVATE_KEY corresponds to ${localAccount.address}, which does not match RECIPIENT_ADDRESS (${RECIPIENT}).\n` +
        'The Merkle-proof mechanism requires the transaction signer to exactly match the recorded creator address - aborting.'
    );
    process.exit(1);
  }
  console.log(`Using local signer ${localAccount.address} (PRIVATE_KEY takes priority over BANKR_API_KEY when both are set).`);
}

const spenderAbi = parseAbi([
  'function tokenCreator(address token) view returns (address creator)',
  'function initializeTokenCreator(address token, address newCreator, bytes32[] proof)',
  'function tokenCreatorTransfer(address safe, address token, address recipient)',
]);
const erc20Abi = parseAbi([
  'function balanceOf(address account) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
]);
const lpClaimAbi = parseAbi(['function claimRewards(address token) nonpayable']);

const publicClient = createPublicClient({ chain: base, transport: http(RPC_URL, { timeout: 20000 }) });
const walletClient = localAccount
  ? createWalletClient({ account: localAccount, chain: base, transport: http(RPC_URL, { timeout: 20000 }) })
  : null;

const report = JSON.parse(readFileSync(new URL('./final-report.json', import.meta.url), 'utf8'));
const claimable = report
  .filter((r) => r.status === 'CLAIMABLE')
  .sort((a, b) => (BigInt(b.amountRaw) > BigInt(a.amountRaw) ? 1 : -1)); // highest amount first

console.log(`Found ${claimable.length} claimable tokens (sorted by amount, highest first).\n`);

const results = [];

for (const [i, item] of claimable.entries()) {
  const ethBalance = await publicClient.getBalance({ address: RECIPIENT });
  if (ethBalance < MIN_ETH_BUFFER) {
    console.log(`\nStopping: ETH balance (${formatEther(ethBalance)}) below safety buffer. ${claimable.length - i} tokens skipped.`);
    for (const skipped of claimable.slice(i)) {
      results.push({ token: skipped.token, symbol: skipped.symbol, step: 'skipped', reason: 'low_eth_balance' });
    }
    break;
  }

  console.log(`[${i + 1}/${claimable.length}] ${item.symbol ?? '???'} (${item.token}) — ${item.amountFormatted}`);

  try {
    const liveCreator = await readWithRetry(() =>
      publicClient.readContract({
        address: LEGACY_FEE_CLAIMS_ADDRESS,
        abi: spenderAbi,
        functionName: 'tokenCreator',
        args: [item.token],
      })
    );

    if (liveCreator.toLowerCase() === ZERO) {
      const initData = encodeFunctionData({
        abi: spenderAbi,
        functionName: 'initializeTokenCreator',
        args: [item.token, RECIPIENT, item.proof],
      });
      const initTx = await submitTx({ to: LEGACY_FEE_CLAIMS_ADDRESS, data: initData, chainId: CHAIN_ID });
      console.log(`  init tx: ${initTx.txHash ?? JSON.stringify(initTx)}`);
      results.push({ token: item.token, step: 'init', result: initTx });
    } else if (liveCreator.toLowerCase() !== RECIPIENT.toLowerCase()) {
      console.log(`  SKIP: already initialized to a different address (${liveCreator})`);
      results.push({ token: item.token, step: 'skipped', reason: 'creator_mismatch', liveCreator });
      continue;
    } else {
      console.log('  already initialized to our address, skipping init');
    }

    const liveBalance = await readWithRetry(() =>
      publicClient.readContract({
        address: item.token,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [item.safe],
      })
    );
    if (liveBalance === 0n) {
      console.log('  SKIP: safe balance is now zero (already claimed?)');
      results.push({ token: item.token, step: 'skipped', reason: 'already_zero_balance' });
      continue;
    }

    const transferData = encodeFunctionData({
      abi: spenderAbi,
      functionName: 'tokenCreatorTransfer',
      args: [item.safe, item.token, RECIPIENT],
    });
    const transferTx = await submitTx({ to: LEGACY_FEE_CLAIMS_ADDRESS, data: transferData, chainId: CHAIN_ID });
    console.log(`  transfer tx: ${transferTx.txHash ?? JSON.stringify(transferTx)}`);
    results.push({ token: item.token, step: 'transfer', result: transferTx });
  } catch (err) {
    console.error(`  FAILED: ${err.message}`);
    results.push({ token: item.token, step: 'error', error: err.message });
  }

  await new Promise((r) => setTimeout(r, 500)); // pace requests to avoid overwhelming shared infra
}

// Mechanism 2: LP-fee claims for every entry that has a claim path, regardless
// of its mechanism-1 status.
const lpFeeEntries = report.filter((r) => r.lpFeeFactory);
if (lpFeeEntries.length > 0) {
  console.log(`\nFound ${lpFeeEntries.length} tokens with an LP-fee claim path.\n`);
  for (const [i, item] of lpFeeEntries.entries()) {
    console.log(`[${i + 1}/${lpFeeEntries.length}] ${item.symbol ?? '???'} (${item.token}) via ${item.lpFeeFactory}`);
    try {
      const factory = LP_FEE_FACTORIES[item.lpFeeFactory];
      const data = encodeFunctionData({ abi: lpClaimAbi, functionName: 'claimRewards', args: [item.token] });
      const tx = await submitTx({ to: factory, data, chainId: CHAIN_ID });
      console.log(`  claim tx: ${tx.transactionHash ?? JSON.stringify(tx)}`);
      results.push({ token: item.token, symbol: item.symbol, step: 'lp_fee_claim', factory: item.lpFeeFactory, result: tx });
    } catch (err) {
      console.error(`  FAILED: ${err.message}`);
      results.push({ token: item.token, step: 'lp_fee_error', error: err.message });
    }
    await new Promise((r) => setTimeout(r, 500));
  }

  // A before/after diff done immediately after each claim is unreliable: Base's
  // public RPC is load-balanced across nodes, and a read moments after a claim
  // can land on a node that hasn't caught up yet, silently reporting a false
  // zero even when a real amount was received (confirmed to happen in practice,
  // not just a theoretical risk). Instead, wait, then do one well-retried
  // absolute-balance pass over everything that actually got a claim submitted,
  // and treat THAT as the source of truth.
  const claimedOk = results.filter((r) => r.step === 'lp_fee_claim' && r.result?.success);
  if (claimedOk.length > 0) {
    console.log(`\nVerifying actual balances for ${claimedOk.length} submitted LP-fee claims...`);
    await new Promise((r) => setTimeout(r, 5000));
    for (const entry of claimedOk) {
      try {
        const [decimals, symbol, balance] = await readWithRetry(() =>
          Promise.all([
            publicClient.readContract({ address: entry.token, abi: erc20Abi, functionName: 'decimals' }).catch(() => 18),
            publicClient.readContract({ address: entry.token, abi: erc20Abi, functionName: 'symbol' }).catch(() => entry.symbol ?? '???'),
            publicClient.readContract({ address: entry.token, abi: erc20Abi, functionName: 'balanceOf', args: [RECIPIENT] }),
          ])
        );
        entry.symbol = symbol;
        entry.verifiedBalanceRaw = balance.toString();
        entry.verifiedBalanceFormatted = formatUnits(balance, decimals);
        console.log(`  ${symbol} (${entry.token}): ${formatUnits(balance, decimals)}`);
      } catch (err) {
        entry.verifiedBalanceError = err.message;
        console.error(`  ${entry.token}: verification failed: ${err.message}`);
      }
      await new Promise((r) => setTimeout(r, 300));
    }
  }
}

console.log('\nDone.');
console.log(JSON.stringify(results, null, 2));

async function readWithRetry(fn) {
  let lastErr;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 800 * attempt));
    }
  }
  throw lastErr;
}

async function submitTx({ to, data, chainId }) {
  if (localAccount) {
    return submitTxLocal({ to, data, chainId });
  }
  return submitTxBankr({ to, data, chainId });
}

async function submitTxLocal({ to, data, chainId }) {
  const hash = await walletClient.sendTransaction({ to, data, value: 0n, chain: base });
  const receipt = await publicClient.waitForTransactionReceipt({ hash, confirmations: 1, timeout: 60000 });
  return { success: receipt.status === 'success', transactionHash: hash, status: receipt.status, blockNumber: receipt.blockNumber.toString(), chainId };
}

async function submitTxBankr({ to, data, chainId }) {
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(`${BANKR_API_URL}/wallet/submit`, {
        method: 'POST',
        headers: {
          'X-API-Key': BANKR_API_KEY,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          transaction: { to, data, value: '0', chainId },
          waitForConfirmation: true,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(`Bankr /wallet/submit failed (${res.status}): ${JSON.stringify(body)}`);
      }
      return body;
    } catch (err) {
      lastErr = err;
      if (attempt < 3) {
        console.error(`  retrying (attempt ${attempt} failed: ${err.message})`);
        await new Promise((r) => setTimeout(r, 2000 * attempt));
      }
    }
  }
  throw lastErr;
}

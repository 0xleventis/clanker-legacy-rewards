// Submits real on-chain transactions via Bankr's Wallet API.
// Requires BANKR_API_KEY and RECIPIENT_ADDRESS in the environment
// (never hardcode a key or address here).
// For each CLAIMABLE token in final-report.json (produced by scan-legacy-rewards.mjs),
// sorted by amount descending:
//   0. Live on-chain check: is it already initialized to RECIPIENT, unset, or mismatched?
//   1. (if unset) initializeTokenCreator(token, newCreator=RECIPIENT, proof)
//   2. Live balance check on the safe; skip if already zero.
//   3. tokenCreatorTransfer(safe, token, recipient=RECIPIENT)
// Stops submitting new claims if the wallet's ETH balance drops below a safety buffer,
// so partial runs still capture the highest-value tokens first.
//
// Usage: RECIPIENT_ADDRESS=0x... BANKR_API_KEY=bk_... node claim-legacy-rewards.mjs

import { readFileSync } from 'node:fs';
import { createPublicClient, http, parseAbi, encodeFunctionData, formatEther } from 'viem';
import { base } from 'viem/chains';
import { LEGACY_FEE_CLAIMS_ADDRESS } from 'clanker-sdk/legacyFeeClaims';

const RECIPIENT = process.env.RECIPIENT_ADDRESS; // recipient of claimed tokens, and the new on-chain creator record
const CHAIN_ID = 8453; // Base
const ZERO = '0x0000000000000000000000000000000000000000';
const MIN_ETH_BUFFER = 30_000_000_000_000n; // 0.00003 ETH safety margin per remaining tx, Base gas is cheap
const RPC_URL = process.env.RPC_URL || 'https://mainnet.base.org';
const BANKR_API_URL = process.env.BANKR_API_URL || 'https://api.bankr.bot';
const BANKR_API_KEY = process.env.BANKR_API_KEY;

if (!RECIPIENT || !/^0x[0-9a-fA-F]{40}$/.test(RECIPIENT)) {
  console.error('Set RECIPIENT_ADDRESS to a valid 0x address before running this script.');
  process.exit(1);
}
if (!BANKR_API_KEY) {
  console.error('BANKR_API_KEY is not set in the environment. Aborting before sending anything.');
  process.exit(1);
}

const spenderAbi = parseAbi([
  'function tokenCreator(address token) view returns (address creator)',
  'function initializeTokenCreator(address token, address newCreator, bytes32[] proof)',
  'function tokenCreatorTransfer(address safe, address token, address recipient)',
]);
const erc20Abi = parseAbi(['function balanceOf(address account) view returns (uint256)']);

const publicClient = createPublicClient({ chain: base, transport: http(RPC_URL, { timeout: 20000 }) });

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

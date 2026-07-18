// Swaps every claimed legacy token balance to ETH on Base via Bankr's Agent API.
// Requires BANKR_API_KEY (with Agent API access enabled) and RECIPIENT_ADDRESS in
// the environment (never hardcode a key or address here).
// Uses the agent prompt endpoint (async job) rather than raw Uniswap calldata,
// since liquidity/routing for a batch of unknown, possibly-illiquid tokens is
// best left to Bankr's own swap logic (it will refuse tokens with no real
// liquidity rather than execute a near-worthless swap). Each prompt references
// the token by exact contract address, not symbol, since legacy Clanker tokens
// frequently reuse duplicate symbols across different deployments.
//
// Usage: RECIPIENT_ADDRESS=0x... BANKR_API_KEY=bk_... node swap-to-eth.mjs

import { readFileSync } from 'node:fs';
import { createPublicClient, http, parseAbi, formatUnits } from 'viem';
import { base } from 'viem/chains';

const RECIPIENT = process.env.RECIPIENT_ADDRESS;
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

const erc20Abi = parseAbi([
  'function balanceOf(address account) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
]);

const publicClient = createPublicClient({ chain: base, transport: http(RPC_URL, { timeout: 20000 }) });

const report = JSON.parse(readFileSync(new URL('./final-report.json', import.meta.url), 'utf8'));
const tokens = report.filter((r) => r.status === 'CLAIMABLE').map((r) => r.token);

console.log(`Checking live balances for ${tokens.length} tokens before swapping...\n`);

const results = [];

for (const [i, token] of tokens.entries()) {
  const [balance, decimals, symbol] = await readWithRetry(() =>
    Promise.all([
      publicClient.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [RECIPIENT] }),
      publicClient.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' }).catch(() => 18),
      publicClient.readContract({ address: token, abi: erc20Abi, functionName: 'symbol' }).catch(() => '???'),
    ])
  );

  console.log(`[${i + 1}/${tokens.length}] ${symbol} (${token}) — balance ${formatUnits(balance, decimals)}`);

  if (balance === 0n) {
    console.log('  SKIP: zero balance');
    results.push({ token, symbol, step: 'skipped', reason: 'zero_balance' });
    continue;
  }

  try {
    const prompt = `Swap 100% of my balance of the token at contract address ${token} on Base for ETH.`;
    const job = await submitPrompt(prompt);
    console.log(`  job submitted: ${job.jobId}`);
    const final = await pollJob(job.jobId);
    console.log(`  job ${final.status}: ${JSON.stringify(final.response ?? final).slice(0, 300)}`);
    results.push({ token, symbol, step: 'swap', jobId: job.jobId, status: final.status, response: final.response });
  } catch (err) {
    console.error(`  FAILED: ${err.message}`);
    results.push({ token, symbol, step: 'error', error: err.message });
  }

  await new Promise((r) => setTimeout(r, 500));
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

async function submitPrompt(prompt) {
  const res = await fetch(`${BANKR_API_URL}/agent/prompt`, {
    method: 'POST',
    headers: { 'X-API-Key': BANKR_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`/agent/prompt failed (${res.status}): ${JSON.stringify(body)}`);
  return body;
}

async function pollJob(jobId, maxWaitMs = 120000) {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    const res = await fetch(`${BANKR_API_URL}/agent/job/${jobId}`, {
      headers: { 'X-API-Key': BANKR_API_KEY },
    });
    const body = await res.json().catch(() => ({}));
    if (['completed', 'failed', 'cancelled'].includes(body.status)) {
      return body;
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  return { status: 'timeout' };
}

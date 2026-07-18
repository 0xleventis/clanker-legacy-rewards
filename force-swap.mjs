// Directly swaps every leftover token for WETH via Uniswap V3 SwapRouter02,
// bypassing Bankr's agent safety check. amountOutMinimum is hardcoded to 0 —
// this script is meant ONLY for tokens you've already confirmed have
// negligible-to-no real liquidity (Bankr's agent will refuse to swap those,
// which is the correct default behavior). Setting amountOutMinimum to 0 means
// there is NO slippage/MEV protection at all: on a token that actually has
// real liquidity, this can result in a sandwich attack extracting most of the
// swap's value. Do not point this at a token you haven't already verified is
// effectively illiquid. Submitted via Bankr's /wallet/submit (same path as claims).
//
// Usage: RECIPIENT_ADDRESS=0x... BANKR_API_KEY=bk_... node force-swap.mjs

import { readFileSync } from 'node:fs';
import { createPublicClient, http, parseAbi, encodeFunctionData, formatUnits } from 'viem';
import { base } from 'viem/chains';

const RECIPIENT = process.env.RECIPIENT_ADDRESS;
const CHAIN_ID = 8453;
const WETH = '0x4200000000000000000000000000000000000006';
const UNISWAP_V3_FACTORY = '0x33128a8fC17869897dcE68Ed026d694621f6FDfD';
const SWAP_ROUTER02 = '0x2626664c2603336E57B271c5C0b26F421741e481';
const FEE_TIERS = [10000, 3000, 500, 100];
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

const factoryAbi = parseAbi(['function getPool(address tokenA, address tokenB, uint24 fee) view returns (address pool)']);
const poolAbi = parseAbi(['function liquidity() view returns (uint128)']);
const erc20Abi = parseAbi([
  'function balanceOf(address account) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
]);
const routerAbi = parseAbi([
  'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96)) payable returns (uint256 amountOut)',
]);

const publicClient = createPublicClient({ chain: base, transport: http(RPC_URL, { timeout: 20000 }) });

const report = JSON.parse(readFileSync(new URL('./final-report.json', import.meta.url), 'utf8'));
const tokens = report.filter((r) => r.status === 'CLAIMABLE').map((r) => r.token);

console.log(`Force-swapping ${tokens.length} tokens for WETH via SwapRouter02 (amountOutMinimum=0).\n`);

const results = [];

for (const [i, token] of tokens.entries()) {
  console.log(`[${i + 1}/${tokens.length}] ${token}`);
  try {
    const [balance, decimals] = await readWithRetry(() =>
      Promise.all([
        publicClient.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [RECIPIENT] }),
        publicClient.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' }).catch(() => 18),
      ])
    );
    console.log(`  balance: ${formatUnits(balance, decimals)}`);

    if (balance === 0n) {
      console.log('  SKIP: zero balance');
      results.push({ token, step: 'skipped', reason: 'zero_balance' });
      continue;
    }

    let pool = null;
    let fee = null;
    for (const f of FEE_TIERS) {
      const p = await readWithRetry(() =>
        publicClient.readContract({ address: UNISWAP_V3_FACTORY, abi: factoryAbi, functionName: 'getPool', args: [token, WETH, f] })
      );
      if (p !== '0x0000000000000000000000000000000000000000') {
        pool = p;
        fee = f;
        break;
      }
    }
    if (!pool) {
      console.log('  SKIP: no Uniswap V3 pool found at any standard fee tier');
      results.push({ token, step: 'skipped', reason: 'no_pool' });
      continue;
    }
    console.log(`  pool found: ${pool} (fee ${fee})`);

    const allowance = await readWithRetry(() =>
      publicClient.readContract({ address: token, abi: erc20Abi, functionName: 'allowance', args: [RECIPIENT, SWAP_ROUTER02] })
    );
    if (allowance < balance) {
      const approveData = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [SWAP_ROUTER02, balance] });
      const approveTx = await submitTx({ to: token, data: approveData, chainId: CHAIN_ID });
      console.log(`  approve tx: ${approveTx.transactionHash ?? JSON.stringify(approveTx)}`);
      results.push({ token, step: 'approve', result: approveTx });
    } else {
      console.log('  already approved');
    }

    const swapData = encodeFunctionData({
      abi: routerAbi,
      functionName: 'exactInputSingle',
      args: [
        {
          tokenIn: token,
          tokenOut: WETH,
          fee,
          recipient: RECIPIENT,
          amountIn: balance,
          amountOutMinimum: 0n,
          sqrtPriceLimitX96: 0n,
        },
      ],
    });
    const swapTx = await submitTx({ to: SWAP_ROUTER02, data: swapData, chainId: CHAIN_ID });
    console.log(`  swap tx: ${swapTx.transactionHash ?? JSON.stringify(swapTx)}`);
    results.push({ token, step: 'swap', result: swapTx });
  } catch (err) {
    console.error(`  FAILED: ${err.message}`);
    results.push({ token, step: 'error', error: err.message });
  }

  await new Promise((r) => setTimeout(r, 500));
}

console.log('\nDone.');
console.log(JSON.stringify(results, null, 2));

async function readWithRetry(fn) {
  let lastErr;
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 1500 * attempt));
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
        headers: { 'X-API-Key': BANKR_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ transaction: { to, data, value: '0', chainId }, waitForConfirmation: true }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`Bankr /wallet/submit failed (${res.status}): ${JSON.stringify(body)}`);
      return body;
    } catch (err) {
      lastErr = err;
      if (attempt < 3) await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
  throw lastErr;
}

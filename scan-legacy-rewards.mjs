// Read-only scan. No wallet, no API key, no transactions sent.
//
// For every legacy (Clanker v0-v3.1) token where CREATOR_ADDRESS is recorded as
// the creator in Clanker's bundled snapshot, checks TWO separate, independent
// reward mechanisms:
//   1. ClankerSafeErc20Spender (Merkle-proof creator registry) - token-denominated
//      creator fees held in a Safe wallet. Requires an init step before transfer.
//   2. Standard factory.claimRewards(token) (v2/v3/v3.1) - Uniswap V3 LP trading
//      fees, claimed directly with no init step. This is checked for every token
//      that doesn't already have a claimable balance under mechanism 1, since the
//      two are independent (a token can have real value in one, both, or neither).
// Prints a JSON report (to stdout) of what's actually claimable under either
// mechanism, including the Merkle proof needed for the mechanism-1 init step.
// Progress/diagnostics go to stderr.
//
// Required env: CREATOR_ADDRESS (the 0x address to look up legacy tokens for)
// Optional env: RPC_URL (defaults to https://mainnet.base.org)
//
// Usage: CREATOR_ADDRESS=0x... node scan-legacy-rewards.mjs > final-report.json

import { createPublicClient, http, parseAbi, formatUnits } from 'viem';
import { base } from 'viem/chains';
import { readFileSync } from 'node:fs';
import { StandardMerkleTree } from '@openzeppelin/merkle-tree';
import { parseTokenCreatorCSV, LEGACY_FEE_CLAIMS_ADDRESS } from 'clanker-sdk/legacyFeeClaims';

const CREATOR = process.env.CREATOR_ADDRESS;
if (!CREATOR || !/^0x[0-9a-fA-F]{40}$/.test(CREATOR)) {
  console.error('Set CREATOR_ADDRESS to a valid 0x address before running this script.');
  process.exit(1);
}

const RPC_URL = process.env.RPC_URL || 'https://mainnet.base.org';

// Every Safe address ever seen used with ClankerSafeErc20Spender's tokenCreatorTransfer,
// found by inspecting the contract's on-chain history. There is no on-chain registry
// mapping token -> safe, so this list is discovered empirically, not guaranteed exhaustive.
const KNOWN_SAFES = [
  '0x1eaf444ebDf6495C57aD52A04C61521bBf564ace',
  '0x04F6ef12a8B6c2346C8505eE4Cff71C43D2dd825',
];
const ZERO = '0x0000000000000000000000000000000000000000';

// Factories for the second, independent reward mechanism: standard Uniswap V3 LP
// trading fees, claimed via factory.claimRewards(token) directly (no init step).
const LP_FEE_FACTORIES = {
  v2: '0x732560fa1d1A76350b1A500155BA978031B53833',
  v3: '0x375C15db32D28cEcdcAB5C03Ab889bf15cbD2c5E',
  v3_1: '0x2A787b2362021cC3eEa3C24C4748a6cD5B687382',
};

const spenderAbi = parseAbi(['function tokenCreator(address token) view returns (address creator)']);
const erc20Abi = parseAbi([
  'function balanceOf(address account) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
]);
const lpClaimAbi = parseAbi(['function claimRewards(address token) nonpayable']);

const publicClient = createPublicClient({
  chain: base,
  transport: http(RPC_URL, { timeout: 20000 }),
  batch: { multicall: true },
});

console.error('Loading bundled Clanker legacy creator dataset...');
const fullCsvContent = readFileSync(
  new URL('./node_modules/clanker-sdk/dist/legacyFeeClaims/data/token_creators_with_updates.csv', import.meta.url),
  'utf8'
);
const allEntries = parseTokenCreatorCSV(fullCsvContent);

const tokens = allEntries.filter((e) => e.currentCreator.toLowerCase() === CREATOR.toLowerCase()).map((e) => e.tokenAddress);
console.error(`Found ${tokens.length} legacy tokens recorded for creator ${CREATOR}.`);
if (tokens.length === 0) {
  console.log('[]');
  process.exit(0);
}

console.error(`Building merkle tree from ${allEntries.length} total entries (once)...`);
const tree = StandardMerkleTree.of(
  allEntries.map((e) => [e.tokenAddress, e.currentCreator]),
  ['address', 'address']
);
const tokenToTreeIndex = new Map(allEntries.map((e, idx) => [e.tokenAddress.toLowerCase(), idx]));
function getProofFor(token) {
  const idx = tokenToTreeIndex.get(token.toLowerCase());
  return idx === undefined ? null : tree.getProof(idx);
}

async function multicallChunked(calls, chunkSize, label) {
  const out = [];
  for (let i = 0; i < calls.length; i += chunkSize) {
    const chunk = calls.slice(i, i + chunkSize);
    let res;
    for (let attempt = 1; attempt <= 4; attempt++) {
      try {
        res = await publicClient.multicall({ contracts: chunk, allowFailure: true });
        break;
      } catch (err) {
        if (attempt === 4) throw err;
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
    out.push(...res);
    console.error(`  ${label}: ${Math.min(i + chunkSize, calls.length)}/${calls.length}`);
    await new Promise((r) => setTimeout(r, 150));
  }
  return out;
}

async function readWithRetry(fn) {
  let lastErr;
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 800 * attempt));
    }
  }
  throw lastErr;
}

// Checks the second, independent reward mechanism (standard LP trading fees).
// Returns the factory version key if claimRewards(token) would succeed for
// CREATOR, or null if none of the known factories recognize/authorize it.
// A successful simulation does NOT guarantee a nonzero payout - the actual
// claim may still yield zero if nothing has accrued. Callers should attempt
// the claim and diff balances before/after to know the real amount.
async function checkLpFeePath(token) {
  for (const [version, factory] of Object.entries(LP_FEE_FACTORIES)) {
    try {
      await publicClient.simulateContract({
        address: factory,
        abi: lpClaimAbi,
        functionName: 'claimRewards',
        args: [token],
        account: CREATOR,
      });
      return version;
    } catch {
      // not this version, not authorized, or nothing to claim - try next
    }
  }
  return null;
}

async function classify(token, onchainCreator, balances) {
  const initialized = onchainCreator.toLowerCase() !== ZERO;
  if (initialized && onchainCreator.toLowerCase() !== CREATOR.toLowerCase()) {
    return { token, status: 'CREATOR_MISMATCH', onchainCreator };
  }
  const withBalance = balances.find((b) => b.bal > 0n);
  if (!withBalance) {
    return { token, status: initialized ? 'INITIALIZED_NO_BALANCE' : 'UNINITIALIZED_NO_BALANCE' };
  }
  const [decimals, symbol] = await Promise.all([
    readWithRetry(() => publicClient.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' })).catch(() => 18),
    readWithRetry(() => publicClient.readContract({ address: token, abi: erc20Abi, functionName: 'symbol' })).catch(() => '???'),
  ]);
  const proof = initialized ? null : getProofFor(token);
  if (!initialized && !proof) {
    return { token, symbol, status: 'NO_PROOF_FOUND' };
  }
  return {
    token,
    symbol,
    status: 'CLAIMABLE',
    needsInit: !initialized,
    safe: withBalance.safe,
    amountRaw: withBalance.bal.toString(),
    amountFormatted: formatUnits(withBalance.bal, decimals),
    proof: proof ?? undefined,
  };
}

// Pass 1: fast batched multicall for everything.
const creatorCalls = tokens.map((token) => ({
  address: LEGACY_FEE_CLAIMS_ADDRESS,
  abi: spenderAbi,
  functionName: 'tokenCreator',
  args: [token],
}));
const creatorResults = await multicallChunked(creatorCalls, 50, 'tokenCreator');

const balCalls = tokens.flatMap((token) => KNOWN_SAFES.map((safe) => ({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [safe] })));
const balResults = await multicallChunked(balCalls, 40, 'balanceOf');

const report = [];
const needsRetry = [];

for (let i = 0; i < tokens.length; i++) {
  const token = tokens[i];
  const creatorRes = creatorResults[i];
  const safeResults = KNOWN_SAFES.map((safe, j) => ({ safe, res: balResults[i * KNOWN_SAFES.length + j] }));

  if (creatorRes.status !== 'success' || safeResults.some((s) => s.res.status !== 'success')) {
    needsRetry.push(token);
    continue;
  }

  const balances = safeResults.map((s) => ({ safe: s.safe, bal: s.res.result }));
  report.push(await classify(token, creatorRes.result, balances));
}

// Pass 2: retry anything that failed the batched pass, one call at a time.
if (needsRetry.length > 0) {
  console.error(`\n${needsRetry.length} tokens had RPC errors in the batched pass; retrying individually...`);
  for (const [i, token] of needsRetry.entries()) {
    try {
      const onchainCreator = await readWithRetry(() =>
        publicClient.readContract({ address: LEGACY_FEE_CLAIMS_ADDRESS, abi: spenderAbi, functionName: 'tokenCreator', args: [token] })
      );
      const balances = [];
      for (const safe of KNOWN_SAFES) {
        const bal = await readWithRetry(() => publicClient.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [safe] }));
        balances.push({ safe, bal });
      }
      report.push(await classify(token, onchainCreator, balances));
    } catch (err) {
      report.push({ token, status: 'ERROR', error: String(err?.shortMessage || err?.message || err) });
    }
    console.error(`  [${i + 1}/${needsRetry.length}] ${token}`);
  }
}

// Pass 3: check the second, independent LP-fee reward mechanism for every token,
// regardless of its mechanism-1 status - the two are unrelated, so a token can
// have real value in one, both, or neither. A successful simulation just means
// the claim call would go through; it does not guarantee a nonzero payout.
console.error(`\nChecking LP-fee claim path (factory.claimRewards) for all ${tokens.length} tokens...`);
let lpFeeFoundCount = 0;
for (const [i, entry] of report.entries()) {
  const version = await checkLpFeePath(entry.token);
  if (version) {
    entry.lpFeeFactory = version;
    lpFeeFoundCount++;
  }
  if ((i + 1) % 20 === 0 || i === report.length - 1) {
    console.error(`  ${i + 1}/${report.length}`);
  }
  await new Promise((r) => setTimeout(r, 150));
}

const claimable = report.filter((r) => r.status === 'CLAIMABLE');
const failed = report.filter((r) => r.status === 'ERROR');
console.error(
  `\nDone. ${claimable.length} of ${tokens.length} tokens have a claimable Safe balance. ` +
    `${lpFeeFoundCount} have an LP-fee claim path available (payout not guaranteed nonzero). ` +
    `${failed.length} could not be resolved.`
);
console.log(JSON.stringify(report, null, 2));

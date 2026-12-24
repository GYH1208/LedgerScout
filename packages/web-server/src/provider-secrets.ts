import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { workspaceRoot, type loadRuntimeConfig } from '@ledgerscout/agent-runtime';
import type { EquityConfig } from '../../equity-data/src/config.js';

const names = [
  'DEEPSEEK_API_KEY',
  'ALCHEMY_API_KEY',
  'ETHERSCAN_API_KEY',
  'BRAVE_SEARCH_API_KEY',
  'FMP_API_KEY',
  'TWELVE_DATA_API_KEY',
  'ALPHA_VANTAGE_API_KEY',
  'SEC_USER_AGENT',
];

// Read the raw credential fields independently of provider readiness. An invalid
// timeout or a missing chain setting must not disable another provider's redaction.
function credentials(path: string) {
  try {
    return parseEnv(readFileSync(path, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw Error('无法读取本地密钥配置');
    return {};
  }
}

export function providerSecrets(
  models: (typeof loadRuntimeConfig | undefined)[],
  equity?: () => EquityConfig,
  search?: () => string,
) {
  const local = credentials(join(workspaceRoot, '.env'));
  const chainFile = credentials(join(workspaceRoot, 'data-validation', '.env'));
  const values = names.flatMap((name) => [process.env[name], local[name]]);
  values.push(chainFile.ALCHEMY_API_KEY, chainFile.ETHERSCAN_API_KEY);
  for (const model of new Set(models)) {
    if (!model) continue;
    try {
      const c = model();
      values.push(c.key);
      const chain = c.chain;
      values.push(chain.alchemyKey, chain.etherscanKey);
    } catch {
      /* Configurations for other workspaces remain available. */
    }
  }
  if (equity) {
    try {
      const c = equity();
      values.push(c.fmpKey, c.twelveDataKey, c.alphaVantageKey, c.secUserAgent);
    } catch {
      /* Keep independently loaded credentials. */
    }
  }
  if (search) values.push(search());
  return [...new Set(values.map((value) => value?.trim() ?? '').filter(Boolean))];
}

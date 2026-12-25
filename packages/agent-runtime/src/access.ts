import type { Config } from '@ledgerscout/chain-data';
import { registerTools } from './research/registry.js';
import { toolDefinitions } from './tools.js';

/** Configuration only. The provider may still deny a particular endpoint. */
export function chainCapabilities(alchemy: boolean, etherscan: boolean) {
  return {
    balance: alchemy,
    ens: alchemy,
    transfers: alchemy,
    transactions: etherscan,
    explicitBlocksOnly: etherscan && !alchemy,
    dateWindow: alchemy && etherscan,
  };
}

export function chainAccess(
  config: Config,
  input: string,
  dated: boolean,
  hasContract: boolean,
  historyOnly: boolean,
) {
  const access = chainCapabilities(Boolean(config.alchemyKey), Boolean(config.etherscanKey));
  const range = /(?:区块|blocks?)\s*(\d+)\s*(?:到|至|[-–~]|to)\s*(\d+)(?![\d.])/i.exec(input);
  const bounds =
    range && Number.isSafeInteger(+range[2]!) && +range[1]! <= +range[2]!
      ? { startBlock: +range[1]!, endBlock: +range[2]! }
      : undefined;
  const tools = registerTools(toolDefinitions, ({ name }) => {
    if (name === 'read_query_evidence' || name === 'analyze_asset_flows') return true;
    if (historyOnly) return false;
    if (name === 'get_eth_balance') return access.balance;
    if (name === 'get_erc20_balance') return access.balance && hasContract;
    if (dated && !access.dateWindow) return false;
    if (name === 'list_normal_transactions')
      return access.transactions && (!access.explicitBlocksOnly || !!bounds);
    return name === 'list_asset_transfers' && access.transfers;
  });
  const notes: string[] = [];
  if (historyOnly) notes.push('仅可使用本会话已有证据，不刷新链上数据。');
  else {
    if (!access.balance)
      notes.push('未配置 Alchemy，不能查余额、ENS 或转账。普通交易需要明确区块范围，例如“区块 100 到 200”。');
    if (!access.transactions) notes.push('未配置 Etherscan，无法查询普通交易或按日期查询转账。');
    if (access.explicitBlocksOnly && bounds)
      notes.push('仅可查询指定范围内的普通交易，必须提供 ' + JSON.stringify(bounds));
  }
  return { tools, notes, bounds, access };
}

export function providerIssue(message: string) {
  if (/AUTH_ERROR|HTTP (?:401|403)/i.test(message)) return '接口拒绝访问，请核对密钥和该接口的使用权限。';
  if (/QUOTA_EXHAUSTED|quota exhausted|HTTP 402/i.test(message))
    return '接口额度不足或当前套餐不支持，请检查供应商账户。';
  if (/RATE_LIMIT|HTTP 429/i.test(message)) return '接口暂时限流，请稍后重试。';
  if (/NETWORK_ERROR|network|timeout|fetch failed/i.test(message))
    return '网络连接失败或请求超时，请检查网络后重试。';
  return undefined;
}

export function isDirectBalanceQuestion(input: string) {
  return /^(?:请)?(?:查询|查|查看)?\s*0x[a-f0-9]{40}\s*(?:的)?\s*(?:当前|最新)?\s*ETH\s*余额[。？！!?]?$/i.test(
    input.trim(),
  );
}

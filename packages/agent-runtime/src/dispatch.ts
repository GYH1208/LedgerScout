import type { TaskKind } from './research/contracts.js';
/** Route once, with no model call or nested runtime. */
export async function dispatchTask<T>(kind: TaskKind, runners: Record<TaskKind, () => Promise<T>>): Promise<T> {
  if (kind !== 'research' && kind !== 'ethereum') throw new Error('Unknown task kind');
  return runners[kind]();
}

import { compile } from '@earendil-works/pi-schema';
import type { RuntimeTool } from '../types.js';
import type { Task } from './contracts.js';
/** Apply the same visibility and uniqueness checks before exposing any domain's tools to Pi. */
export function registerTools<T extends { name: string }>(
  definitions: T[],
  enabled: (t: T) => boolean = () => true,
): T[] {
  const names = new Set<string>();
  return definitions.filter((t) => {
    if (!enabled(t)) return false;
    if (names.has(t.name)) throw Error('Duplicate capability tool');
    names.add(t.name);
    return true;
  });
}
export type Capability = {
  id: string;
  version: number;
  requiredConfig: string[];
  resourceIds: string[];
  effect: 'read' | 'task_output';
  tools: RuntimeTool[];
  maxResultBytes: number;
  inputSchema: Record<string, unknown>;
  resultSchema: Record<string, unknown>;
};
export function createRegistry(capabilities: Capability[], task: Task, configured: string[]): RuntimeTool[] {
  const tools: RuntimeTool[] = [];
  for (const capability of capabilities) {
    if (
      !task.allowedCapabilities.includes(capability.id) ||
      !capability.requiredConfig.every((k) => configured.includes(k)) ||
      !capability.resourceIds.every((id) => task.resourceIds.includes(id))
    )
      continue;
    const output = compile(capability.resultSchema);
    for (const tool of capability.tools) {
      const input = compile(tool.parameters),
        capabilityInput = compile(capability.inputSchema);
      tools.push({
        ...tool,
        execute: async (args, callId, signal) => {
          signal?.throwIfAborted();
          if (!input.check(args) || !capabilityInput.check(args)) throw Error('Invalid tool arguments');
          const result = await tool.execute(args, callId, signal);
          signal?.throwIfAborted();
          if (!output.check(result) || Buffer.byteLength(JSON.stringify(result)) > capability.maxResultBytes)
            throw Error('Invalid or oversized tool result');
          return result;
        },
      });
    }
  }
  return registerTools(tools);
}

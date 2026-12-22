import { compile } from '@earendil-works/pi-schema';
import type { RuntimeTool } from '../types.js';
import type { Task } from './contracts.js';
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
  const names = new Set<string>();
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
      if (names.has(tool.name)) throw Error('Duplicate capability tool');
      names.add(tool.name);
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
  return tools;
}

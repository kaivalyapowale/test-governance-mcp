import type { DeploymentMode } from '../config.js';
import type { ToolRegistration, ToolAccessLevel } from '../util/types.js';

const MODE_LEVELS: Record<DeploymentMode, Set<ToolAccessLevel>> = {
  'read-only': new Set(['read']),
  'governance-admin': new Set(['read', 'write']),
  'full-admin': new Set(['read', 'write', 'destructive']),
  'delegated': new Set(['delegated']),
};

export class ToolRegistry {
  private tools: Map<string, ToolRegistration> = new Map();

  register(tool: ToolRegistration): void {
    this.tools.set(tool.name, tool);
  }

  registerAll(tools: ToolRegistration[]): void {
    for (const tool of tools) {
      this.register(tool);
    }
  }

  getAvailableTools(mode: DeploymentMode): ToolRegistration[] {
    const allowed = MODE_LEVELS[mode];
    return [...this.tools.values()].filter((t) => allowed.has(t.accessLevel));
  }

  get size(): number {
    return this.tools.size;
  }
}

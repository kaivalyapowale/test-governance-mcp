import { z } from 'zod';
import type { DeploymentMode } from '../config.js';

export interface ActionDef {
  name: string;
  description: string;
  minMode: 'read-only' | 'governance-admin' | 'full-admin';
}

const MODE_RANK: Record<string, number> = {
  'read-only': 0,
  'governance-admin': 1,
  'full-admin': 2,
};

export function filterActions(
  actions: readonly ActionDef[],
  mode: DeploymentMode,
): ActionDef[] {
  const rank = MODE_RANK[mode] ?? 0;
  return actions.filter((a) => (MODE_RANK[a.minMode] ?? 0) <= rank);
}

export function actionNames(actions: readonly ActionDef[]): [string, ...string[]] {
  if (actions.length === 0) throw new Error('No actions available');
  return actions.map((a) => a.name) as [string, ...string[]];
}

export function buildActionDescription(actions: readonly ActionDef[]): string {
  return actions.map((a) => `${a.name}: ${a.description}`).join('; ');
}

export type ParamActionMap = Record<string, readonly string[]>;

export function filterParams(
  paramActions: ParamActionMap,
  allowedActions: readonly ActionDef[],
): Set<string> {
  const allowedNames = new Set(allowedActions.map((a) => a.name));
  const keep = new Set<string>();
  for (const [param, actions] of Object.entries(paramActions)) {
    if (actions.some((a) => allowedNames.has(a))) {
      keep.add(param);
    }
  }
  return keep;
}

export function narrowSchema(
  fullSchema: z.ZodObject<any>,
  keepParams: Set<string>,
): z.ZodObject<any> {
  const shape = fullSchema.shape;
  const newShape: Record<string, z.ZodTypeAny> = {};
  for (const key of keepParams) {
    if (key in shape) {
      newShape[key] = shape[key];
    }
  }
  // Always keep 'action' if present
  if ('action' in shape) {
    newShape['action'] = shape['action'];
  }
  return z.object(newShape);
}

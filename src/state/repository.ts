export interface MutationLogEntry {
  timestamp: string;
  sessionId?: string;
  toolName: string;
  operation: string;
  resourceType: string;
  resourceId?: string;
  parameters: string;
  oktaResponseStatus?: number;
  oktaRequestId?: string;
  confirmationTokenSig?: string;
}

export interface StateRepository {
  logMutation(entry: MutationLogEntry): void;
  getMutations(filters?: {
    toolName?: string;
    resourceType?: string;
    since?: string;
  }): MutationLogEntry[];
  markTokenConsumed(token: string): void;
  isTokenConsumed(token: string): boolean;
  cleanExpiredTokens(): void;
  close(): void;
}

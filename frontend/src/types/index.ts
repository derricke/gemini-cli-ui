export interface Message {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  timestamp: number;
  meta?: {
    model?: string;
    inputTokens?: number;
    outputTokens?: number;
  };
}

export interface ToolCall {
  id: string;
  name: string;
  parameters: any;
  status: 'pending' | 'approved' | 'denied' | 'completed';
  result?: string;
}

export interface Session {
  id: string;
  name: string;
  messages: Message[];
  createdAt: number;
  updatedAt?: number;
}

export interface AgendaItem {
  id: string;
  title: string;
  time: string;
  participants: string[];
}

export interface Email {
  id: string;
  sender: string;
  subject: string;
  snippet: string;
  unread: boolean;
}

export interface AgentUsage {
  requests: number;
  inputTokens: number;
  cacheReads: number;
  outputTokens: number;
}

export interface ModelUsageStat {
  model: string;
  requests: number;
  inputTokens: number;
  cacheReads: number;
  outputTokens: number;
  agents: Record<string, AgentUsage>;
}

export type UsageStats = Record<string, ModelUsageStat>;

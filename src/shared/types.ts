/**
 * Shared types between client and server
 */

export interface VoiceCommand {
  id: string;
  transcript: string;
  confidence: number;
  timestamp: number;
}

export interface AssistantResponse {
  id: string;
  text: string;
  audioUrl?: string;
  actions?: Action[];
  timestamp: number;
}

export interface Action {
  type: string;
  payload: Record<string, unknown>;
}

export interface ConversationMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
  timestamp?: number;
}

export interface ServerMessage {
  type: 'command' | 'response' | 'error' | 'status' | 'transcript';
  payload: unknown;
}

export interface ClientMessage {
  type: 'command' | 'config' | 'ping';
  payload: unknown;
}

export type LLMProvider = 'openai' | 'anthropic' | 'local' | 'custom' | 'deepgram';
export type STTProvider = 'browser' | 'deepgram';
export type TTSProvider = 'browser' | 'deepgram';

export interface JarvisConfig {
  wakeWord?: string;
  language: string;
  voice?: string;
  llmProvider: LLMProvider;
  llmModel: string;
  apiKey?: string;
  deepgramApiKey?: string;
  sttProvider?: STTProvider;
  sttModel?: string;
  ttsProvider?: TTSProvider;
  ttsModel?: string;
  systemPrompt: string;
}

export const DEFAULT_CONFIG: JarvisConfig = {
  language: 'en-US',
  llmProvider: 'openai',
  llmModel: 'gpt-4-turbo-preview',
  sttProvider: 'browser',
  sttModel: 'nova-3',
  ttsProvider: 'browser',
  ttsModel: 'aura-2-thalia-en',
  systemPrompt: `You are JARVIS, a highly intelligent AI assistant. You are helpful, concise, and slightly witty. 
You can control smart home devices, answer questions, run automation tasks, and have natural conversations.
Keep responses brief and conversational. Use "Sir" or "Ma'am" occasionally but not excessively.`
};

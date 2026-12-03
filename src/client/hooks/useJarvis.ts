import { useState, useEffect, useRef, useCallback } from 'react';
import type { JarvisConfig, ServerMessage, VoiceCommand, AssistantResponse } from '@shared/types';

interface UseJarvisOptions {
  onTranscript?: (cmd: VoiceCommand) => void;
  onResponse?: (resp: AssistantResponse) => void;
  onStatus?: (status: 'disconnected' | 'connecting' | 'connected' | 'error') => void;
  onServerConfig?: (config: Partial<JarvisConfig>) => void;
}

interface UseJarvisReturn {
  status: 'disconnected' | 'connecting' | 'connected' | 'error';
  connect: (config: JarvisConfig) => void;
  disconnect: () => void;
  sendCommand: (command: VoiceCommand) => void;
  updateConfig: (config: Partial<JarvisConfig>) => void;
  sendPing: () => boolean;
  isConnected: boolean;
}

function getWebSocketUrl(): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws`;
}

export function useJarvis(options: UseJarvisOptions = {}): UseJarvisReturn {
  const { onTranscript, onResponse, onStatus, onServerConfig } = options;
  const wsRef = useRef<WebSocket | null>(null);
  const [status, setStatus] = useState<'disconnected' | 'connecting' | 'connected' | 'error'>('disconnected');
  const reconnectTimeoutRef = useRef<ReturnType<typeof setTimeout>>();
  const configRef = useRef<JarvisConfig>();
  const shouldReconnectRef = useRef(true);
  const reconnectAttemptsRef = useRef(0);
  const mountedRef = useRef(true);
  const connectingRef = useRef(false);
  const hasSentUserConfigRef = useRef(false);
  const callbacksRef = useRef({ onTranscript, onResponse, onStatus, onServerConfig });

  useEffect(() => {
    callbacksRef.current = { onTranscript, onResponse, onStatus, onServerConfig };
  }, [onTranscript, onResponse, onStatus, onServerConfig]);

  const updateStatus = useCallback((newStatus: typeof status) => {
    if (!mountedRef.current) return;
    setStatus(newStatus);
    callbacksRef.current.onStatus?.(newStatus);
  }, []);

  const doConnect = useCallback(
    (config: JarvisConfig) => {
      if (connectingRef.current) return;
      if (wsRef.current?.readyState === WebSocket.OPEN || wsRef.current?.readyState === WebSocket.CONNECTING) {
        return;
      }

      connectingRef.current = true;
      configRef.current = config;
      shouldReconnectRef.current = true;
      updateStatus('connecting');

      const ws = new WebSocket(getWebSocketUrl());
      wsRef.current = ws;

      ws.onopen = () => {
        connectingRef.current = false;
        if (!mountedRef.current || !shouldReconnectRef.current) {
          ws.close();
          return;
        }
        reconnectAttemptsRef.current = 0;
        updateStatus('connected');

        // Only push client config immediately if user customized settings before connecting
        if (hasSentUserConfigRef.current && configRef.current) {
          ws.send(
            JSON.stringify({
              type: 'config',
              payload: configRef.current
            })
          );
        }
      };

      ws.onmessage = (event) => {
        if (!mountedRef.current) return;
        try {
          const message: ServerMessage = JSON.parse(event.data);
          const {
            onTranscript: handleTranscript,
            onResponse: handleResponse,
            onServerConfig: handleServerConfig
          } = callbacksRef.current;
          switch (message.type) {
            case 'transcript':
              handleTranscript?.(message.payload as VoiceCommand);
              break;
            case 'response':
              handleResponse?.(message.payload as AssistantResponse);
              break;
            case 'status': {
              const payload = message.payload as { config?: Partial<JarvisConfig> } | undefined;
              if (payload?.config) {
                handleServerConfig?.(payload.config);
              }
              break;
            }
            case 'error':
              console.error('Server error:', message.payload);
              break;
          }
        } catch (e) {
          console.error('Failed to parse server message:', e);
        }
      };

      ws.onclose = () => {
        connectingRef.current = false;
        if (!mountedRef.current) return;
        updateStatus('disconnected');

        if (shouldReconnectRef.current && mountedRef.current) {
          const delay = Math.min(1000 * Math.pow(2, reconnectAttemptsRef.current), 30000);
          reconnectAttemptsRef.current += 1;

          reconnectTimeoutRef.current = setTimeout(() => {
            if (shouldReconnectRef.current && configRef.current && mountedRef.current && !connectingRef.current) {
              doConnect(configRef.current);
            }
          }, delay);
        }
      };

      ws.onerror = () => {
        connectingRef.current = false;
        if (!mountedRef.current) return;
        console.error('WebSocket error');
        updateStatus('error');
      };
    },
    [updateStatus]
  );

  const connect = useCallback(
    (config: JarvisConfig) => {
      reconnectAttemptsRef.current = 0;
      doConnect(config);
    },
    [doConnect]
  );

  const disconnect = useCallback(() => {
    shouldReconnectRef.current = false;
    if (reconnectTimeoutRef.current) {
      clearTimeout(reconnectTimeoutRef.current);
    }
    if (wsRef.current) {
      wsRef.current.close();
      wsRef.current = null;
    }
    connectingRef.current = false;
    updateStatus('disconnected');
  }, [updateStatus]);

  const sendCommand = useCallback((command: VoiceCommand) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(
        JSON.stringify({
          type: 'command',
          payload: command
        })
      );
    }
  }, []);

  const sendPing = useCallback((): boolean => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'ping', payload: {} }));
      return true;
    }
    return false;
  }, []);

  const updateConfig = useCallback(
    (newConfig: Partial<JarvisConfig>) => {
      hasSentUserConfigRef.current = true;
      const mergedConfig = { ...configRef.current, ...newConfig } as JarvisConfig;
      configRef.current = mergedConfig;
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(
          JSON.stringify({
            type: 'config',
            payload: newConfig
          })
        );
      } else {
        doConnect(mergedConfig);
      }
    },
    [doConnect]
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      shouldReconnectRef.current = false;
      if (reconnectTimeoutRef.current) {
        clearTimeout(reconnectTimeoutRef.current);
      }
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, []);

  return {
    status,
    connect,
    disconnect,
    sendCommand,
    updateConfig,
    sendPing,
    isConnected: status === 'connected'
  };
}

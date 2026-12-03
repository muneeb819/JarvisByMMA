import { useState, useEffect, useCallback } from 'react';
import type { JarvisConfig, LLMProvider, STTProvider, TTSProvider } from '@shared/types';

interface SettingsPanelProps {
  config: JarvisConfig;
  onChange: (config: Partial<JarvisConfig>) => void;
  onClose: () => void;
  onTestConnection?: () => Promise<{ ok: boolean; message: string }>;
  isConnected: boolean;
}

const DEFAULT_MODEL_FOR_PROVIDER: Record<LLMProvider, string> = {
  deepgram: 'gpt-4o-mini',
  openai: 'gpt-4-turbo-preview',
  anthropic: 'claude-3-5-sonnet-20241022',
  local: 'llama3',
  custom: 'gpt-4o-mini'
};

export function SettingsPanel({ config, onChange, onClose, onTestConnection, isConnected }: SettingsPanelProps) {
  const [apiKey, setApiKey] = useState(config.apiKey || '');
  const [deepgramApiKey, setDeepgramApiKey] = useState(config.deepgramApiKey || '');
  const [showApiKey, setShowApiKey] = useState(false);
  const [showDeepgramKey, setShowDeepgramKey] = useState(false);
  const [testStatus, setTestStatus] = useState<string | null>(null);

  useEffect(() => {
    setApiKey(config.apiKey || '');
  }, [config.apiKey]);

  useEffect(() => {
    setDeepgramApiKey(config.deepgramApiKey || '');
  }, [config.deepgramApiKey]);

  const handleFieldChange = useCallback(
    (key: keyof JarvisConfig, value: unknown) => {
      onChange({ [key]: value } as Partial<JarvisConfig>);
    },
    [onChange]
  );

  const handleProviderChange = useCallback(
    (provider: LLMProvider) => {
      if (provider === 'deepgram') {
        onChange({
          llmProvider: 'deepgram',
          llmModel: DEFAULT_MODEL_FOR_PROVIDER.deepgram,
          sttProvider: 'deepgram',
          sttModel: config.sttModel || 'nova-3',
          ttsProvider: 'deepgram',
          ttsModel: config.ttsModel || 'aura-2-thalia-en'
        });
      } else {
        onChange({
          llmProvider: provider,
          llmModel: DEFAULT_MODEL_FOR_PROVIDER[provider]
        });
      }
    },
    [onChange, config.sttModel, config.ttsModel]
  );

  const handleApiKeyChange = useCallback(
    (value: string) => {
      setApiKey(value);
      handleFieldChange('apiKey', value);
    },
    [handleFieldChange]
  );

  const handleUniversalDeepgramKeyChange = useCallback(
    (value: string) => {
      setDeepgramApiKey(value);
      onChange({ deepgramApiKey: value });
    },
    [onChange]
  );

  const testConnection = useCallback(async () => {
    setTestStatus('Testing...');
    if (onTestConnection) {
      const result = await onTestConnection();
      setTestStatus(result.message);
      return;
    }
    try {
      const res = await fetch('/health');
      if (res.ok) {
        const data = (await res.json()) as { sessions?: number };
        setTestStatus(`OK (${data.sessions ?? 0} active sessions)`);
      } else {
        setTestStatus(`Health check failed (${res.status})`);
      }
    } catch {
      setTestStatus('Connection check failed');
    }
  }, [onTestConnection]);

  const isUniversalDeepgram = config.llmProvider === 'deepgram';

  return (
    <div className="settings-overlay" onClick={onClose} role="dialog" aria-modal="true" aria-label="JARVIS Settings">
      <div className="settings-panel" onClick={(e) => e.stopPropagation()}>
        <div className="settings-header">
          <h2>JARVIS Settings</h2>
          <button className="close-btn" onClick={onClose} aria-label="Close settings">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        <div className="settings-content">
          <section className="settings-section">
            <h3>Universal AI &amp; LLM Provider</h3>
            <div className="setting-row">
              <label>Provider</label>
              <select
                value={config.llmProvider}
                onChange={(e) => handleProviderChange(e.target.value as LLMProvider)}
              >
                <option value="deepgram">Deepgram Universal (LLM + STT + TTS)</option>
                <option value="openai">OpenAI</option>
                <option value="anthropic">Anthropic</option>
                <option value="local">Local (Ollama)</option>
                <option value="custom">Custom Endpoint</option>
              </select>
            </div>

            <div className="setting-row">
              <label>Model</label>
              <input
                type="text"
                value={config.llmModel}
                onChange={(e) => handleFieldChange('llmModel', e.target.value)}
                placeholder={isUniversalDeepgram ? 'gpt-4o-mini' : 'gpt-4-turbo-preview'}
              />
            </div>

            {!isUniversalDeepgram && (
              <div className="setting-row">
                <label>LLM API Key</label>
                <div className="api-key-input">
                  <input
                    type={showApiKey ? 'text' : 'password'}
                    value={apiKey}
                    onChange={(e) => handleApiKeyChange(e.target.value)}
                    placeholder={isConnected ? 'Server .env or enter key' : 'Enter API key'}
                  />
                  <button
                    type="button"
                    className="toggle-visibility"
                    onClick={() => setShowApiKey((prev) => !prev)}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                      <circle cx="12" cy="12" r="3" />
                    </svg>
                  </button>
                </div>
              </div>
            )}

            <div className="setting-row">
              <label>{isUniversalDeepgram ? 'Universal Key' : 'Deepgram Key'}</label>
              <div className="api-key-input">
                <input
                  type={showDeepgramKey ? 'text' : 'password'}
                  value={deepgramApiKey}
                  onChange={(e) => handleUniversalDeepgramKeyChange(e.target.value)}
                  placeholder={isConnected ? 'Server DEEPGRAM_API_KEY or enter universal key' : 'Enter Deepgram API key'}
                />
                <button
                  type="button"
                  className="toggle-visibility"
                  onClick={() => setShowDeepgramKey((prev) => !prev)}
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                    <circle cx="12" cy="12" r="3" />
                  </svg>
                </button>
              </div>
            </div>

            <div className="setting-actions">
              <button className="test-btn" onClick={testConnection} disabled={!isConnected}>
                Test Connection
              </button>
              {testStatus && <span className="test-status">{testStatus}</span>}
            </div>
          </section>

          <section className="settings-section">
            <h3>Speech (STT &amp; TTS)</h3>
            <div className="setting-row">
              <label>STT Provider</label>
              <select
                value={config.sttProvider || 'deepgram'}
                onChange={(e) => handleFieldChange('sttProvider', e.target.value as STTProvider)}
              >
                <option value="deepgram">Deepgram (Nova)</option>
                <option value="browser">Browser Web Speech</option>
              </select>
            </div>

            <div className="setting-row">
              <label>STT Model</label>
              <input
                type="text"
                value={config.sttModel || 'nova-3'}
                onChange={(e) => handleFieldChange('sttModel', e.target.value)}
                placeholder="nova-3"
              />
            </div>

            <div className="setting-row">
              <label>TTS Provider</label>
              <select
                value={config.ttsProvider || 'deepgram'}
                onChange={(e) => handleFieldChange('ttsProvider', e.target.value as TTSProvider)}
              >
                <option value="deepgram">Deepgram (Aura)</option>
                <option value="browser">Browser SpeechSynthesis</option>
              </select>
            </div>

            <div className="setting-row">
              <label>TTS Model</label>
              <input
                type="text"
                value={config.ttsModel || 'aura-2-thalia-en'}
                onChange={(e) => handleFieldChange('ttsModel', e.target.value)}
                placeholder="aura-2-thalia-en"
              />
            </div>

            <div className="setting-row">
              <label>Language</label>
              <select value={config.language} onChange={(e) => handleFieldChange('language', e.target.value)}>
                <option value="en-US">English (US)</option>
                <option value="en-GB">English (UK)</option>
                <option value="es-ES">Spanish</option>
                <option value="fr-FR">French</option>
                <option value="de-DE">German</option>
                <option value="ja-JP">Japanese</option>
                <option value="zh-CN">Chinese</option>
              </select>
            </div>

            <div className="setting-row">
              <label>Wake Word</label>
              <input
                type="text"
                value={config.wakeWord || ''}
                onChange={(e) => handleFieldChange('wakeWord', e.target.value || undefined)}
                placeholder="jarvis (optional)"
              />
            </div>

            <div className="setting-row">
              <label>Browser Voice</label>
              <input
                type="text"
                value={config.voice || ''}
                onChange={(e) => handleFieldChange('voice', e.target.value || undefined)}
                placeholder="Browser default"
              />
            </div>
          </section>

          <section className="settings-section">
            <h3>System Prompt</h3>
            <textarea
              value={config.systemPrompt}
              onChange={(e) => handleFieldChange('systemPrompt', e.target.value)}
              rows={8}
              className="system-prompt"
              placeholder="Define JARVIS personality and capabilities..."
            />
          </section>
        </div>
      </div>
    </div>
  );
}

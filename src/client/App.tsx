import { useState, useEffect, useCallback, useRef, type FormEvent } from 'react';
import { VoiceVisualizer } from './components/VoiceVisualizer';
import { TranscriptLog } from './components/TranscriptLog';
import { SettingsPanel } from './components/SettingsPanel';
import { useJarvis } from './hooks/useJarvis';
import { DEFAULT_CONFIG, type JarvisConfig, type VoiceCommand, type AssistantResponse } from '@shared/types';

function generateId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

function speakWithBrowserTTS(text: string, language: string, voiceName?: string): void {
  if (typeof window === 'undefined' || !('speechSynthesis' in window) || !text.trim()) return;
  try {
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = language || 'en-US';
    if (voiceName) {
      const voices = window.speechSynthesis.getVoices();
      const match = voices.find((v) => v.name.toLowerCase().includes(voiceName.toLowerCase()));
      if (match) utterance.voice = match;
    }
    window.speechSynthesis.speak(utterance);
  } catch {
    // Ignore browser TTS errors in unsupported environments
  }
}

function App() {
  const [config, setConfig] = useState<JarvisConfig>({ ...DEFAULT_CONFIG });
  const [showSettings, setShowSettings] = useState(false);
  const [ttsEnabled, setTtsEnabled] = useState(DEFAULT_CONFIG.ttsProvider === 'deepgram');
  const [textInput, setTextInput] = useState('');
  const [transcripts, setTranscripts] = useState<Array<VoiceCommand | AssistantResponse>>([]);
  const activeAudioRef = useRef<HTMLAudioElement | null>(null);

  const playAudioUrl = useCallback((url: string) => {
    try {
      if (activeAudioRef.current) {
        activeAudioRef.current.pause();
      }
      const audio = new Audio(url);
      activeAudioRef.current = audio;
      void audio.play().catch((err) => {
        console.warn('Audio playback blocked by browser autoplay policy:', err);
      });
    } catch {
      // ignore playback errors
    }
  }, []);

  const handleServerConfig = useCallback((serverCfg: Partial<JarvisConfig>) => {
    setConfig((prev) => ({ ...prev, ...serverCfg }));
    if (serverCfg.ttsProvider === 'deepgram') {
      setTtsEnabled(true);
    }
  }, []);

  const handleResponse = useCallback(
    (resp: AssistantResponse) => {
      setTranscripts((prev) => [...prev, resp]);
      if (!ttsEnabled) return;

      if (resp.audioUrl) {
        playAudioUrl(resp.audioUrl);
      } else if (config.ttsProvider === 'deepgram') {
        const dgKey = config.deepgramApiKey || config.apiKey;
        void fetch('/api/tts', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(dgKey ? { 'X-Deepgram-Key': dgKey } : {})
          },
          body: JSON.stringify({
            text: resp.text,
            model: config.ttsModel || 'aura-2-thalia-en'
          })
        })
          .then((r) => (r.ok ? r.blob() : null))
          .then((blob) => {
            if (!blob) return;
            const url = URL.createObjectURL(blob);
            playAudioUrl(url);
          })
          .catch(() => {});
      } else {
        speakWithBrowserTTS(resp.text, config.language, config.voice);
      }
    },
    [ttsEnabled, config.language, config.voice, config.ttsProvider, config.ttsModel, config.deepgramApiKey, playAudioUrl]
  );

  const { status, connect, disconnect, sendCommand, updateConfig, sendPing, isConnected } = useJarvis({
    onTranscript: useCallback((cmd: VoiceCommand) => {
      setTranscripts((prev) => [...prev, cmd]);
    }, []),
    onResponse: handleResponse,
    onServerConfig: handleServerConfig,
    onStatus: () => {}
  });

  useEffect(() => {
    connect(config);
    return () => disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connect, disconnect]);

  const handleVoiceCommand = useCallback(
    (transcript: string, confidence: number) => {
      sendCommand({
        id: generateId(),
        transcript,
        confidence,
        timestamp: Date.now()
      });
    },
    [sendCommand]
  );

  const handleTextSubmit = useCallback(
    (e: FormEvent) => {
      e.preventDefault();
      const trimmed = textInput.trim();
      if (!trimmed || !isConnected) return;
      handleVoiceCommand(trimmed, 1.0);
      setTextInput('');
    },
    [textInput, isConnected, handleVoiceCommand]
  );

  const handleConfigChange = useCallback(
    (newConfig: Partial<JarvisConfig>) => {
      setConfig((prev) => ({ ...prev, ...newConfig }));
      if (newConfig.ttsProvider === 'deepgram') {
        setTtsEnabled(true);
      }
      updateConfig(newConfig);
    },
    [updateConfig]
  );

  const handleTestConnection = useCallback(async () => {
    const pingSent = sendPing();
    try {
      const res = await fetch('/health');
      if (res.ok) {
        const data = (await res.json()) as { sessions?: number };
        return {
          ok: true,
          message: `Connected (${data.sessions ?? 0} active sessions${pingSent ? ', WS ping sent' : ''})`
        };
      }
      return { ok: false, message: `Health check returned HTTP ${res.status}` };
    } catch {
      return { ok: false, message: 'Unable to reach /health endpoint' };
    }
  }, [sendPing]);

  return (
    <div className="jarvis-app">
      <header className="jarvis-header">
        <div className="logo">
          <svg viewBox="0 0 64 64" className="jarvis-icon">
            <circle cx="32" cy="32" r="30" fill="none" stroke="currentColor" strokeWidth="2" />
            <path d="M32 10 v44 M10 32 h44" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            <circle cx="32" cy="32" r="12" fill="none" stroke="currentColor" strokeWidth="1.5" />
            <circle cx="32" cy="32" r="6" fill="currentColor" />
          </svg>
          <span className="jarvis-title">JARVIS</span>
        </div>

        <div className={`status-indicator ${status}`}>
          <span className="status-dot"></span>
          <span className="status-text">{status}</span>
        </div>

        <div className="header-actions">
          <button
            className={`settings-btn ${ttsEnabled ? 'active' : ''}`}
            onClick={() => setTtsEnabled((prev) => !prev)}
            aria-label={ttsEnabled ? 'Mute voice output' : 'Enable voice output'}
            title={ttsEnabled ? 'TTS On' : 'TTS Off'}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
              {ttsEnabled ? (
                <path d="M15.54 8.46a5 5 0 0 1 0 7.07M19.07 4.93a10 10 0 0 1 0 14.14" />
              ) : (
                <line x1="23" y1="9" x2="17" y2="15" />
              )}
            </svg>
          </button>

          <button className="settings-btn" onClick={() => setShowSettings(!showSettings)} aria-label="Settings">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <circle cx="12" cy="12" r="3" />
              <path d="M12 1v2M12 21v2M4.22 4.22l1.42 1.42M18.36 18.36l1.42 1.42M1 12h2M21 12h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42" />
            </svg>
          </button>
        </div>
      </header>

      <main className="jarvis-main">
        <VoiceVisualizer
          status={status}
          isListening={status === 'connected'}
          language={config.language}
          sttProvider={config.sttProvider}
          sttModel={config.sttModel}
          deepgramApiKey={config.deepgramApiKey || config.apiKey}
          onVoiceCommand={handleVoiceCommand}
        />

        <TranscriptLog transcripts={transcripts} onClear={() => setTranscripts([])} />

        <form className="command-input-bar" onSubmit={handleTextSubmit}>
          <input
            type="text"
            value={textInput}
            onChange={(e) => setTextInput(e.target.value)}
            placeholder={isConnected ? 'Type a command to JARVIS...' : 'Connecting to JARVIS...'}
            disabled={!isConnected}
            aria-label="Command input"
          />
          <button type="submit" disabled={!isConnected || !textInput.trim()}>
            Send
          </button>
        </form>
      </main>

      {showSettings && (
        <SettingsPanel
          config={config}
          onChange={handleConfigChange}
          onClose={() => setShowSettings(false)}
          onTestConnection={handleTestConnection}
          isConnected={isConnected}
        />
      )}
    </div>
  );
}

export default App;

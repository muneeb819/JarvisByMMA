import { useEffect, useRef, useState, useCallback } from 'react';

interface VoiceVisualizerProps {
  status: 'disconnected' | 'connecting' | 'connected' | 'error';
  isListening: boolean;
  language?: string;
  onVoiceCommand: (transcript: string, confidence: number) => void;
}

export function VoiceVisualizer({ status, language = 'en-US', onVoiceCommand }: VoiceVisualizerProps) {
  const [audioLevel, setAudioLevel] = useState(0);
  const [liveTranscript, setLiveTranscript] = useState('');
  const [isListeningState, setIsListeningState] = useState(false);

  const audioContextRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const animationRef = useRef<number>();
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const recognitionRef = useRef<SpeechRecognition | null>(null);
  const onVoiceCommandRef = useRef(onVoiceCommand);
  const isListeningStateRef = useRef(isListeningState);

  useEffect(() => {
    onVoiceCommandRef.current = onVoiceCommand;
  }, [onVoiceCommand]);

  useEffect(() => {
    isListeningStateRef.current = isListeningState;
  }, [isListeningState]);

  // Update SpeechRecognition language whenever config.language changes
  useEffect(() => {
    if (recognitionRef.current) {
      recognitionRef.current.lang = language || 'en-US';
    }
  }, [language]);

  // Initialize Speech Recognition once
  useEffect(() => {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;

    if (!SpeechRecognition) {
      console.warn('Speech Recognition not supported in this browser');
      return;
    }

    const recog = new SpeechRecognition();
    recog.continuous = true;
    recog.interimResults = true;
    recog.lang = language || 'en-US';
    recog.maxAlternatives = 3;

    recog.onresult = (event: SpeechRecognitionEvent) => {
      let finalTranscript = '';
      let interimTranscript = '';
      let maxConfidence = 0;

      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        const alt = result[0];
        if (result.isFinal) {
          finalTranscript += alt.transcript;
          maxConfidence = Math.max(maxConfidence, alt.confidence);
        } else {
          interimTranscript += alt.transcript;
        }
      }

      setLiveTranscript(interimTranscript || finalTranscript);

      if (finalTranscript.trim()) {
        onVoiceCommandRef.current(finalTranscript.trim(), maxConfidence || 0.9);
        setLiveTranscript('');
      }
    };

    recog.onerror = (event: SpeechRecognitionErrorEvent) => {
      if (event.error === 'no-speech' || event.error === 'aborted') return;
      console.error('Speech recognition error:', event.error);
      setIsListeningState(false);
    };

    recog.onend = () => {
      if (isListeningStateRef.current) {
        try {
          recog.start();
        } catch {
          // Ignore restart errors
        }
      }
    };

    recognitionRef.current = recog;

    return () => {
      try {
        recog.stop();
      } catch {
        // ignore
      }
    };
  }, []);

  const updateAudioLevel = useCallback(() => {
    if (!analyserRef.current || !isListeningStateRef.current) {
      setAudioLevel(0);
      return;
    }
    const dataArray = new Uint8Array(analyserRef.current.frequencyBinCount);
    analyserRef.current.getByteFrequencyData(dataArray);
    const sum = dataArray.reduce((a, b) => a + b, 0);
    const average = sum / dataArray.length;
    setAudioLevel(average / 255);
    animationRef.current = requestAnimationFrame(updateAudioLevel);
  }, []);

  const startListening = useCallback(async () => {
    if (!recognitionRef.current || isListeningStateRef.current) return;

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true }
      });
      mediaStreamRef.current = stream;

      const audioContext = new AudioContext();
      audioContextRef.current = audioContext;

      const source = audioContext.createMediaStreamSource(stream);
      const analyser = audioContext.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.8;
      source.connect(analyser);
      analyserRef.current = analyser;

      recognitionRef.current.start();
      isListeningStateRef.current = true;
      setIsListeningState(true);
      updateAudioLevel();
    } catch (err) {
      console.error('Failed to start listening:', err);
      mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
      mediaStreamRef.current = null;
      audioContextRef.current?.close();
      audioContextRef.current = null;
      analyserRef.current = null;
      isListeningStateRef.current = false;
      setIsListeningState(false);
    }
  }, [updateAudioLevel]);

  const stopListening = useCallback(() => {
    if (!recognitionRef.current || !isListeningStateRef.current) return;

    isListeningStateRef.current = false;
    setIsListeningState(false);
    setAudioLevel(0);
    try {
      recognitionRef.current.stop();
    } catch {
      // ignore
    }

    if (animationRef.current) {
      cancelAnimationFrame(animationRef.current);
    }

    mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
    mediaStreamRef.current = null;
    audioContextRef.current?.close();
    audioContextRef.current = null;
    analyserRef.current = null;
  }, []);

  const toggleListening = useCallback(() => {
    if (status !== 'connected') return;
    if (isListeningStateRef.current) {
      stopListening();
    } else {
      void startListening();
    }
  }, [status, startListening, stopListening]);

  // Stop listening automatically if connection drops
  useEffect(() => {
    if (status !== 'connected' && isListeningStateRef.current) {
      stopListening();
    }
  }, [status, stopListening]);

  // Spacebar shortcut to toggle listening (when not typing in form controls)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== 'Space') return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON') {
        return;
      }
      e.preventDefault();
      toggleListening();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [toggleListening]);

  useEffect(() => {
    return () => {
      if (animationRef.current) {
        cancelAnimationFrame(animationRef.current);
      }
      mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
      audioContextRef.current?.close();
      try {
        recognitionRef.current?.stop();
      } catch {
        // ignore
      }
    };
  }, []);

  const visualizerClasses = ['visualizer-core', isListeningState ? 'active' : ''].filter(Boolean).join(' ');

  return (
    <div className="voice-visualizer">
      <div
        className={visualizerClasses}
        data-active={isListeningState}
        onClick={toggleListening}
        role="button"
        tabIndex={0}
        aria-label={isListeningState ? 'Stop listening' : 'Start listening'}
      >
        <svg className="orbital-rings" viewBox="0 0 300 300">
          <defs>
            <filter id="glow">
              <feGaussianBlur stdDeviation="4" result="coloredBlur" />
              <feMerge>
                <feMergeNode in="coloredBlur" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>
          </defs>

          <circle
            className="ring outer"
            cx="150"
            cy="150"
            r={120 + audioLevel * 30}
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            style={{ filter: 'url(#glow)', opacity: 0.6 }}
          />

          <circle
            className="ring middle"
            cx="150"
            cy="150"
            r={90 + audioLevel * 20}
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            style={{ filter: 'url(#glow)', opacity: 0.4 }}
          />

          <circle
            className="ring inner"
            cx="150"
            cy="150"
            r={60 + audioLevel * 15}
            fill="none"
            stroke="currentColor"
            strokeWidth="1"
            style={{ filter: 'url(#glow)', opacity: 0.3 }}
          />

          <circle
            className="core"
            cx="150"
            cy="150"
            r={30 + audioLevel * 20}
            fill="currentColor"
            style={{ filter: 'url(#glow)' }}
          />

          {Array.from({ length: 32 }).map((_, i) => {
            const angle = (i / 32) * Math.PI * 2;
            const radius = 45 + audioLevel * 25;
            const x = 150 + Math.cos(angle) * radius;
            const y = 150 + Math.sin(angle) * radius;
            const x2 = 150 + Math.cos(angle) * (radius + 15 + audioLevel * 20);
            const y2 = 150 + Math.sin(angle) * (radius + 15 + audioLevel * 20);
            return (
              <line
                key={i}
                className="freq-bar"
                x1={x}
                y1={y}
                x2={x2}
                y2={y2}
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                style={{ opacity: 0.5 + audioLevel * 0.5 }}
              />
            );
          })}
        </svg>

        <div className="visualizer-overlay">
          <div className="status-text">
            {status === 'connecting' && 'Initializing...'}
            {status === 'connected' && !isListeningState && 'Click or press Space'}
            {status === 'connected' && isListeningState && 'Listening...'}
            {status === 'error' && 'Connection error'}
            {status === 'disconnected' && 'Disconnected'}
          </div>

          {liveTranscript && (
            <div className="live-transcript">
              <span className="transcript-prefix">▋</span>
              <span>{liveTranscript}</span>
            </div>
          )}
        </div>
      </div>

      <div className="visualizer-controls">
        <button
          className={`mic-button ${isListeningState ? 'recording' : ''}`}
          onClick={toggleListening}
          disabled={status !== 'connected'}
          aria-label={isListeningState ? 'Stop listening' : 'Start listening'}
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
            <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z" />
            <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
            <line x1="12" y1="19" x2="12" y2="22" />
          </svg>
        </button>

        <div className="audio-meter">
          <div className="meter-fill" style={{ width: `${audioLevel * 100}%` }} />
        </div>
      </div>
    </div>
  );
}

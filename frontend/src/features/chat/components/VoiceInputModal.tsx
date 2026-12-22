import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { FiAlertCircle, FiCheck, FiChevronDown, FiGlobe, FiMic, FiVolume2 } from 'react-icons/fi';
import { Button, Modal } from '@/components/ui';
import { VoiceWaveform } from '@/components/voice/VoiceWaveform';
import { streamOfElement, useAudioFrames } from '@/components/voice/useAudioFrames';
import { extractErrorMessage } from '@/utils/errors';
import { useChatStore } from '@/stores/chatStore';
import { voiceService, VOICE_LANGUAGES } from '@/services/voiceService';
import styles from './VoiceInputModal.module.css';

const LANGUAGE_STORAGE_KEY = 'haive-voice-language';

// Same candidate order this app would want on any browser: opus-in-webm is
// what Chrome/Edge/Firefox record natively and is on Sarvam's documented
// supported-format list; mp4/ogg cover Safari and older browsers. An empty
// string falls through to the browser's own MediaRecorder default rather
// than failing outright.
const MIME_TYPE_CANDIDATES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/ogg'];

function pickSupportedMimeType(): string {
  if (typeof MediaRecorder === 'undefined') return '';
  for (const type of MIME_TYPE_CANDIDATES) {
    if (MediaRecorder.isTypeSupported(type)) return type;
  }
  return '';
}

function readStoredLanguage(): string {
  try {
    const stored = localStorage.getItem(LANGUAGE_STORAGE_KEY);
    if (stored && VOICE_LANGUAGES.some((l) => l.code === stored)) return stored;
  } catch {
    // localStorage can throw in a locked-down browser context — fall back silently.
  }
  return VOICE_LANGUAGES[0].code;
}

type Phase = 'idle' | 'recording' | 'transcribing' | 'sending' | 'speaking';

const EASE: [number, number, number, number] = [0.2, 0.9, 0.3, 1];

// The microphone's face for each phase: a mic to start, stop while listening, a speaker while answering.
const MIC_ICON: Record<Phase, 'mic' | 'stop' | 'speaker'> = {
  idle: 'mic',
  recording: 'stop',
  transcribing: 'mic',
  sending: 'mic',
  speaking: 'speaker',
};

// The four steps of one voice turn, and which one each phase is on (-1: not started).
const STEPS = ['Listening', 'Understanding', 'Thinking', 'Answering'] as const;
const STEP_OF: Record<Phase, number> = { idle: -1, recording: 0, transcribing: 1, sending: 2, speaking: 3 };

// Waits for chatStore's existing streaming lifecycle to finish for this
// specific conversation, then returns the final assistant text — this is
// the ONLY hook point into the existing chat pipeline; nothing about how
// the agent reasons, calls tools, or bills is touched. Voice behaves exactly
// like a normal typed message because it IS one, sent through
// useChatStore.getState().sendMessage — the same function ChatInput.tsx uses.
function waitForAssistantReply(conversationId: string, timeoutMs = 90_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      const state = useChatStore.getState();
      if (state.streamingConversationId === conversationId) return;
      const messages = state.messages[conversationId] ?? [];
      const last = [...messages].reverse().find((m) => m.role === 'assistant');
      if (!last) return;
      settled = true;
      clearTimeout(timer);
      unsub();
      if (last.status === 'complete' && last.content.trim()) resolve(last.content);
      else if (last.status === 'stopped') reject(new Error('Generation was stopped.'));
      else reject(new Error('No response was received.'));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      unsub();
      reject(new Error('Timed out waiting for a response.'));
    }, timeoutMs);
    const unsub = useChatStore.subscribe(finish);
    finish();
  });
}

export interface VoiceInputModalProps {
  open: boolean;
  onClose: () => void;
}

export function VoiceInputModal({ open, onClose }: VoiceInputModalProps) {
  const [language, setLanguage] = useState(readStoredLanguage);
  const [phase, setPhase] = useState<Phase>('idle');
  const [transcript, setTranscript] = useState('');
  const [responseText, setResponseText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [lastAudioBlob, setLastAudioBlob] = useState<Blob | null>(null);
  // Streams for the orb and waveform to follow: the microphone while recording, the answer's voice while it plays.
  const [micStream, setMicStream] = useState<MediaStream | null>(null);
  const [replyStream, setReplyStream] = useState<MediaStream | null>(null);
  const [elapsed, setElapsed] = useState(0);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    if (!open) {
      // Closing mid-flow must never leave a mic hot or audio playing in the background.
      if (recorderRef.current && recorderRef.current.state !== 'inactive') recorderRef.current.stop();
      streamRef.current?.getTracks().forEach((t) => t.stop());
      audioRef.current?.pause();
      setPhase('idle');
      setTranscript('');
      setResponseText('');
      setError(null);
      setLastAudioBlob(null);
      setMicStream(null);
      setReplyStream(null);
    }
  }, [open]);

  // Seconds recorded, shown beside the waveform.
  useEffect(() => {
    if (phase !== 'recording') return;
    setElapsed(0);
    const started = Date.now();
    const timer = setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 250);
    return () => clearInterval(timer);
  }, [phase]);

  const changeLanguage = (code: string) => {
    setLanguage(code);
    try {
      localStorage.setItem(LANGUAGE_STORAGE_KEY, code);
    } catch {
      // Non-fatal — the selection still works for this session.
    }
  };

  const playBlob = (blob: Blob): Promise<void> =>
    new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      audioRef.current = audio;
      audio.onended = () => {
        URL.revokeObjectURL(url);
        setReplyStream(null);
        resolve();
      };
      audio.onerror = () => {
        URL.revokeObjectURL(url);
        setReplyStream(null);
        reject(new Error('Audio playback failed.'));
      };
      audio
        .play()
        // Once it plays, the orb can follow the voice (null where the browser can't: it animates instead).
        .then(() => setReplyStream(streamOfElement(audio)))
        .catch((err: unknown) => {
          URL.revokeObjectURL(url);
          reject(err instanceof Error ? err : new Error('Audio playback failed.'));
        });
    });

  const runVoiceTurn = async (blob: Blob) => {
    if (blob.size === 0) {
      setError('The recording was empty. Please try again.');
      setPhase('idle');
      return;
    }

    setPhase('transcribing');
    try {
      const { transcript: text } = await voiceService.transcribe(blob, language);
      setTranscript(text);

      setPhase('sending');
      const activeAgentId = useChatStore.getState().activeAgentId;
      await useChatStore.getState().sendMessage(text, activeAgentId ?? undefined, undefined, { voice: true });
      const conversationId = useChatStore.getState().activeConversationId;
      if (!conversationId) throw new Error('No response was received.');
      const reply = await waitForAssistantReply(conversationId);
      setResponseText(reply);

      setPhase('speaking');
      try {
        const audioBlob = await voiceService.speak(reply, language);
        setLastAudioBlob(audioBlob);
        await playBlob(audioBlob);
      } catch (speakErr) {
        // The text response already landed in the normal chat UI and above
        // — a TTS/playback failure is real but shouldn't erase that.
        setError(extractErrorMessage(speakErr));
      }
      setPhase('idle');
    } catch (err) {
      setError(extractErrorMessage(err));
      setPhase('idle');
    }
  };

  const startRecording = async () => {
    setError(null);
    setTranscript('');
    setResponseText('');
    setLastAudioBlob(null);

    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setError('Voice input is not supported in this browser.');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      setMicStream(stream);
      const mimeType = pickSupportedMimeType();
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      chunksRef.current = [];
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };
      recorder.onstop = () => {
        streamRef.current?.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
        setMicStream(null);
        const finalBlob = new Blob(chunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        chunksRef.current = [];
        void runVoiceTurn(finalBlob);
      };
      recorder.start();
      recorderRef.current = recorder;
      setPhase('recording');
    } catch (err) {
      const name = err instanceof DOMException ? err.name : '';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') setError('Microphone permission is required.');
      else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') setError('No microphone was found.');
      else setError('Unable to access the microphone.');
    }
  };

  const stopRecording = () => {
    if (recorderRef.current && recorderRef.current.state !== 'inactive') recorderRef.current.stop();
  };

  const retry = () => {
    setError(null);
    setPhase('idle');
  };

  const replay = () => {
    if (lastAudioBlob) void playBlob(lastAudioBlob).catch((err: unknown) => setError(extractErrorMessage(err)));
  };

  const phaseLabel: Record<Phase, string> = {
    idle: 'Start speaking',
    recording: 'Recording… tap to stop',
    transcribing: 'Recognizing speech…',
    sending: 'Thinking…',
    speaking: 'Speaking…',
  };

  const activeStep = STEP_OF[phase];
  // The halo around the mic swells with the voice: written straight to a CSS variable, no re-renders.
  const haloRef = useRef<HTMLSpanElement>(null);
  const liveStream = phase === 'recording' ? micStream : phase === 'speaking' ? replyStream : null;
  useAudioFrames(
    liveStream,
    (level) => haloRef.current?.style.setProperty('--level', level.toFixed(3)),
    () => haloRef.current?.style.setProperty('--level', '0'),
  );
  const micIcon = MIC_ICON[phase];

  const elapsedLabel = `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, '0')}`;

  return (
    <Modal open={open} onClose={onClose} title="Haive AI Voice" maxWidth={480}>
      <div className={styles.body}>
        <label className={styles.languageRow}>
          <span className={styles.languageLabel}>
            <FiGlobe aria-hidden /> Language
          </span>
          <span className={styles.selectWrap}>
            <select
              className={styles.select}
              value={language}
              disabled={phase !== 'idle'}
              onChange={(e) => changeLanguage(e.target.value)}
            >
              {VOICE_LANGUAGES.map((l) => (
                <option key={l.code} value={l.code}>
                  {l.label}
                </option>
              ))}
            </select>
            <FiChevronDown className={styles.selectChevron} aria-hidden />
          </span>
        </label>

        <div className={styles.stage}>
          <span className={styles.stageGlow} data-phase={phase} aria-hidden />
          <button
            type="button"
            className={styles.micButton}
            data-phase={phase}
            onClick={phase === 'idle' ? () => void startRecording() : phase === 'recording' ? stopRecording : undefined}
            disabled={phase !== 'idle' && phase !== 'recording'}
            aria-label={phase === 'recording' ? 'Stop recording' : 'Start speaking'}
          >
            <span ref={haloRef} className={styles.micHalo} aria-hidden />
            <span className={styles.micRipple} aria-hidden />
            <span className={styles.micRipple} aria-hidden />
            <span className={styles.micSpinner} aria-hidden />
            <span className={styles.micFace}>
              <AnimatePresence mode="wait" initial={false}>
                <motion.span
                  key={micIcon}
                  className={styles.micIcon}
                  initial={{ opacity: 0, scale: 0.6 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.6 }}
                  transition={{ duration: 0.16, ease: EASE }}
                  aria-hidden
                >
                  {micIcon === 'stop' ? <span className={styles.stopSquare} /> : micIcon === 'speaker' ? <FiVolume2 /> : <FiMic />}
                </motion.span>
              </AnimatePresence>
            </span>
          </button>

          <div className={styles.waveSlot}>
            <AnimatePresence>
              {phase === 'recording' && (
                <motion.div
                  key="wave"
                  className={styles.waveRow}
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: 6 }}
                  transition={{ duration: 0.2, ease: EASE }}
                >
                  <span className={styles.recDot} aria-hidden />
                  <VoiceWaveform stream={micStream} active bars={28} size="sm" />
                  <span className={styles.timer}>{elapsedLabel}</span>
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          <AnimatePresence mode="wait" initial={false}>
            <motion.span
              key={phase}
              className={styles.phaseLabel}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -6 }}
              transition={{ duration: 0.18, ease: EASE }}
              aria-live="polite"
            >
              {phaseLabel[phase]}
            </motion.span>
          </AnimatePresence>
          {phase === 'idle' && !transcript && !error && <span className={styles.hint}>Tap the orb and ask anything — the answer is read back to you.</span>}
        </div>

        <ol className={styles.steps} aria-label="Progress">
          {STEPS.map((step, index) => (
            <li
              key={step}
              className={styles.step}
              data-state={activeStep === -1 ? 'todo' : index < activeStep ? 'done' : index === activeStep ? 'active' : 'todo'}
            >
              <span className={styles.stepDot}>{activeStep > index ? <FiCheck size={10} /> : null}</span>
              <span className={styles.stepLabel}>{step}</span>
            </li>
          ))}
        </ol>

        <AnimatePresence initial={false}>
          {error && (
            <motion.div
              key="error"
              className={styles.errorBox}
              role="alert"
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: 'auto' }}
              exit={{ opacity: 0, height: 0 }}
              transition={{ duration: 0.22, ease: EASE }}
            >
              <FiAlertCircle size={16} />
              <span>{error}</span>
              <Button type="button" variant="ghost" size="sm" onClick={retry}>
                Try again
              </Button>
            </motion.div>
          )}

          {transcript && (
            <motion.div
              key="transcript"
              className={`${styles.textBlock} ${styles.textBlockYou}`}
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -6 }}
              transition={{ duration: 0.26, ease: EASE }}
            >
              <span className={styles.textLabel}>Transcript</span>
              <p className={styles.textValue}>{transcript}</p>
            </motion.div>
          )}

          {responseText && (
            <motion.div
              key="response"
              className={`${styles.textBlock} ${styles.textBlockAnswer}`}
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -6 }}
              transition={{ duration: 0.26, ease: EASE, delay: 0.05 }}
            >
              <span className={styles.textLabel}>AI Response</span>
              <p className={styles.textValue}>{responseText}</p>
              {lastAudioBlob && phase === 'idle' && (
                <Button type="button" variant="ghost" size="sm" onClick={replay}>
                  <FiVolume2 size={14} /> Play response
                </Button>
              )}
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </Modal>
  );
}

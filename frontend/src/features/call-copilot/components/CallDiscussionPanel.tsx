import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import clsx from 'clsx';
import { FiCornerDownLeft, FiMic, FiPlay, FiRotateCcw, FiSquare, FiVolume2, FiAlertCircle } from 'react-icons/fi';
import { callCopilotService, type CallDiscussion, type DiscussionMessage } from '@/services/callCopilotService';
import { voiceService } from '@/services/voiceService';
import { useAssistantStore } from '@/stores/assistantStore';
import { extractErrorMessage } from '@/utils/errors';
import { listen, MicrophoneError, type Listening } from '@/components/assistant/voice/listen';
import { SpeechQueue } from '@/components/assistant/voice/speechQueue';
import styles from './CallDiscussionPanel.module.css';

const LANGUAGE_KEY = 'haive-voice-language';

function voiceLanguage(): string {
  const fromSettings = useAssistantStore.getState().settings?.language;
  if (fromSettings) return fromSettings;
  try {
    return localStorage.getItem(LANGUAGE_KEY) || 'en';
  } catch {
    return 'en';
  }
}

function clock(seconds: number | null): string {
  if (seconds === null || seconds === undefined) return '';
  const s = Math.max(0, Math.round(seconds));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

const GROUNDED_LABEL: Record<string, string> = {
  transcript: 'From the transcript',
  report: 'From the AI Coach report',
  both: 'From the transcript and report',
  suggestion: 'A suggestion built on this call',
  not_in_call: 'The call doesn’t show this',
};

type VoiceState = 'idle' | 'listening' | 'transcribing' | 'speaking';

// "Ask Haive about this call": a conversation about one reviewed call. Every
// answer comes from the call's own transcript and report (python-agent
// app/agent/call_discussion.py); the moments it rests on are listed under it,
// checked against the transcript, and each plays the recording from there.
// Ask by typing or by voice; an answer to a spoken question is read aloud,
// and tapping the mic while Haive speaks interrupts it and listens.
export function CallDiscussionPanel({ sessionId, onSeek, ownerName }: { sessionId: string; onSeek?: (at: number) => void; ownerName?: string }) {
  const queryClient = useQueryClient();
  const key = ['call-discussion', sessionId];
  const { data, isLoading, isError, refetch } = useQuery({ queryKey: key, queryFn: () => callCopilotService.getDiscussion(sessionId) });
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState<string | null>(null);
  const [voice, setVoice] = useState<VoiceState>('idle');
  const listening = useRef<Listening | null>(null);
  const speakNext = useRef(false);
  const endRef = useRef<HTMLDivElement>(null);
  const speech = useMemo(
    () =>
      new SpeechQueue(
        voiceLanguage,
        (speaking) => setVoice((v) => (speaking ? 'speaking' : v === 'speaking' ? 'idle' : v)),
        (message) => toast.error(message, { id: 'call-discussion-voice' }),
      ),
    [],
  );
  useEffect(() => () => speech.stop(), [speech]);

  const ask = useMutation({
    mutationFn: (question: string) => callCopilotService.askAboutCall(sessionId, question),
    onMutate: (question) => setPending(question),
    onSuccess: (thread: CallDiscussion) => {
      queryClient.setQueryData(key, thread);
      const last = thread.messages[thread.messages.length - 1];
      if (speakNext.current && last?.role === 'assistant') speech.say(last.text);
      speakNext.current = false;
    },
    onError: (err) => {
      speakNext.current = false;
      toast.error(extractErrorMessage(err));
    },
    onSettled: () => setPending(null),
  });
  const clear = useMutation({
    mutationFn: () => callCopilotService.clearDiscussion(sessionId),
    onSuccess: (thread) => queryClient.setQueryData(key, thread),
  });

  const messages = data?.messages ?? [];
  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end', behavior: 'smooth' });
  }, [messages.length, pending]);

  const send = (question: string, byVoice = false) => {
    const text = question.trim();
    if (!text || ask.isPending) return;
    speech.stop();
    speakNext.current = byVoice;
    setDraft('');
    ask.mutate(text);
  };

  const talk = async () => {
    if (listening.current) {
      listening.current.stop();
      return;
    }
    speech.stop();
    try {
      listening.current = await listen();
    } catch (err) {
      toast.error(err instanceof MicrophoneError ? err.message : extractErrorMessage(err), { id: 'call-discussion-mic' });
      return;
    }
    setVoice('listening');
    const blob = await listening.current.result;
    listening.current = null;
    if (!blob) {
      setVoice('idle');
      return;
    }
    setVoice('transcribing');
    try {
      const { transcript } = await voiceService.transcribe(blob, voiceLanguage());
      setVoice('idle');
      if (!transcript.trim()) {
        toast('Haive didn’t catch that — try again.', { id: 'call-discussion-mic' });
        return;
      }
      send(transcript, true);
    } catch (err) {
      setVoice('idle');
      toast.error(extractErrorMessage(err), { id: 'call-discussion-mic' });
    }
  };

  if (isLoading) return <div className={styles.loading}>Loading the conversation…</div>;
  if (isError)
    return (
      <div className={styles.loading}>
        Couldn’t load the conversation.{' '}
        <button type="button" className={styles.linkButton} onClick={() => void refetch()}>
          Try again
        </button>
      </div>
    );

  const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant');
  const suggestions = messages.length === 0 ? (data?.starters ?? []) : (lastAssistant?.followUps ?? []);

  return (
    <div className={styles.panel}>
      <div className={styles.intro}>
        <span>
          Ask anything about this call{ownerName ? ` by ${ownerName}` : ''}. Answers come from its transcript and AI Coach report, with the moments they rest on.
        </span>
        {messages.length > 0 && (
          <button type="button" className={styles.linkButton} onClick={() => clear.mutate()} disabled={clear.isPending || ask.isPending}>
            <FiRotateCcw aria-hidden /> Start over
          </button>
        )}
      </div>

      <div className={styles.thread} aria-live="polite">
        {messages.map((m, i) => (
          <Message key={`${m.at}-${i}`} message={m} onSeek={onSeek} onListen={() => {
              speech.stop();
              speech.say(m.text);
            }} />
        ))}
        {pending && (
          <>
            <div className={clsx(styles.bubble, styles.user)}>{pending}</div>
            <div className={clsx(styles.bubble, styles.assistant, styles.thinking)}>
              <span className={styles.dots} aria-hidden>
                <i />
                <i />
                <i />
              </span>
              Reading the call…
            </div>
          </>
        )}
        <div ref={endRef} />
      </div>

      {suggestions.length > 0 && !pending && (
        <div className={styles.suggestions}>
          {suggestions.map((q) => (
            <button key={q} type="button" className={styles.suggestion} onClick={() => send(q)}>
              {q}
            </button>
          ))}
        </div>
      )}

      <form
        className={styles.composer}
        onSubmit={(e) => {
          e.preventDefault();
          send(draft);
        }}
      >
        <button
          type="button"
          className={clsx(styles.mic, voice === 'listening' && styles.micOn)}
          onClick={() => void talk()}
          aria-label={voice === 'listening' ? 'Stop listening' : voice === 'speaking' ? 'Interrupt and ask' : 'Ask by voice'}
          title={voice === 'listening' ? 'Listening — tap when done' : 'Ask by voice'}
          disabled={voice === 'transcribing' || ask.isPending}
        >
          <FiMic aria-hidden />
        </button>
        <textarea
          className={styles.input}
          rows={1}
          value={draft}
          placeholder={voice === 'listening' ? 'Listening…' : voice === 'transcribing' ? 'Writing down what you said…' : 'e.g. Why did this call score so low?'}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              send(draft);
            }
          }}
          maxLength={2000}
          disabled={ask.isPending}
        />
        {voice === 'speaking' ? (
          <button type="button" className={styles.send} onClick={() => speech.stop()} aria-label="Stop speaking">
            <FiSquare aria-hidden />
          </button>
        ) : (
          <button type="submit" className={styles.send} disabled={!draft.trim() || ask.isPending} aria-label="Ask">
            <FiCornerDownLeft aria-hidden />
          </button>
        )}
      </form>
    </div>
  );
}

function Message({ message, onSeek, onListen }: { message: DiscussionMessage; onSeek?: (at: number) => void; onListen: () => void }) {
  if (message.role === 'user') return <div className={clsx(styles.bubble, styles.user)}>{message.text}</div>;
  return (
    <div className={clsx(styles.bubble, styles.assistant)}>
      <div className={styles.markdown}>
        <ReactMarkdown remarkPlugins={[remarkGfm]}>{message.text}</ReactMarkdown>
      </div>
      {!!message.citations?.length && (
        <ul className={styles.citations}>
          {message.citations.map((c, i) => (
            <li key={`${c.lineId}-${i}`}>
              <button
                type="button"
                className={styles.citation}
                onClick={() => c.at !== null && onSeek?.(c.at)}
                disabled={c.at === null || !onSeek}
                title={c.at !== null && onSeek ? 'Play the recording from here' : undefined}
              >
                {c.at !== null && (
                  <span className={styles.time}>
                    <FiPlay aria-hidden /> {clock(c.at)}
                  </span>
                )}
                {c.speaker && c.speaker !== 'Unlabelled' && <span className={styles.speaker}>{c.speaker}</span>}
                <span className={styles.quote}>“{c.quote}”</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {!!message.warnings?.length && (
        <p className={styles.warning}>
          <FiAlertCircle aria-hidden /> {message.warnings.join(' ')}
        </p>
      )}
      <div className={styles.meta}>
        {message.grounded && <span>{GROUNDED_LABEL[message.grounded] ?? ''}</span>}
        <button type="button" className={styles.listen} onClick={onListen} aria-label="Listen to this answer">
          <FiVolume2 aria-hidden /> Listen
        </button>
      </div>
    </div>
  );
}

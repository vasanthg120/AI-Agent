import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import clsx from 'clsx';
import { FiCornerDownLeft, FiMic, FiPlay, FiRotateCcw, FiSquare, FiVolume2, FiAlertCircle, FiZap, FiUsers } from 'react-icons/fi';
import { callCopilotService, openingOf, type CallDiscussion, type DiscussionMessage } from '@/services/callCopilotService';
import { voiceService } from '@/services/voiceService';
import { extractErrorMessage } from '@/utils/errors';
import { listen, MicrophoneError, type Listening } from '@/components/assistant/voice/listen';
import { readCoachLanguage, useCoachSpeaker } from '../coachVoice';
import styles from './CallDiscussionPanel.module.css';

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

const END_ROLEPLAY = 'Let’s stop the role-play. How did I do?';

type VoiceState = 'idle' | 'listening' | 'transcribing';

const inCharacter = (m: DiscussionMessage) => m.role === 'assistant' && (m.roleplay === 'start' || m.roleplay === 'continue');

// The AI Coach as a conversation about one reviewed call (the Ask Haive tab).
// The coach decides what kind of reply is needed — a short answer, an example,
// the moment that mattered, a role-play as the customer, the complete review —
// from the call's own transcript and review (python-agent call_discussion.py);
// the moments it rests on are listed under it and play the recording.
//
// Voice: an answer to a spoken question is said aloud — its short spoken form,
// never the lists on screen. When the coach asks something back (or plays the
// customer), it listens for the reply once it stops talking. Tapping the mic
// while it speaks interrupts it. Everything belongs to this call: switching
// calls stops the voice, and a late answer goes to the call it was asked about.
export function CallDiscussionPanel({ sessionId, onSeek, ownerName }: { sessionId: string; onSeek?: (at: number) => void; ownerName?: string }) {
  const queryClient = useQueryClient();
  const { data, isLoading, isError, refetch } = useQuery({ queryKey: ['call-discussion', sessionId], queryFn: () => callCopilotService.getDiscussion(sessionId) });
  const [draft, setDraft] = useState('');
  const [voiceState, setVoiceState] = useState<VoiceState>('idle');
  const listening = useRef<Listening | null>(null);
  const current = useRef(sessionId);
  current.current = sessionId;
  // Listen for the person's answer once the coach has finished saying this reply.
  const listenAfter = useRef(false);
  const endRef = useRef<HTMLDivElement>(null);

  const voice = useCoachSpeaker(readCoachLanguage, (cut) => {
    const again = listenAfter.current && !cut;
    listenAfter.current = false;
    if (again) void talk();
  });

  // Another call, or the tab closing: stop talking and listening about this one.
  useEffect(
    () => () => {
      listenAfter.current = false;
      voice.stop();
      listening.current?.cancel();
      listening.current = null;
    },
    [sessionId], // eslint-disable-line react-hooks/exhaustive-deps
  );

  const sayReply = (thread: CallDiscussion, forSession: string, aloud: boolean) => {
    if (forSession !== current.current || !aloud) return;
    const last = thread.messages[thread.messages.length - 1];
    if (last?.role !== 'assistant') return;
    listenAfter.current = !!last.awaitsReply || !!thread.state?.roleplayActive;
    voice.say(last.spoken || last.text);
  };

  const ask = useMutation({
    // The reply comes in the language picked for the AI Coach (and is spoken in it), whatever language was typed.
    mutationFn: (v: { sessionId: string; question: string; byVoice: boolean }) =>
      callCopilotService.askAboutCall(v.sessionId, v.question, { byVoice: v.byVoice, language: readCoachLanguage() }),
    onSuccess: (thread: CallDiscussion, v) => {
      // The call it was asked about, even if another call is on screen now.
      queryClient.setQueryData(['call-discussion', v.sessionId], thread);
      sayReply(thread, v.sessionId, v.byVoice);
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });
  const coach = useMutation({
    mutationFn: (v: { sessionId: string }) => callCopilotService.startCoaching(v.sessionId, readCoachLanguage()),
    onSuccess: (thread: CallDiscussion, v) => {
      queryClient.setQueryData(['call-discussion', v.sessionId], thread);
      // "Coach me" is a tap: the coach speaks.
      const said = openingOf(thread, readCoachLanguage());
      if (said && v.sessionId === current.current) voice.say(said.spoken || said.text);
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });
  const clear = useMutation({
    mutationFn: (v: { sessionId: string }) => callCopilotService.clearDiscussion(v.sessionId),
    onSuccess: (thread, v) => queryClient.setQueryData(['call-discussion', v.sessionId], thread),
  });

  const asking = ask.isPending && ask.variables?.sessionId === sessionId;
  const coaching = coach.isPending && coach.variables?.sessionId === sessionId;
  const pending = asking ? ask.variables?.question ?? null : null;
  const messages = data?.messages ?? [];
  const roleplay = !!data?.state?.roleplayActive;

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end', behavior: 'smooth' });
  }, [messages.length, pending, coaching]);

  const send = (question: string, byVoice = false) => {
    const text = question.trim();
    if (!text || ask.isPending) return;
    listenAfter.current = false;
    voice.stop();
    setDraft('');
    ask.mutate({ sessionId, question: text, byVoice });
  };

  async function talk() {
    if (listening.current) {
      listening.current.stop();
      return;
    }
    listenAfter.current = false;
    voice.stop();
    const forSession = sessionId;
    try {
      listening.current = await listen();
    } catch (err) {
      toast.error(err instanceof MicrophoneError ? err.message : extractErrorMessage(err), { id: 'call-discussion-mic' });
      return;
    }
    setVoiceState('listening');
    const blob = await listening.current.result;
    listening.current = null;
    if (!blob || forSession !== current.current) {
      setVoiceState('idle');
      return;
    }
    setVoiceState('transcribing');
    try {
      const { transcript } = await voiceService.transcribe(blob, readCoachLanguage());
      setVoiceState('idle');
      if (forSession !== current.current) return;
      if (!transcript.trim()) {
        toast('Haive didn’t catch that — try again.', { id: 'call-discussion-mic' });
        return;
      }
      send(transcript, true);
    } catch (err) {
      setVoiceState('idle');
      toast.error(extractErrorMessage(err), { id: 'call-discussion-mic' });
    }
  }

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
  const suggestions = roleplay ? [] : messages.length === 0 ? (data?.starters ?? []) : (lastAssistant?.followUps ?? []);
  const lastByVoice = [...messages].reverse().find((m) => m.role === 'user')?.byVoice ?? false;

  return (
    <div className={styles.panel}>
      <div className={styles.intro}>
        <span>
          Talk to your AI Coach about this call{ownerName ? ` by ${ownerName}` : ''}: what went wrong, what to say instead, or practise it. Answers come from
          the call itself, with the moments they rest on.
        </span>
        {messages.length > 0 && (
          <button
            type="button"
            className={styles.linkButton}
            onClick={() => {
              voice.stop();
              clear.mutate({ sessionId });
            }}
            disabled={clear.isPending || asking || coaching}
          >
            <FiRotateCcw aria-hidden /> Start over
          </button>
        )}
      </div>

      {messages.length === 0 && !coaching && (
        <button type="button" className={styles.coachMe} onClick={() => coach.mutate({ sessionId })}>
          <FiZap aria-hidden />
          <span>
            <strong>Coach me on this call</strong>
            <small>What you missed, what to change and what to do next.</small>
          </span>
        </button>
      )}

      {roleplay && (
        <div className={styles.roleplay} role="status">
          <FiUsers aria-hidden />
          <span>Role-play: your coach is playing the customer. Reply as you would on the call.</span>
          <button type="button" className={styles.linkButton} onClick={() => send(END_ROLEPLAY, lastByVoice)} disabled={asking}>
            End and get feedback
          </button>
        </div>
      )}

      <div className={styles.thread} aria-live="polite">
        {messages.map((m, i) => (
          <Message
            key={`${m.at}-${i}`}
            message={m}
            onSeek={onSeek}
            onListen={() => {
              listenAfter.current = false;
              voice.say(m.spoken || m.text);
            }}
          />
        ))}
        {(pending || coaching) && (
          <>
            {pending && <div className={clsx(styles.bubble, styles.user)}>{pending}</div>}
            <div className={clsx(styles.bubble, styles.assistant, styles.thinking)}>
              <span className={styles.dots} aria-hidden>
                <i />
                <i />
                <i />
              </span>
              {roleplay ? 'The customer is thinking…' : 'Thinking about the call…'}
            </div>
          </>
        )}
        <div ref={endRef} />
      </div>

      {suggestions.length > 0 && !pending && !coaching && (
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
          className={clsx(styles.mic, voiceState === 'listening' && styles.micOn)}
          onClick={() => void talk()}
          aria-label={voiceState === 'listening' ? 'Stop listening' : voice.speaking ? 'Interrupt and speak' : 'Talk to the coach'}
          title={voiceState === 'listening' ? 'Listening — tap when done' : voice.speaking ? 'Interrupt and speak' : 'Talk to the coach'}
          disabled={voiceState === 'transcribing' || asking || coaching}
        >
          <FiMic aria-hidden />
        </button>
        <textarea
          className={styles.input}
          rows={1}
          value={draft}
          placeholder={
            voiceState === 'listening'
              ? 'Listening…'
              : voiceState === 'transcribing'
                ? 'Writing down what you said…'
                : roleplay
                  ? 'Your reply to the customer…'
                  : 'e.g. What should I have asked?'
          }
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              send(draft);
            }
          }}
          maxLength={2000}
          disabled={asking}
        />
        {voice.speaking ? (
          <button
            type="button"
            className={styles.send}
            onClick={() => {
              listenAfter.current = false;
              voice.stop();
            }}
            aria-label="Stop speaking"
          >
            <FiSquare aria-hidden />
          </button>
        ) : (
          <button type="submit" className={styles.send} disabled={!draft.trim() || asking} aria-label="Send">
            <FiCornerDownLeft aria-hidden />
          </button>
        )}
      </form>
    </div>
  );
}

function Message({ message, onSeek, onListen }: { message: DiscussionMessage; onSeek?: (at: number) => void; onListen: () => void }) {
  if (message.role === 'user') return <div className={clsx(styles.bubble, styles.user)}>{message.text}</div>;
  const customer = inCharacter(message);
  return (
    <div className={clsx(styles.bubble, styles.assistant, customer && styles.asCustomer)}>
      {customer && <span className={styles.role}>{message.roleplay === 'start' ? 'Role-play' : 'As the customer'}</span>}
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
        {!customer && message.grounded && <span>{GROUNDED_LABEL[message.grounded] ?? ''}</span>}
        <button type="button" className={styles.listen} onClick={onListen} aria-label="Listen to this reply">
          <FiVolume2 aria-hidden /> Listen
        </button>
      </div>
    </div>
  );
}

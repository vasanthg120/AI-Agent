import { useState } from 'react';
import clsx from 'clsx';
import { FiMessageCircle, FiMic, FiSend, FiSquare } from 'react-icons/fi';
import { assistantVoice } from '@/components/assistant/AssistantVoice';
import { useAssistantStore } from '@/stores/assistantStore';
import { useChatStore } from '@/stores/chatStore';
import { usePageContextStore } from '@/stores/pageContextStore';
import { askHaive } from './askHaive';
import s from './Views.module.css';

const STARTERS = ['What needs my attention today?', 'How are sales doing this month?', 'Which customers should we follow up first?'];

const VOICE_TEXT: Record<string, string> = {
  listening: 'Listening… tap the microphone again when you’re done',
  transcribing: 'Got it — writing it down…',
  thinking: 'Haive is thinking…',
  speaking: 'Haive is answering — tap the microphone to interrupt',
};

/**
 * Ask Haive anything about the business, typed or spoken. A typed question
 * opens a fresh conversation in the Haive window; a spoken one is answered
 * aloud by the app's voice assistant (the same voice, settings and history).
 * Haive answers within the person's own access, and anything it offers to do
 * still waits for their approval.
 */
export function AskHaive({ questions }: { questions?: string[] }) {
  const [question, setQuestion] = useState('');
  const voiceState = useAssistantStore((st) => st.voiceState);
  const heard = useAssistantStore((st) => st.heard);
  const voiceEnabled = useAssistantStore((st) => st.settings?.voiceEnabled !== false);
  const starters = (questions?.length ? questions : STARTERS).slice(0, 3);
  const busyVoice = voiceState !== 'idle';

  const ask = (text: string) => {
    if (!text.trim()) return;
    // About the business in general, not something on another page.
    askHaive(text, null);
    setQuestion('');
  };

  const talk = () => {
    // Starting to listen (not finishing or interrupting): a fresh conversation about the business.
    if (voiceState === 'idle') {
      usePageContextStore.getState().setContext(null);
      useChatStore.getState().startNewConversation();
    }
    void assistantVoice.talk();
  };

  return (
    <section className={s.ask} aria-labelledby="ask-haive-title">
      <h2 id="ask-haive-title" className={s.askTitle}>
        <FiMessageCircle aria-hidden /> Ask Haive
      </h2>
      <form
        className={s.askForm}
        onSubmit={(e) => {
          e.preventDefault();
          ask(question);
        }}
      >
        <input
          className={s.askInput}
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          placeholder="Ask about revenue, customers, the team…"
          maxLength={2000}
          aria-label="Your question"
        />
        {voiceEnabled && (
          <button
            type="button"
            className={clsx(s.micButton, voiceState === 'listening' && s.micLive)}
            onClick={talk}
            disabled={voiceState === 'transcribing' || voiceState === 'thinking'}
            aria-label={voiceState === 'listening' ? 'Finish speaking' : voiceState === 'speaking' ? 'Interrupt Haive' : 'Ask by voice'}
            title={voiceState === 'idle' ? 'Ask by voice' : VOICE_TEXT[voiceState]}
          >
            {voiceState === 'listening' ? <FiSquare aria-hidden /> : <FiMic aria-hidden />}
          </button>
        )}
        <button type="submit" className={s.sendButton} disabled={!question.trim()} aria-label="Ask">
          <FiSend aria-hidden />
        </button>
      </form>
      {busyVoice ? (
        <p className={s.voiceLine} role="status" aria-live="polite">
          <span className={s.voiceDot} aria-hidden /> {VOICE_TEXT[voiceState]}
          {heard && voiceState !== 'listening' ? <span className={s.heard}> “{heard}”</span> : null}
        </p>
      ) : (
        <div className={s.starters}>
          {starters.map((q) => (
            <button key={q} type="button" className={s.starter} onClick={() => ask(q)}>
              {q}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

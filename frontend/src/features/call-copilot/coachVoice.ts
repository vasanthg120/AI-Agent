import { useEffect, useMemo, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { SpeechQueue } from '@/components/assistant/voice/speechQueue';
import { VOICE_LANGUAGES } from '@/services/voiceService';

// The AI Coach's voice: one remembered language for everything the coach says
// and hears (the opening, the conversation, the full report), and a speaker
// that tells its owner how speaking ended — finished, or cut off — so the coach
// can listen for the answer after a question, but never after being stopped.

const COACH_LANGUAGE_STORAGE_KEY = 'haive-ai-coach-voice-language';

// The coach's spoken language is its own remembered choice (not the language
// the call itself was transcribed in) — a sales rep may run a Tamil call but
// want the feedback in English, or the reverse. Defaults to English.
export function readCoachLanguage(): string {
  try {
    const stored = localStorage.getItem(COACH_LANGUAGE_STORAGE_KEY);
    if (stored && VOICE_LANGUAGES.some((l) => l.code === stored)) return stored;
  } catch {
    // localStorage can throw in a locked-down browser context — fall back silently.
  }
  return 'en';
}

export function storeCoachLanguage(code: string): void {
  try {
    localStorage.setItem(COACH_LANGUAGE_STORAGE_KEY, code);
  } catch {
    // Non-fatal — the selection still works for this session.
  }
}

export interface CoachSpeaker {
  speaking: boolean;
  /** The sentence playing now (for the voice animation). */
  audio: HTMLAudioElement | null;
  say: (text: string) => void;
  stop: () => void;
}

/**
 * Speaks the coach's replies sentence by sentence. `onDone(cut)` runs when it
 * goes quiet: `cut` is true when it was stopped or the voice failed.
 */
export function useCoachSpeaker(language: () => string, onDone?: (cut: boolean) => void): CoachSpeaker {
  const [speaking, setSpeaking] = useState(false);
  const [audio, setAudio] = useState<HTMLAudioElement | null>(null);
  const languageRef = useRef(language);
  languageRef.current = language;
  const doneRef = useRef(onDone);
  doneRef.current = onDone;
  const cut = useRef(false);

  const queue = useMemo(
    () =>
      new SpeechQueue(
        () => languageRef.current(),
        (on) => {
          setSpeaking(on);
          if (on) return;
          const wasCut = cut.current;
          cut.current = false;
          doneRef.current?.(wasCut);
        },
        (message) => {
          cut.current = true;
          toast.error(message, { id: 'ai-coach-voice' });
        },
        (_text, element) => setAudio(element),
      ),
    [],
  );
  useEffect(() => () => queue.stop(), [queue]);

  return useMemo(
    () => ({
      speaking,
      audio,
      say: (text: string) => {
        cut.current = false;
        queue.say(text);
      },
      stop: () => {
        cut.current = true;
        queue.stop();
      },
    }),
    [speaking, audio, queue],
  );
}

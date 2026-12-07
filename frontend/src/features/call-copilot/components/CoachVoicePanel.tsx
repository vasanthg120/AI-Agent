import { useMemo } from 'react';
import clsx from 'clsx';
import { FiHeadphones, FiPause, FiPlay, FiRotateCcw, FiSquare, FiVolume2 } from 'react-icons/fi';
import { Button, IconButton } from '@/components/ui';
import { VoiceOrb } from '@/components/voice/VoiceOrb';
import { VoiceWaveform } from '@/components/voice/VoiceWaveform';
import { streamOfElement } from '@/components/voice/useAudioFrames';
import { VOICE_LANGUAGES } from '@/services/voiceService';
import { useCoachNarration } from '../useCoachNarration';
import styles from './AiCoachPanel.module.css';

/** "4:05" */
function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

// The AI Coach's spoken summary of THIS call in the language picked here — short
// and sweet: the score once, what worked, the one thing to fix first and what to
// do instead, the next step (about half a minute; the full report stays on
// screen). The speaker icon and the button are the same control on the same
// player (useCoachNarration): one summary, one voice, never two.
export function CoachVoicePanel({
  sessionId,
  languageCode,
  onLanguageChange,
}: {
  sessionId: string;
  languageCode: string;
  onLanguageChange: (code: string) => void;
}) {
  const narration = useCoachNarration(sessionId, languageCode);
  const { status, partIndex, partCount, sectionTitle, progress, elapsed, duration, buffering, error, audio } = narration;
  const language = VOICE_LANGUAGES.find((l) => l.code === languageCode)?.label ?? languageCode;
  // The voice as a stream, for the orb and waveform to move with (never changes what is heard).
  const stream = useMemo(() => streamOfElement(audio), [audio]);

  const where = sectionTitle && partCount > 0 ? `${sectionTitle} (${partIndex + 1} of ${partCount})` : null;
  let line: string;
  switch (status) {
    case 'preparing':
      line =
        languageCode === 'en'
          ? 'Preparing the summary…'
          : `Preparing the summary in ${language}… the first time in a language takes a few seconds.`;
      break;
    case 'playing':
      line = `Playing the summary${where ? ` — ${where}` : ''}${buffering ? ' · getting the next part ready…' : ''}`;
      break;
    case 'paused':
      line = `Paused${where ? ` — ${where}` : ''}`;
      break;
    case 'completed':
      line = 'Done.';
      break;
    case 'error':
      line = where ? `Stopped at ${where}.` : 'The summary could not be played.';
      break;
    default:
      line = `A 30-second summary in ${language}: your score, what worked, the one thing to fix and the next step.`;
  }

  const busy = status === 'preparing';
  const active = status === 'playing' || status === 'paused' || busy;
  // The speaker icon: the same play / pause as the buttons beside it.
  const speaker =
    status === 'playing'
      ? { icon: <FiPause />, label: 'Pause the AI Coach summary', onClick: narration.pause }
      : status === 'paused'
        ? { icon: <FiPlay />, label: 'Resume the AI Coach summary', onClick: narration.resume }
        : { icon: <FiVolume2 />, label: `Hear the AI Coach summary in ${language}`, onClick: narration.start };
  const showTime = status === 'playing' || status === 'paused' || status === 'completed';

  return (
    <section className={styles.voicePanel} aria-label="The AI Coach summary, read aloud">
      <div className={styles.voiceHead}>
          <span className={styles.voiceTitle}>
            <FiHeadphones aria-hidden /> AI Coach summary
          </span>
          <label className={styles.voiceLanguage}>
            <span>Language</span>
            <select
              className={styles.languageSelect}
              value={languageCode}
              onChange={(e) => onLanguageChange(e.target.value)}
              aria-label="Language for the spoken AI Coach summary"
            >
              {VOICE_LANGUAGES.map((l) => (
                <option key={l.code} value={l.code}>
                  {l.label}
                </option>
              ))}
            </select>
          </label>
          <IconButton icon={speaker.icon} label={speaker.label} onClick={speaker.onClick} disabled={busy} size="sm" active={status === 'playing'} />
        </div>

      <div className={styles.voiceButtons}>
        {(status === 'idle' || status === 'error') && (
          <Button type="button" size="sm" leftIcon={<FiPlay />} onClick={narration.start}>
            {status === 'error' ? 'Try again' : 'Hear the summary'}
          </Button>
        )}
        {busy && (
          <Button type="button" size="sm" loading disabled>
            Generating audio…
          </Button>
        )}
        {status === 'playing' && (
          <Button type="button" size="sm" variant="secondary" leftIcon={<FiPause />} onClick={narration.pause}>
            Pause
          </Button>
        )}
        {status === 'paused' && (
          <Button type="button" size="sm" leftIcon={<FiPlay />} onClick={narration.resume}>
            Resume
          </Button>
        )}
        {active && (
          <Button type="button" size="sm" variant="secondary" leftIcon={<FiSquare />} onClick={narration.stop}>
            Stop
          </Button>
        )}
        {(status === 'playing' || status === 'paused' || status === 'completed') && (
          <Button type="button" size="sm" variant={status === 'completed' ? 'primary' : 'secondary'} leftIcon={<FiRotateCcw />} onClick={narration.replay}>
            Replay
          </Button>
        )}
      </div>

      <div className={styles.voiceStatus} role="status" aria-live="polite">
        {active && (
          <VoiceOrb state={status === 'playing' && !buffering ? 'speaking' : busy || buffering ? 'thinking' : 'idle'} stream={status === 'playing' ? stream : null} size={26} />
        )}
        {status === 'playing' && !buffering && <VoiceWaveform stream={stream} active size="sm" bars={12} />}
        <span className={clsx(styles.voiceLine, status === 'error' && styles.voiceLineError)}>{line}</span>
      </div>

      {(showTime || (status === 'error' && progress > 0)) && (
        <div className={styles.voiceProgress}>
          <span
            className={styles.voiceTrack}
            role="progressbar"
            aria-label="How much of the summary has played"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(progress * 100)}
          >
            <span className={styles.voiceFill} style={{ width: `${Math.round(progress * 100)}%` }} />
          </span>
          <span className={styles.voiceTime}>
            {clock(elapsed)}
            {duration !== null && ` / ${clock(duration)}`}
          </span>
        </div>
      )}

      {error && (
        <p className={styles.voiceError} role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

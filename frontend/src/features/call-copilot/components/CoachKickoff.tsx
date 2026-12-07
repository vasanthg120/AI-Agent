import { useEffect, useMemo, useRef } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { FiMessageCircle, FiMic, FiPlay, FiSquare, FiVolume2, FiZap } from 'react-icons/fi';
import { Button } from '@/components/ui';
import { VoiceOrb } from '@/components/voice/VoiceOrb';
import { VoiceWaveform } from '@/components/voice/VoiceWaveform';
import { streamOfElement } from '@/components/voice/useAudioFrames';
import { callCopilotService, openingOf, type CallDiscussion } from '@/services/callCopilotService';
import { VOICE_LANGUAGES } from '@/services/voiceService';
import { extractErrorMessage } from '@/utils/errors';
import { useCoachSpeaker } from '../coachVoice';
import styles from './AiCoachPanel.module.css';

function clock(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

// "Coach me": the AI Coach's opening on this call — three short lines: what you
// missed, what to change, what to do next (never the report read out: business
// owners won't sit through it), written and spoken in the language picked here.
// "Talk it through" carries on in the conversation. One opening per person, call
// and language; hearing it again costs nothing, another language gets its own.
export function CoachKickoff({
  sessionId,
  languageCode,
  onLanguageChange,
  onOpenConversation,
  onSeek,
}: {
  sessionId: string;
  languageCode: string;
  onLanguageChange: (code: string) => void;
  onOpenConversation: () => void;
  onSeek?: (seconds: number) => void;
}) {
  const queryClient = useQueryClient();
  const current = useRef(sessionId);
  current.current = sessionId;
  // Reading the conversation costs nothing: an opening given earlier shows at once.
  const { data } = useQuery({ queryKey: ['call-discussion', sessionId], queryFn: () => callCopilotService.getDiscussion(sessionId), staleTime: 30_000 });
  const opening = openingOf(data, languageCode);
  const voice = useCoachSpeaker(() => languageCode);
  const stream = useMemo(() => streamOfElement(voice.audio), [voice.audio]);

  // Another call, or the panel closing: the coach stops talking about this one.
  useEffect(() => () => voice.stop(), [sessionId]); // eslint-disable-line react-hooks/exhaustive-deps

  const coach = useMutation({
    mutationFn: (v: { sessionId: string; language: string }) => callCopilotService.startCoaching(v.sessionId, v.language),
    onSuccess: (thread: CallDiscussion, v) => {
      queryClient.setQueryData(['call-discussion', v.sessionId], thread);
      const said = openingOf(thread, v.language);
      if (said && v.sessionId === current.current) voice.say(said.spoken || said.text);
    },
    onError: (err) => toast.error(extractErrorMessage(err), { id: 'ai-coach-opening' }),
  });
  const busy = coach.isPending && coach.variables?.sessionId === sessionId;

  const start = () => {
    if (opening) voice.say(opening.spoken || opening.text);
    else coach.mutate({ sessionId, language: languageCode });
  };

  const moments = (opening?.citations ?? []).filter((c) => c.at !== null);

  return (
    <section className={styles.voicePanel} aria-label="AI Coach">
      <div className={styles.voiceHead}>
        <span className={styles.voiceTitle}>
          <FiZap aria-hidden /> Your AI Coach
        </span>
        <label className={styles.voiceLanguage}>
          <span>Language</span>
          <select className={styles.languageSelect} value={languageCode} onChange={(e) => onLanguageChange(e.target.value)} aria-label="Language the AI Coach speaks">
            {VOICE_LANGUAGES.map((l) => (
              <option key={l.code} value={l.code}>
                {l.label}
              </option>
            ))}
          </select>
        </label>
      </div>

      {opening ? (
        <div className={styles.coachSays} aria-live="polite">
          <VoiceOrb state={voice.speaking ? 'speaking' : 'idle'} stream={voice.speaking ? stream : null} size={26} />
          <div className={styles.coachSaysBody}>
            {opening.text
              .split(/\n+/)
              .filter((line) => line.trim())
              .map((line, i) => (
                <p key={i} className={styles.coachText}>
                  {line}
                </p>
              ))}
            {onSeek && moments.length > 0 && (
              <div className={styles.coachMoments}>
                {moments.map((c, i) => (
                  <button key={`${c.lineId}-${i}`} type="button" className={styles.coachMoment} onClick={() => onSeek(c.at!)} title={`“${c.quote}” — play the recording from here`}>
                    <FiPlay aria-hidden /> {clock(c.at!)}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      ) : busy ? (
        <div className={styles.voiceStatus} role="status">
          <VoiceOrb state="thinking" size={26} />
          <span className={styles.voiceLine}>Reading the call for what matters most…</span>
        </div>
      ) : (
        <p className={styles.voiceLine}>What you missed, what to change and what to do next — in a few sentences, in the language you pick.</p>
      )}

      <div className={styles.voiceButtons}>
        {voice.speaking ? (
          <Button type="button" size="sm" variant="secondary" leftIcon={<FiSquare />} onClick={voice.stop}>
            Stop
          </Button>
        ) : (
          <Button type="button" size="sm" variant={opening ? 'secondary' : 'primary'} leftIcon={opening ? <FiVolume2 /> : <FiMic />} loading={busy} onClick={start}>
            {opening ? 'Hear it again' : 'Coach me'}
          </Button>
        )}
        {opening && (
          <Button type="button" size="sm" leftIcon={<FiMessageCircle />} onClick={onOpenConversation}>
            Talk it through
          </Button>
        )}
        {voice.speaking && <VoiceWaveform stream={stream} active size="sm" bars={12} />}
      </div>
    </section>
  );
}

import { create } from 'zustand';
import {
  callCopilotService,
  type CallController,
  type CallEvent,
  type CallRecommendation,
  type LiveCallSummary,
  type CoachingReport,
  type StartCallParams,
} from '@/services/callCopilotService';

export type CallStatus = 'idle' | 'starting' | 'recording' | 'ending' | 'ended' | 'error';

interface CallSessionState {
  status: CallStatus;
  sessionId: string | null;
  // Set alongside sessionId in onStarted — lets the summary modal compute a
  // real mm:ss for each coaching keyMoment the same way it can for a call
  // fetched from the Library (CallSessionDetail.createdAt), instead of the
  // live path being the one case with no anchor time at all.
  sessionStartedAt: string | null;
  contextBlob: string;
  transcript: string;
  // The transcript by part: answers can arrive out of order, the call's words must not.
  lines: Record<number, string>;
  // False while the connection is down; recording goes on and is sent afterwards.
  online: boolean;
  events: CallEvent[];
  recommendations: CallRecommendation[];
  sentiment: string | null;
  warning: string | null;
  error: string | null;
  summary: LiveCallSummary | null;
  // AI Sales Coach — arrives a few seconds after `summary` (fire-and-forget
  // server-side, see call-copilot.gateway.ts's onEnd), null until then.
  coaching: CoachingReport | null;
  controller: CallController | null;

  startCall: (params: StartCallParams) => void;
  appendAudioSegment: (blob: Blob, sequence: number, languageCode: string) => Promise<void>;
  // lastPart: resolves once the recorder has handed over its final part (see useSegmentedRecording.stop).
  endCall: (lastPart?: Promise<void>) => Promise<void>;
  reset: () => void;
}

const initialState = {
  status: 'idle' as CallStatus,
  sessionId: null as string | null,
  sessionStartedAt: null as string | null,
  contextBlob: '',
  transcript: '',
  lines: {} as Record<number, string>,
  online: true,
  events: [] as CallEvent[],
  recommendations: [] as CallRecommendation[],
  sentiment: null as string | null,
  warning: null as string | null,
  error: null as string | null,
  summary: null as LiveCallSummary | null,
  coaching: null as CoachingReport | null,
  controller: null as CallController | null,
};

/** Number keys are walked in ascending order, which is the order of the call. */
function transcriptOf(lines: Record<number, string>): string {
  return Object.keys(lines)
    .map(Number)
    .sort((a, b) => a - b)
    .map((n) => lines[n])
    .join(' ');
}

// Mirrors chatStore.ts's shape: plain state fields for a live session, a
// controller stashed after the service call returns, callbacks doing
// immutable `set()` merges as events arrive. One difference from chat: this
// is a single active call at a time (no per-conversation map), matching how
// only one call can realistically be in progress in one browser tab.
// Audio parts on their way to the server: ending a call waits for them.
let sending: Promise<unknown> = Promise.resolve();

export const useCallSessionStore = create<CallSessionState>((set, get) => ({
  ...initialState,

  startCall(params) {
    set({ ...initialState, status: 'starting' });
    const controller = callCopilotService.startCall(params, {
      onStarted: (sessionId) => set({ sessionId, sessionStartedAt: new Date().toISOString(), status: 'recording' }),
      onContextReady: (contextBlob) => set({ contextBlob }),
      onTranscript: (sequence, text) => {
        if (!text) return;
        set((state) => {
          const lines = { ...state.lines, [sequence]: text };
          return { lines, transcript: transcriptOf(lines) };
        });
      },
      onConnection: (online) => set({ online }),
      onAnalysis: (result) => {
        set((state) => ({
          sentiment: result.sentiment ?? state.sentiment,
          events: [...state.events, ...result.events],
          recommendations: [...state.recommendations, ...result.recommendations],
        }));
      },
      onSummary: (result) => set({ status: 'ended', summary: result }),
      onCoaching: (result) => set({ coaching: result }),
      onWarning: (message) => set({ warning: message }),
      onError: (err) => set({ status: 'error', error: err.message }),
    });
    set({ controller });
  },

  async appendAudioSegment(blob, sequence, languageCode) {
    const { controller, status } = get();
    // Every part counts: one recorded while the call is still being set up, and the last one sent as it ends.
    if (!controller || (status !== 'recording' && status !== 'starting' && status !== 'ending')) return;
    const send = controller.sendAudioSegment(blob, sequence, languageCode);
    sending = Promise.allSettled([sending, send]);
    await send;
  },

  async endCall(lastPart) {
    const { controller, status } = get();
    if (!controller || (status !== 'recording' && status !== 'starting')) return;
    set({ status: 'ending' });
    // "End" goes after the last part is handed over; the call then waits until all of them are saved.
    await lastPart;
    await sending;
    controller.end();
  },

  reset() {
    get().controller?.disconnect();
    set({ ...initialState });
  },
}));

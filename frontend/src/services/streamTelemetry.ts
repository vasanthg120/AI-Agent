// Tells the backend that the connection dropped while a chat reply was still
// arriving (agent monitoring's "streaming" failures). Only the drop is sent:
// the reason, the conversation id and whether the browser was online. No
// message text, and no organization or user id — the server takes those from
// the sign-in.
//
// Uses fetch rather than axiosClient on purpose: a background report must never
// show an error or sign anyone out.

import { env } from '@/config/env';
import { useAuthStore } from '@/stores/authStore';

const REASONS = ['ping timeout', 'transport close', 'transport error', 'io server disconnect'];
const RETRY_AFTER_MS = [3_000, 10_000, 30_000];

let leaving = false;

if (typeof window !== 'undefined') {
  // A closed or reloaded tab drops the connection too. That isn't a failure.
  window.addEventListener('pagehide', () => {
    leaving = true;
  });
  window.addEventListener('pageshow', () => {
    leaving = false;
  });
}

interface Report {
  reason: string;
  online: boolean;
  conversationId?: string;
}

async function send(report: Report, token: string, attempt: number): Promise<void> {
  try {
    const response = await fetch(`${env.apiUrl}/agent-monitoring/telemetry/stream-disconnect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(report),
    });
    // Anything the server answered is final, except "I'm not available".
    if (response.status < 500) return;
  } catch {
    // Still offline, most likely.
  }
  if (attempt >= RETRY_AFTER_MS.length) return;
  setTimeout(() => {
    // Signing out or switching account ends the report: it belongs to that session.
    if (useAuthStore.getState().accessToken === token) void send(report, token, attempt + 1);
  }, RETRY_AFTER_MS[attempt]);
}

/** For a drop while a reply was in flight. Stopping a reply never comes here,
 * and nor does the app closing its own connection. */
export function reportStreamDisconnect(reason: unknown, conversationId: string): void {
  const token = useAuthStore.getState().accessToken;
  if (leaving || !token || typeof reason !== 'string' || !REASONS.includes(reason)) return;
  const report: Report = { reason, online: typeof navigator === 'undefined' || navigator.onLine !== false };
  // A first message may not have its real id yet.
  if (/^[0-9a-fA-F]{24}$/.test(conversationId)) report.conversationId = conversationId;
  void send(report, token, 0);
}

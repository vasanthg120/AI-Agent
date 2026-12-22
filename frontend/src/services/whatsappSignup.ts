// WhatsApp Embedded Signup (Facebook JS SDK). The SDK popup reports the customer's WhatsApp Business Account and phone
// number through a window `message` event, and the exchangeable code through the FB.login callback. Both are only
// forwarded to the backend, which verifies every id against the token before using it — nothing here is trusted.

export const FACEBOOK_SDK_URL = 'https://connect.facebook.net/en_US/sdk.js';

export interface SignupSdkConfig {
  appId: string;
  configurationId: string;
  graphApiVersion: string;
  state: string;
}

export interface SignupResult {
  code: string;
  wabaId?: string;
  phoneNumberId?: string;
  businessId?: string;
  flowType?: 'FINISH' | 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING';
}

export class SignupCancelledError extends Error {
  constructor(message = 'WhatsApp signup was cancelled.') {
    super(message);
    this.name = 'SignupCancelledError';
  }
}

interface FbSdk {
  init(params: { appId: string; autoLogAppEvents: boolean; xfbml: boolean; version: string }): void;
  login(callback: (response: { authResponse?: { code?: string } | null }) => void, options: Record<string, unknown>): void;
}
declare global {
  interface Window {
    FB?: FbSdk;
    fbAsyncInit?: () => void;
  }
}

/** Only Facebook's own origins may speak to us — an exact host check, not a suffix string match (`evilfacebook.com` fails). */
export function isFacebookOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return url.protocol === 'https:' && (url.hostname === 'facebook.com' || url.hostname.endsWith('.facebook.com'));
  } catch {
    return false;
  }
}

export type SignupMessage =
  | { kind: 'finish'; flowType: 'FINISH' | 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING'; wabaId?: string; phoneNumberId?: string; businessId?: string }
  | { kind: 'cancel'; step?: string }
  | { kind: 'error'; message: string };

const asId = (v: unknown): string | undefined => (typeof v === 'string' && /^\d{1,40}$/.test(v) ? v : typeof v === 'number' ? String(v) : undefined);

/** Parses a `message` event into a signup event, or null when it is not one (wrong origin, not JSON, other message type). */
export function parseSignupMessage(event: { origin: string; data: unknown }): SignupMessage | null {
  if (!isFacebookOrigin(event.origin)) return null;
  let data: unknown = event.data;
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data);
    } catch {
      return null;
    }
  }
  if (!data || typeof data !== 'object') return null;
  const msg = data as { type?: unknown; event?: unknown; data?: Record<string, unknown> };
  if (msg.type !== 'WA_EMBEDDED_SIGNUP') return null;
  const body = msg.data ?? {};
  if (msg.event === 'FINISH' || msg.event === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING') {
    return { kind: 'finish', flowType: msg.event, wabaId: asId(body.waba_id), phoneNumberId: asId(body.phone_number_id), businessId: asId(body.business_id) };
  }
  if (msg.event === 'CANCEL') return { kind: 'cancel', step: typeof body.current_step === 'string' ? body.current_step : undefined };
  if (msg.event === 'ERROR') return { kind: 'error', message: typeof body.error_message === 'string' ? body.error_message : 'Meta reported an error during signup.' };
  return null;
}

let sdkLoading: Promise<void> | null = null;

export function loadFacebookSdk(): Promise<void> {
  if (window.FB) return Promise.resolve();
  if (sdkLoading) return sdkLoading;
  sdkLoading = new Promise<void>((resolve, reject) => {
    window.fbAsyncInit = () => resolve();
    const script = document.createElement('script');
    script.src = FACEBOOK_SDK_URL;
    script.async = true;
    script.defer = true;
    script.crossOrigin = 'anonymous';
    script.onload = () => {
      if (window.FB) resolve();
    };
    script.onerror = () => {
      sdkLoading = null;
      reject(new Error('Could not load the Facebook SDK. Check your connection or ad-blocker and try again.'));
    };
    document.head.appendChild(script);
  });
  return sdkLoading;
}

const FINISH_GRACE_MS = 8000;

/** Opens the Embedded Signup popup and resolves once the customer finishes it (code + session ids), or rejects. */
export async function launchEmbeddedSignup(config: SignupSdkConfig, graceMs = FINISH_GRACE_MS): Promise<SignupResult> {
  await loadFacebookSdk();
  const fb = window.FB;
  if (!fb) throw new Error('The Facebook SDK is not available.');
  fb.init({ appId: config.appId, autoLogAppEvents: true, xfbml: true, version: config.graphApiVersion });

  return new Promise<SignupResult>((resolve, reject) => {
    let code: string | undefined;
    let finish: Extract<SignupMessage, { kind: 'finish' }> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let done = false;

    const end = (fn: () => void) => {
      if (done) return;
      done = true;
      window.removeEventListener('message', onMessage);
      if (timer) clearTimeout(timer);
      fn();
    };
    const settle = () => {
      if (!code) return;
      end(() => resolve({ code: code!, wabaId: finish?.wabaId, phoneNumberId: finish?.phoneNumberId, businessId: finish?.businessId, flowType: finish?.flowType }));
    };
    function onMessage(event: MessageEvent) {
      const parsed = parseSignupMessage(event);
      if (!parsed) return;
      if (parsed.kind === 'cancel') return end(() => reject(new SignupCancelledError()));
      if (parsed.kind === 'error') return end(() => reject(new Error(parsed.message)));
      finish = parsed;
      settle();
    }
    window.addEventListener('message', onMessage);

    fb.login(
      (response) => {
        code = response.authResponse?.code;
        if (!code) return end(() => reject(new SignupCancelledError()));
        if (finish) return settle();
        // The session event normally arrives around the same moment; if it never does, the backend can still find the
        // account from the token, so do not hang the customer on it.
        timer = setTimeout(settle, graceMs);
      },
      { config_id: config.configurationId, response_type: 'code', override_default_response_type: true, extras: { setup: {} } },
    );
  });
}

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isFacebookOrigin, launchEmbeddedSignup, parseSignupMessage, SignupCancelledError } from './whatsappSignup';

const config = { appId: '123', configurationId: 'CFG', graphApiVersion: 'v21.0', state: 'S' };
const post = (data: unknown, origin = 'https://www.facebook.com') => window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data), origin }));
const finishEvent = { type: 'WA_EMBEDDED_SIGNUP', event: 'FINISH', data: { phone_number_id: '111', waba_id: '222', business_id: '333' } };

describe('Embedded Signup message parsing', () => {
  it('accepts only real Facebook origins (exact host, https)', () => {
    expect(isFacebookOrigin('https://www.facebook.com')).toBe(true);
    expect(isFacebookOrigin('https://business.facebook.com')).toBe(true);
    expect(isFacebookOrigin('https://facebook.com')).toBe(true);
    expect(isFacebookOrigin('https://evilfacebook.com')).toBe(false);
    expect(isFacebookOrigin('https://facebook.com.evil.test')).toBe(false);
    expect(isFacebookOrigin('http://www.facebook.com')).toBe(false);
    expect(isFacebookOrigin('not a url')).toBe(false);
  });

  it('parses finish, coexistence finish, cancel and error; ignores everything else', () => {
    expect(parseSignupMessage({ origin: 'https://www.facebook.com', data: JSON.stringify(finishEvent) })).toEqual({ kind: 'finish', flowType: 'FINISH', wabaId: '222', phoneNumberId: '111', businessId: '333' });
    expect(parseSignupMessage({ origin: 'https://www.facebook.com', data: { ...finishEvent, event: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING' } })).toMatchObject({ kind: 'finish', flowType: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING' });
    expect(parseSignupMessage({ origin: 'https://www.facebook.com', data: { type: 'WA_EMBEDDED_SIGNUP', event: 'CANCEL', data: { current_step: 'PHONE_NUMBER_SETUP' } } })).toEqual({ kind: 'cancel', step: 'PHONE_NUMBER_SETUP' });
    expect(parseSignupMessage({ origin: 'https://www.facebook.com', data: { type: 'WA_EMBEDDED_SIGNUP', event: 'ERROR', data: { error_message: 'boom' } } })).toEqual({ kind: 'error', message: 'boom' });
    expect(parseSignupMessage({ origin: 'https://www.facebook.com', data: 'not json' })).toBeNull();
    expect(parseSignupMessage({ origin: 'https://www.facebook.com', data: { type: 'SOMETHING_ELSE' } })).toBeNull();
  });

  it('ignores a forged event from another origin and drops non-numeric ids', () => {
    expect(parseSignupMessage({ origin: 'https://evil.test', data: JSON.stringify(finishEvent) })).toBeNull();
    expect(parseSignupMessage({ origin: 'https://www.facebook.com', data: { ...finishEvent, data: { waba_id: '1/../me', phone_number_id: '5' } } })).toMatchObject({ wabaId: undefined, phoneNumberId: '5' });
  });
});

describe('launchEmbeddedSignup', () => {
  let loginCallback: (r: { authResponse?: { code?: string } | null }) => void;
  const login = vi.fn((cb: typeof loginCallback, _options: Record<string, unknown>) => { loginCallback = cb; });
  const init = vi.fn();
  beforeEach(() => {
    vi.useFakeTimers();
    login.mockClear();
    init.mockClear();
    window.FB = { init, login } as never;
  });
  afterEach(() => {
    vi.useRealTimers();
    delete window.FB;
  });

  it('initializes the SDK, launches with the configuration id and code response type, and combines the code with the session ids', async () => {
    const p = launchEmbeddedSignup(config);
    await vi.advanceTimersByTimeAsync(0);
    expect(init).toHaveBeenCalledWith({ appId: '123', autoLogAppEvents: true, xfbml: true, version: 'v21.0' });
    expect(login.mock.calls[0][1]).toMatchObject({ config_id: 'CFG', response_type: 'code', override_default_response_type: true, extras: { setup: {} } });
    post(finishEvent);
    loginCallback({ authResponse: { code: 'THE_CODE' } });
    await expect(p).resolves.toEqual({ code: 'THE_CODE', wabaId: '222', phoneNumberId: '111', businessId: '333', flowType: 'FINISH' });
  });

  it('works when the code arrives before the session event', async () => {
    const p = launchEmbeddedSignup(config);
    await vi.advanceTimersByTimeAsync(0);
    loginCallback({ authResponse: { code: 'C' } });
    post(finishEvent);
    await expect(p).resolves.toMatchObject({ code: 'C', wabaId: '222' });
  });

  it('still completes with just the code if the session event never arrives', async () => {
    const p = launchEmbeddedSignup(config, 1000);
    await vi.advanceTimersByTimeAsync(0);
    loginCallback({ authResponse: { code: 'C' } });
    await vi.advanceTimersByTimeAsync(1001);
    await expect(p).resolves.toEqual({ code: 'C', wabaId: undefined, phoneNumberId: undefined, businessId: undefined, flowType: undefined });
  });

  it('rejects as cancelled when the popup is closed or the customer cancels', async () => {
    const closed = launchEmbeddedSignup(config);
    await vi.advanceTimersByTimeAsync(0);
    loginCallback({ authResponse: null });
    await expect(closed).rejects.toBeInstanceOf(SignupCancelledError);
    const cancelled = launchEmbeddedSignup(config);
    await vi.advanceTimersByTimeAsync(0);
    post({ type: 'WA_EMBEDDED_SIGNUP', event: 'CANCEL', data: { current_step: 'X' } });
    await expect(cancelled).rejects.toBeInstanceOf(SignupCancelledError);
  });

  it('surfaces a Meta-reported error, and ignores a forged finish from another origin', async () => {
    const forged = launchEmbeddedSignup(config, 500);
    await vi.advanceTimersByTimeAsync(0);
    post(finishEvent, 'https://evil.test');
    loginCallback({ authResponse: { code: 'C' } });
    await vi.advanceTimersByTimeAsync(501);
    await expect(forged).resolves.toMatchObject({ code: 'C', wabaId: undefined });
    const failed = launchEmbeddedSignup(config);
    await vi.advanceTimersByTimeAsync(0);
    post({ type: 'WA_EMBEDDED_SIGNUP', event: 'ERROR', data: { error_message: 'Phone number blocked' } });
    await expect(failed).rejects.toThrow('Phone number blocked');
  });
});

import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

// Node 25 and later have a localStorage of their own, undefined unless Node is started
// with a file for it, and it hides jsdom's: the browser's is put back.
if (!globalThis.localStorage) {
  const jsdom = (globalThis as unknown as { jsdom: { window: Window } }).jsdom;
  for (const name of ['localStorage', 'sessionStorage'] as const) Object.defineProperty(globalThis, name, { configurable: true, value: jsdom.window[name] });
}

afterEach(() => cleanup());

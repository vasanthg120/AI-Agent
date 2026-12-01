// Nest's own logger, with credentials removed from every message and stack
// trace first. Installed in main.ts, so every `new Logger(...)` goes through it
// and no call site has to remember.

import { ConsoleLogger } from '@nestjs/common';
import { forClientBody, scrubSecrets } from './redact';

function clean(value: unknown): unknown {
  if (typeof value === 'string') return scrubSecrets(value);
  if (value instanceof Error) return scrubSecrets(value.stack ?? value.message);
  // Plain objects keep their shape; anything else is left to the console.
  return forClientBody(value);
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export class RedactingLogger extends ConsoleLogger {
  log(...args: any[]) {
    (super.log as any)(...args.map(clean));
  }

  error(...args: any[]) {
    (super.error as any)(...args.map(clean));
  }

  warn(...args: any[]) {
    (super.warn as any)(...args.map(clean));
  }

  debug(...args: any[]) {
    (super.debug as any)(...args.map(clean));
  }

  verbose(...args: any[]) {
    (super.verbose as any)(...args.map(clean));
  }

  fatal(...args: any[]) {
    (super.fatal as any)(...args.map(clean));
  }
}

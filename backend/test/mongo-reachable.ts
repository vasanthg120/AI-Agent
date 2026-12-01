// Whether a MongoDB server accepts connections, answered synchronously so a spec
// can choose describe or describe.skip. Without this an integration spec that
// returns early is reported as PASSED when it ran nothing.

import { execFileSync } from 'child_process';

const PROBE = `
const socket = require('net').connect(Number(process.argv[2]), process.argv[1]);
socket.on('connect', () => process.exit(0));
socket.on('error', () => process.exit(1));
setTimeout(() => process.exit(1), 2500);
`;

export function mongoReachable(uri: string): boolean {
  // An SRV name has no single address to try: the spec connects and finds out.
  if (uri.startsWith('mongodb+srv://')) return true;
  const hosts = /^mongodb:\/\/(?:[^@/]*@)?([^/?]+)/.exec(uri)?.[1] ?? '';
  const [, host, port] = /^(\[[^\]]+\]|[^:,]+)(?::(\d+))?/.exec(hosts) ?? [];
  if (!host) return false;
  try {
    execFileSync(process.execPath, ['-e', PROBE, host.replace(/^\[|\]$/g, ''), port ?? '27017'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

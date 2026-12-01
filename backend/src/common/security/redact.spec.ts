// The backend's redaction rules, held to the same cases as python-agent's
// (tests/test_phase76_redaction.py reads the same file).

import { readFileSync } from 'fs';
import { join } from 'path';
import { BadRequestException, CallHandler, ExecutionContext, HttpException, InternalServerErrorException } from '@nestjs/common';
import { lastValueFrom, throwError } from 'rxjs';
import { FailureCaptureInterceptor } from '../../agent-monitoring/ingest/failure-capture.interceptor';
import { forClient, forClientBody, scrub, scrubSecrets } from './redact';
import { RedactingLogger } from './redacting.logger';

const contract = JSON.parse(readFileSync(join(__dirname, 'redaction-cases.contract.json'), 'utf8'));
type Case = { name: string; input: string; secret: string; keeps: string };

describe('redaction contract', () => {
  it.each((contract.stored as Case[]).map((c) => [c.name, c] as const))('removes the %s before storage', (_name, c) => {
    const cleaned = scrub(c.input);
    expect(cleaned).not.toContain(c.secret);
    expect(cleaned).toContain(c.keeps);
  });

  it.each(contract.unchanged)('keeps ordinary diagnostics: %s', (text) => {
    expect(scrub(text)).toBe(text);
    expect(scrubSecrets(text)).toBe(text);
  });

  it.each((contract.client.redacts as Case[]).map((c) => [c.input, c.secret] as const))('removes a credential from a reply: %s', (input, secret) => {
    expect(forClient(input)).not.toContain(secret);
  });

  it.each(contract.client.unchanged)('leaves a message a person reads as it was: %s', (text) => {
    expect(forClient(text)).toBe(text);
  });

  it('redacts before cutting, so a secret is never cut in half and kept', () => {
    const secret = 'sk-ant-api03-FAKEfakeFAKEfake1234567890';
    expect(scrub(`${'x'.repeat(280)} ${secret}`, 300)).not.toContain('sk-ant-api');
  });

  it.each([
    'a.'.repeat(60_000), 'a'.repeat(150_000), '1 '.repeat(60_000), 'x-'.repeat(60_000), '+1'.repeat(60_000),
    'password'.repeat(12_000), 'eyJ'.repeat(30_000), 'a://'.repeat(25_000), '?key='.repeat(12_000),
  ])('stays quick on hostile text (%#)', (text) => {
    const started = Date.now();
    scrub(text);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('returns the very same body when nothing needs removing', () => {
    const body = { statusCode: 400, message: ['name should not be empty'], error: 'Bad Request' };
    expect(forClientBody(body)).toBe(body);
  });
});

describe('RedactingLogger', () => {
  it('removes credentials from messages, stack traces and errors', () => {
    const written: string[] = [];
    const out = jest.spyOn(process.stdout, 'write').mockImplementation((chunk) => (written.push(String(chunk)), true));
    const err = jest.spyOn(process.stderr, 'write').mockImplementation((chunk) => (written.push(String(chunk)), true));
    try {
      const logger = new RedactingLogger();
      logger.error('failed with Bearer abcd1234efgh5678ijkl', 'Error: at mongodb://u:s3cretPass@host/db', 'Ctx');
      logger.warn(new Error('key sk-ant-api03-FAKEfakeFAKEfake1234567890') as never);
      logger.log({ message: 'ok', password: 'x', note: 'client_secret=Zq8FAKE~secret.value123' } as never);
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
    const text = written.join('');
    for (const secret of ['abcd1234efgh5678ijkl', 's3cretPass', 'FAKEfakeFAKEfake1234567890', 'Zq8FAKE~secret.value123']) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain('Ctx');
  });
});

describe('FailureCaptureInterceptor', () => {
  const context = {
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => ({}) }),
    getClass: () => class Probe {},
    getHandler: () => function probe() {},
  } as unknown as ExecutionContext;
  const run = (error: unknown) =>
    lastValueFrom(new FailureCaptureInterceptor().intercept(context, { handle: () => throwError(() => error) } as CallHandler)).then(
      () => {
        throw new Error('expected a failure');
      },
      (thrown) => thrown,
    );

  it('passes an ordinary error on untouched', async () => {
    for (const error of [new BadRequestException('Invalid token: expired'), new InternalServerErrorException('Nope'), new Error('boom')]) {
      expect(await run(error)).toBe(error);
    }
  });

  it('keeps the status and removes only the credential from an error response', async () => {
    const thrown = (await run(new BadRequestException('Zoho refused: Bearer abcd1234efgh5678ijkl'))) as HttpException;
    expect(thrown.getStatus()).toBe(400);
    expect(JSON.stringify(thrown.getResponse())).not.toContain('abcd1234efgh5678ijkl');
    expect(thrown.getResponse()).toMatchObject({ statusCode: 400, message: 'Zoho refused: Bearer [redacted]', error: 'Bad Request' });
  });
});

import { HttpService } from '@nestjs/axios';
import { BadGatewayException, Injectable, Logger } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'crypto';
import { firstValueFrom } from 'rxjs';

export const GRAPH_HOST = 'https://graph.facebook.com';
export const THREADS_HOST = 'https://graph.threads.net';

export class MetaApiError extends BadGatewayException {
  constructor(
    message: string,
    readonly metaStatus?: number,
    readonly metaCode?: number,
  ) {
    super({ code: 'META_API_ERROR', message });
  }
  /** Meta signals an expired / revoked token with HTTP 401 or error code 190. */
  get isAuthError(): boolean {
    return this.metaStatus === 401 || this.metaCode === 190;
  }
}

/** `X-Hub-Signature-256: sha256=<hex hmac of the raw body>` — constant-time check against one secret. */
export function isValidMetaSignature(rawBody: Buffer, header: string | undefined, appSecret: string): boolean {
  if (!header?.startsWith('sha256=')) return false;
  const expected = createHmac('sha256', appSecret).update(rawBody).digest();
  let given: Buffer;
  try {
    given = Buffer.from(header.slice('sha256='.length), 'hex');
  } catch {
    return false;
  }
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Strips anything token-shaped out of text before it can reach a log or an error message. */
export function redactSecrets(text: string): string {
  return text.replace(/(access_token|client_secret|fb_exchange_token|input_token)=[^&\s"']+/gi, '$1=[redacted]').replace(/EA[A-Za-z0-9]{20,}/g, '[redacted]');
}

/** Thin Graph API client. Tokens go in the Authorization header or the POST body, never in a logged URL. */
@Injectable()
export class MetaGraphClient {
  private readonly logger = new Logger(MetaGraphClient.name);

  constructor(private http: HttpService) {}

  async get<T>(url: string, params: Record<string, string | number | undefined> = {}, accessToken?: string): Promise<T> {
    return this.call<T>(() =>
      this.http.get<T>(url, { params, headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : undefined }),
    );
  }

  async post<T>(url: string, body: Record<string, unknown> | URLSearchParams, accessToken?: string): Promise<T> {
    return this.call<T>(() => this.http.post<T>(url, body, { headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : undefined }));
  }

  async delete<T>(url: string, accessToken: string): Promise<T> {
    return this.call<T>(() => this.http.delete<T>(url, { headers: { Authorization: `Bearer ${accessToken}` } }));
  }

  private async call<T>(request: () => ReturnType<HttpService['get']>): Promise<T> {
    try {
      const res = await firstValueFrom(request());
      return res.data as T;
    } catch (err) {
      const e = err as { response?: { status?: number; data?: { error?: { message?: string; code?: number } } }; message?: string };
      const message = redactSecrets(e.response?.data?.error?.message ?? e.message ?? 'Meta request failed');
      this.logger.warn(`Meta Graph call failed (status=${e.response?.status ?? 'none'} code=${e.response?.data?.error?.code ?? 'none'})`);
      throw new MetaApiError(message, e.response?.status, e.response?.data?.error?.code);
    }
  }
}

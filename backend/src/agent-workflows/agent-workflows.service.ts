import { HttpService } from '@nestjs/axios';
import { HttpException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { firstValueFrom } from 'rxjs';

// Statuses python-agent uses for something the person can act on. Their message
// is written for the user (app/agent/autonomy/service.py).
const PASSED_THROUGH = new Set([400, 402, 403, 404, 409, 429, 503]);
const UNAVAILABLE_MESSAGE = "I couldn't reach the AI agent service. Please try again shortly.";

/**
 * Forwards workflow requests to python-agent with the person's own token, the
 * same way chat does. Ownership, billing and approvals are decided there; this
 * side authenticates, validates and sanitises errors.
 */
@Injectable()
export class AgentWorkflowsService {
  private readonly logger = new Logger(AgentWorkflowsService.name);
  private readonly agentUrl: string;

  constructor(
    private http: HttpService,
    config: ConfigService,
  ) {
    this.agentUrl = config.get<string>('pythonAgentUrl') ?? 'http://localhost:8000';
  }

  /** Whether to offer workflows. Anything other than a clear yes means no. */
  async status(token: string): Promise<{ enabled: boolean }> {
    try {
      const body = await this.forward<{ enabled?: unknown }>('get', '/status', token);
      return { enabled: body?.enabled === true };
    } catch {
      return { enabled: false };
    }
  }

  async forward<T>(method: 'get' | 'post', path: string, token: string, data?: unknown): Promise<T> {
    try {
      const response = await firstValueFrom(
        this.http.request<T>({
          method,
          url: `${this.agentUrl}/agent-workflows${path}`,
          data,
          headers: { Authorization: `Bearer ${token}` },
        }),
      );
      return response.data;
    } catch (err) {
      throw this.toHttpException(err);
    }
  }

  private toHttpException(err: unknown): HttpException {
    const response = (err as { response?: { status?: number; data?: { detail?: unknown } } }).response;
    const status = response?.status;
    const detail = response?.data?.detail as { code?: unknown; message?: unknown } | undefined;
    if (status && PASSED_THROUGH.has(status) && typeof detail?.message === 'string') {
      return new HttpException(
        { statusCode: status, message: detail.message, code: typeof detail.code === 'string' ? detail.code : '' },
        status,
      );
    }
    if (status === 422) return new HttpException({ statusCode: 400, message: 'The request was not valid.' }, 400);
    // Everything else, a 401 from the agent service included, is our problem and
    // not a reason to sign the person out or to show them internals.
    this.logger.error(`python-agent workflow call failed (status ${status ?? 'none'})`);
    return new HttpException({ statusCode: 502, message: UNAVAILABLE_MESSAGE }, 502);
  }
}

import axios from 'axios';
import { axiosClient } from '@/api/axiosClient';
import type { Workflow, WorkflowSummary } from '@/types/workflow';

const BASE = '/agent-workflows';

const data = <T>(request: Promise<{ data: T }>): Promise<T> => request.then((response) => response.data);

export const agentWorkflowService = {
  /** False whenever the server doesn't clearly say they're on, an older server included. */
  async isEnabled(): Promise<boolean> {
    try {
      const body = await data<{ enabled?: boolean }>(axiosClient.get(`${BASE}/status`));
      return body?.enabled === true;
    } catch {
      return false;
    }
  },

  async list(): Promise<WorkflowSummary[]> {
    const body = await data<{ workflows?: WorkflowSummary[] }>(axiosClient.get(BASE));
    return body.workflows ?? [];
  },

  get: (id: string) => data<Workflow>(axiosClient.get(`${BASE}/${id}`)),
  create: (goal: string, conversationId: string) => data<Workflow>(axiosClient.post(BASE, { goal, conversationId })),
  start: (id: string) => data<Workflow>(axiosClient.post(`${BASE}/${id}/start`)),
  cancel: (id: string) => data<Workflow>(axiosClient.post(`${BASE}/${id}/cancel`)),
  answer: (id: string, answers: { index: number; answer: string }[]) =>
    data<Workflow>(axiosClient.post(`${BASE}/${id}/answers`, { answers })),
  decide: (id: string, stepId: string, decision: 'approve' | 'reject', payloadHash: string, allowRepeat: boolean) =>
    data<Workflow>(axiosClient.post(`${BASE}/${id}/steps/${stepId}/decision`, { decision, payloadHash, allowRepeat })),
  retry: (id: string, stepId?: string, confirmNotPerformed?: boolean) =>
    data<Workflow>(axiosClient.post(`${BASE}/${id}/retry`, { stepId, confirmNotPerformed })),
  feedback: (id: string, accepted: boolean) => data<Workflow>(axiosClient.post(`${BASE}/${id}/feedback`, { accepted })),

  /** The server's own message when it sent one. */
  errorMessage(error: unknown): string {
    const message = axios.isAxiosError(error) ? (error.response?.data as { message?: unknown } | undefined)?.message : undefined;
    return typeof message === 'string' && message ? message : 'That didn’t work. Please try again.';
  },
};

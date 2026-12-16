import { axiosClient } from '@/api/axiosClient';

export interface ContactInquiryPayload {
  fullName: string;
  email: string;
  companyName: string;
  phone: string;
  companyWebsite?: string;
  industry: string;
  employees?: string;
  subject: string;
  message: string;
  /** Honeypot: always empty for a person. */
  nickname?: string;
  /** How long the form was open before sending, in milliseconds. */
  elapsedMs: number;
}

export interface ContactInquiryResult {
  ok: true;
  reference: string;
}

/** The public website's Contact Us form (backend/src/contact). No sign-in needed. */
export const contactService = {
  async submit(payload: ContactInquiryPayload): Promise<ContactInquiryResult> {
    const { data } = await axiosClient.post<ContactInquiryResult>('/contact', payload);
    return data;
  },
};

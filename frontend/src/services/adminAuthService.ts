import { adminAxiosClient } from '@/api/adminAxiosClient';

export interface AdminAccount {
  id: string;
  email: string;
  name: string;
  active: boolean;
  // Absent from responses of an older backend; read as Super Admin (see adminRole below).
  role?: AdminRole;
}

export type AdminRole = 'super_admin' | 'support_admin';

export interface AdminLoginResult {
  accessToken: string;
  admin: AdminAccount;
}

// Talks to /auth/admin/* — a fully separate login API from authService.ts's
// /auth/*, never shares a request/response shape with the customer session.
export const adminAuthService = {
  async login(email: string, password: string): Promise<AdminLoginResult> {
    const { data } = await adminAxiosClient.post<AdminLoginResult>('/auth/admin/login', { email, password });
    return data;
  },

  /** Ends every session of this admin on the server (all devices). The token is
   * passed explicitly: the caller clears it from the store right after. */
  async logout(accessToken: string): Promise<void> {
    await adminAxiosClient.post('/auth/admin/logout', undefined, { headers: { Authorization: `Bearer ${accessToken}` } });
  },
};

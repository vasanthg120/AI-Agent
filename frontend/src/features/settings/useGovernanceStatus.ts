import { useQuery } from '@tanstack/react-query';
import { agentGovernanceService, type GovernanceStatus } from '@/services/agentGovernanceService';
import { useAuthStore } from '@/stores/authStore';

const OFF: GovernanceStatus = { enabled: false, active: false, canManage: false, canDecide: false };

export function useGovernanceStatus() {
  const user = useAuthStore((state) => state.user);
  // In every key: one person's records must never be shown to the next. Working
  // in another business signs in as a different member record, so its id differs.
  const userKey = user?.id ?? '';
  const query = useQuery({
    queryKey: ['agent-governance', userKey, 'status'],
    queryFn: () => agentGovernanceService.status(),
    enabled: !!user,
    staleTime: 60_000,
    retry: false,
  });
  return { status: query.data ?? OFF, userKey, loading: query.isLoading };
}

import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { motion } from 'framer-motion';
import { FiActivity, FiBookOpen, FiBriefcase, FiFileText, FiLock, FiShield } from 'react-icons/fi';
import { PageHeader, Tabs } from '@/components/ui';
import { useAuthStore } from '@/stores/authStore';
import { hasRole } from '@/utils/roles';
import { businessProfileService } from '@/services/businessProfileService';
import { BusinessProfileForm } from './components/BusinessProfileForm';
import { BusinessKnowledgeDocumentsSection } from './components/BusinessKnowledgeDocumentsSection';
import { PolicyPanel } from './components/PolicyPanel';
import { KnowledgeStatusPanel } from './components/KnowledgeStatusPanel';
import styles from './business-knowledge.module.css';
import { can, isPermissionManaged } from '@/utils/access';

// Overview/AI Advisor/Recommendations/Relationships tabs were removed —
// this page now only manages the two things that actually become permanent,
// agent-retrievable Business Knowledge (the profile and uploaded documents).
// Their backend routes/services are untouched (still used elsewhere or kept
// as working, callable endpoints — see business-knowledge-advisor.controller.ts);
// only this page's UI integration with them was removed. Business Knowledge
// Q&A now happens exclusively through the existing agentic Chat/AI Assistant
// (search_business_context already retrieves business_profile/
// business_knowledge_document Qdrant points org-scoped — see
// python-agent/app/tools/business_search_tool.py), not a dedicated advisor here.
const TAB_ITEMS = [
  { id: 'profile', label: 'Business Profile', icon: <FiBriefcase /> },
  { id: 'privacy', label: 'Privacy Policy', icon: <FiLock /> },
  { id: 'terms', label: 'Terms & Conditions', icon: <FiShield /> },
  { id: 'documents', label: 'SOP & Documents', icon: <FiFileText /> },
  { id: 'status', label: 'AI Knowledge Status', icon: <FiActivity /> },
];
const TAB_IDS = TAB_ITEMS.map((t) => t.id);

export function BusinessKnowledgePage() {
  const user = useAuthStore((s) => s.user);
  // Owners and admins, or someone given Business Knowledge editing.
  const canEdit = hasRole(user, 'owner') || hasRole(user, 'admin') || (isPermissionManaged(user) && can(user, 'business_knowledge', 'edit'));
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();

  const initialTab = searchParams.get('tab');
  const [activeTab, setActiveTab] = useState(initialTab && TAB_IDS.includes(initialTab) ? initialTab : 'profile');

  const changeTab = (tab: string) => {
    setActiveTab(tab);
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set('tab', tab);
      return next;
    });
  };

  const { data: profile, isLoading } = useQuery({
    queryKey: ['business-profile'],
    queryFn: () => businessProfileService.get(),
  });

  return (
    <div className={styles.page}>
      <PageHeader
        icon={FiBookOpen}
        title="Business Knowledge"
        subtitle="Your business identity, policies and procedures. Once processed, every AI agent in your organization answers from them — and says so when something isn't covered."
      />

      <div className={styles.tabBar}>
        <Tabs items={TAB_ITEMS} activeId={activeTab} onChange={changeTab} />
      </div>

      <motion.div
        key={activeTab}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
      >
        {activeTab === 'profile' && (
          <BusinessProfileForm
            profile={profile}
            isLoading={isLoading}
            canEdit={canEdit}
            onSaved={(saved) => queryClient.setQueryData(['business-profile'], saved)}
          />
        )}

        {activeTab === 'privacy' && <PolicyPanel type="privacy_policy" canEdit={canEdit} />}
        {activeTab === 'terms' && <PolicyPanel type="terms_and_conditions" canEdit={canEdit} />}
        {activeTab === 'documents' && <BusinessKnowledgeDocumentsSection canEdit={canEdit} />}
        {activeTab === 'status' && <KnowledgeStatusPanel canEdit={canEdit} />}
      </motion.div>
    </div>
  );
}

import { lazy, Suspense } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { AppLayout } from '@/layouts/AppLayout/AppLayout';
import { AuthLayout } from '@/layouts/AuthLayout/AuthLayout';
import { ProtectedRoute, PublicOnlyRoute } from './ProtectedRoute';
import { RequireFeature, RequireModule, RequireRole } from './RequireRole';
import { BlockRole } from './BlockRole';
import { Spinner } from '@/components/ui';
import { ROUTES } from '@/constants/routes';
import { MARKETING_ROUTES } from '@/features/marketing/content/site';
import { MarketingGate } from '@/features/marketing/MarketingGate';

// The public website (features/marketing): its own layout, no session needed.
const MarketingHomePage = lazy(() => import('@/features/marketing/pages/HomePage').then((m) => ({ default: m.HomePage })));
const ProductPage = lazy(() => import('@/features/marketing/pages/ProductPage').then((m) => ({ default: m.ProductPage })));
const ContactPage = lazy(() => import('@/features/marketing/pages/ContactPage').then((m) => ({ default: m.ContactPage })));
const PrivacyPage = lazy(() => import('@/features/marketing/pages/PrivacyPage').then((m) => ({ default: m.PrivacyPage })));
const TermsPage = lazy(() => import('@/features/marketing/pages/TermsPage').then((m) => ({ default: m.TermsPage })));

const AdminRoutes = lazy(() => import('@/features/admin-haive/AdminRoutes').then((m) => ({ default: m.AdminRoutes })));

const LoginPage = lazy(() => import('@/features/auth/LoginPage').then((m) => ({ default: m.LoginPage })));
const RegisterPage = lazy(() => import('@/features/auth/RegisterPage').then((m) => ({ default: m.RegisterPage })));
const ForgotPasswordPage = lazy(() =>
  import('@/features/auth/ForgotPasswordPage').then((m) => ({ default: m.ForgotPasswordPage })),
);
const ActivateAccountPage = lazy(() =>
  import('@/features/auth/ActivateAccountPage').then((m) => ({ default: m.ActivateAccountPage })),
);
const SubAccountsPage = lazy(() =>
  import('@/features/sub-accounts/SubAccountsPage').then((m) => ({ default: m.SubAccountsPage })),
);
const SubAccountDetailPage = lazy(() =>
  import('@/features/sub-accounts/SubAccountDetailPage').then((m) => ({ default: m.SubAccountDetailPage })),
);
const OAuthCallbackPage = lazy(() =>
  import('@/features/auth/OAuthCallbackPage').then((m) => ({ default: m.OAuthCallbackPage })),
);
const QuoteGuestViewPage = lazy(() =>
  import('@/features/customers/QuoteGuestViewPage').then((m) => ({ default: m.QuoteGuestViewPage })),
);

const DashboardRouterPage = lazy(() =>
  import('@/features/business-dashboard/DashboardRouterPage').then((m) => ({ default: m.DashboardRouterPage })),
);
const CommandCenterPage = lazy(() =>
  import('@/features/command-center/CommandCenterPage').then((m) => ({ default: m.CommandCenterPage })),
);
const EmployeeActivityPage = lazy(() =>
  import('@/features/team-activity/EmployeeActivityPage').then((m) => ({ default: m.EmployeeActivityPage })),
);
const EmployeeProfilePage = lazy(() =>
  import('@/features/team-activity/EmployeeProfilePage').then((m) => ({ default: m.EmployeeProfilePage })),
);
const TimelinePage = lazy(() => import('@/features/timeline/TimelinePage').then((m) => ({ default: m.TimelinePage })));
const CallCopilotPage = lazy(() =>
  import('@/features/call-copilot/CallCopilotPage').then((m) => ({ default: m.CallCopilotPage })),
);
const MyCustomerActivityPage = lazy(() =>
  import('@/features/deal-performance/MyCustomerActivityPage').then((m) => ({ default: m.MyCustomerActivityPage })),
);
const FilesPage = lazy(() => import('@/features/files/FilesPage').then((m) => ({ default: m.FilesPage })));
const CustomersPage = lazy(() =>
  import('@/features/customers/CustomersPage').then((m) => ({ default: m.CustomersPage })),
);
const BusinessKnowledgePage = lazy(() =>
  import('@/features/business-knowledge/BusinessKnowledgePage').then((m) => ({ default: m.BusinessKnowledgePage })),
);
const EmailIntelligencePage = lazy(() =>
  import('@/features/email-intelligence/EmailIntelligencePage').then((m) => ({ default: m.EmailIntelligencePage })),
);
const FinancePage = lazy(() => import('@/features/finance/FinancePage').then((m) => ({ default: m.FinancePage })));
const ReportingPage = lazy(() =>
  import('@/features/reporting/ReportingPage').then((m) => ({ default: m.ReportingPage })),
);
const TodoEodPage = lazy(() => import('@/features/todo-eod/TodoEodPage').then((m) => ({ default: m.TodoEodPage })));
const TeamWorkPage = lazy(() => import('@/features/work/TeamWorkPage').then((m) => ({ default: m.TeamWorkPage })));
const WorkAutomationSettings = lazy(() =>
  import('@/features/settings/tabs/WorkAutomationSettings').then((m) => ({ default: m.WorkAutomationSettings })),
);
const EodPage = lazy(() => import('@/features/todo-eod/EodPage').then((m) => ({ default: m.EodPage })));
const ChatPage = lazy(() => import('@/features/chat/ChatPage').then((m) => ({ default: m.ChatPage })));
const ChatHistoryPage = lazy(() =>
  import('@/features/chat/ChatHistoryPage').then((m) => ({ default: m.ChatHistoryPage })),
);
const IntegrationsPage = lazy(() =>
  import('@/features/integrations/IntegrationsPage').then((m) => ({ default: m.IntegrationsPage })),
);
const NotificationsPage = lazy(() =>
  import('@/features/notifications/NotificationsPage').then((m) => ({ default: m.NotificationsPage })),
);
const ProfilePage = lazy(() => import('@/features/profile/ProfilePage').then((m) => ({ default: m.ProfilePage })));
const BillingPage = lazy(() => import('@/features/billing/BillingPage').then((m) => ({ default: m.BillingPage })));
const PricingPage = lazy(() => import('@/features/billing/PricingPage').then((m) => ({ default: m.PricingPage })));
const AddCreditsPage = lazy(() =>
  import('@/features/billing/AddCreditsPage').then((m) => ({ default: m.AddCreditsPage })),
);
const PlatformAdminBillingPage = lazy(() =>
  import('@/features/platform-admin/PlatformAdminBillingPage').then((m) => ({ default: m.PlatformAdminBillingPage })),
);

const SettingsLayout = lazy(() =>
  import('@/features/settings/SettingsLayout').then((m) => ({ default: m.SettingsLayout })),
);
const GeneralSettings = lazy(() =>
  import('@/features/settings/tabs/GeneralSettings').then((m) => ({ default: m.GeneralSettings })),
);
const NotificationSettings = lazy(() =>
  import('@/features/settings/tabs/NotificationSettings').then((m) => ({ default: m.NotificationSettings })),
);
const VoiceSettings = lazy(() =>
  import('@/features/settings/tabs/VoiceSettings').then((m) => ({ default: m.VoiceSettings })),
);
const AiConversationSettings = lazy(() =>
  import('@/features/settings/tabs/AiConversationSettings').then((m) => ({ default: m.AiConversationSettings })),
);
const DataSourcesSettings = lazy(() =>
  import('@/features/settings/tabs/DataSourcesSettings').then((m) => ({ default: m.DataSourcesSettings })),
);
const CallingSettings = lazy(() =>
  import('@/features/settings/tabs/CallingSettings').then((m) => ({ default: m.CallingSettings })),
);
const SecuritySettings = lazy(() =>
  import('@/features/settings/tabs/SecuritySettings').then((m) => ({ default: m.SecuritySettings })),
);
const AgentRolesSettings = lazy(() =>
  import('@/features/settings/tabs/AgentRolesSettings').then((m) => ({ default: m.AgentRolesSettings })),
);
const AgentBuilderPage = lazy(() =>
  import('@/features/agent-builder/AgentBuilderPage').then((m) => ({ default: m.AgentBuilderPage })),
);
const UsersSettings = lazy(() =>
  import('@/features/settings/tabs/UsersSettings').then((m) => ({ default: m.UsersSettings })),
);
const SalesTargetsSettings = lazy(() =>
  import('@/features/settings/tabs/SalesTargetsSettings').then((m) => ({ default: m.SalesTargetsSettings })),
);
const DealAssignmentSettings = lazy(() =>
  import('@/features/settings/tabs/DealAssignmentSettings').then((m) => ({ default: m.DealAssignmentSettings })),
);
const RoyaltyRulesSettings = lazy(() =>
  import('@/features/settings/tabs/RoyaltyRulesSettings').then((m) => ({ default: m.RoyaltyRulesSettings })),
);
const EmailSlaSettings = lazy(() =>
  import('@/features/settings/tabs/EmailSlaSettings').then((m) => ({ default: m.EmailSlaSettings })),
);
const BrandingSettings = lazy(() =>
  import('@/features/settings/tabs/branding/BrandingSettings').then((m) => ({ default: m.BrandingSettings })),
);
const AgentGovernanceSettings = lazy(() =>
  import('@/features/settings/tabs/AgentGovernanceSettings').then((m) => ({ default: m.AgentGovernanceSettings })),
);

const HelpSupportPage = lazy(() =>
  import('@/features/help/HelpSupportPage').then((m) => ({ default: m.HelpSupportPage })),
);

const NotFoundPage = lazy(() => import('@/pages/NotFoundPage').then((m) => ({ default: m.NotFoundPage })));

function PageFallback() {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', minHeight: 240 }}>
      <Spinner size={28} />
    </div>
  );
}

export function AppRoutes() {
  return (
    <Suspense fallback={<PageFallback />}>
      <Routes>
        {/* The public website. "/" is gated (see MarketingGate); the other pages
            are open to everyone, signed in or not. */}
        <Route element={<MarketingGate />}>
          <Route index element={<MarketingHomePage />} />
          <Route path={MARKETING_ROUTES.product} element={<ProductPage />} />
          <Route path={MARKETING_ROUTES.contact} element={<ContactPage />} />
          <Route path={MARKETING_ROUTES.privacy} element={<PrivacyPage />} />
          <Route path={MARKETING_ROUTES.terms} element={<TermsPage />} />
        </Route>

        <Route element={<PublicOnlyRoute />}>
          <Route
            path={ROUTES.login}
            element={
              <AuthLayout title="Welcome back" subtitle="Sign in to your HaiVE workspace.">
                <LoginPage />
              </AuthLayout>
            }
          />
          <Route
            path={ROUTES.register}
            element={
              <AuthLayout title="Create your workspace" subtitle="Three quick steps — it takes about a minute." wide>
                <RegisterPage />
              </AuthLayout>
            }
          />
          <Route
            path={ROUTES.forgotPassword}
            element={
              <AuthLayout title="Reset your password" subtitle="We’ll email you a code so you can set a new one.">
                <ForgotPasswordPage />
              </AuthLayout>
            }
          />
        </Route>

        <Route element={<ProtectedRoute />}>
          <Route element={<AppLayout />}>
            {/* Haive's places, one page: Home and My Actions. Haive at Work is hidden from
                customers; its old URL (bookmarks, links) lands on Home. */}
            <Route path={ROUTES.commandCenter} element={<CommandCenterPage />} />
            <Route path={ROUTES.actionCenter} element={<CommandCenterPage />} />
            <Route path={ROUTES.agentWorkforce} element={<Navigate to={ROUTES.commandCenter} replace />} />
            <Route path={ROUTES.dashboard} element={<DashboardRouterPage />} />
            <Route element={<RequireModule module="dashboard" />}>
              <Route path={ROUTES.employeeActivity} element={<EmployeeActivityPage />} />
              <Route path={ROUTES.employeeProfile} element={<EmployeeProfilePage />} />
              {/* The page's old name: bookmarks and links land on Employee Activity. */}
              <Route path={ROUTES.agentActivity} element={<Navigate to={ROUTES.employeeActivity} replace />} />
            </Route>
            <Route element={<RequireFeature feature="call_copilot" />}>
              <Route path={ROUTES.callCopilot} element={<CallCopilotPage />} />
            </Route>
            <Route element={<RequireFeature feature="email_inbox" />}>
              <Route path={ROUTES.emailIntelligence} element={<EmailIntelligencePage />} />
            </Route>
            <Route path={ROUTES.timeline} element={<TimelinePage />} />
            <Route element={<RequireRole role="consultant" />}>
              <Route path={ROUTES.myCustomerActivity} element={<MyCustomerActivityPage />} />
            </Route>
            <Route element={<RequireRole role={['owner', 'admin', 'manager']} feature="business_knowledge" module="business_knowledge" />}>
              <Route path={ROUTES.businessKnowledge} element={<BusinessKnowledgePage />} />
            </Route>
            <Route element={<RequireRole role={['owner', 'admin', 'manager']} feature="inquiries" module={['customers', 'job_board']} />}>
              <Route path={ROUTES.customers} element={<CustomersPage />} />
              {/* New Inquiries became part of Customers; old links and bookmarks land there. */}
              <Route path="/inquiries" element={<Navigate to={ROUTES.customers} replace />} />
            </Route>
            {/* Everyone: their own Google Drive / OneDrive, and company folders shared with their role (checked by the API). */}
            <Route element={<RequireModule module="files" />}>
              <Route path={ROUTES.files} element={<FilesPage />} />
            </Route>
            <Route element={<RequireRole role={['owner', 'admin']} module="finance" />}>
              <Route path={ROUTES.finance} element={<FinancePage />} />
            </Route>
            <Route element={<RequireRole role={['owner', 'admin', 'manager']} module="reports" />}>
              <Route path={ROUTES.reporting} element={<ReportingPage />} />
            </Route>
            <Route path={ROUTES.todoEod} element={<TodoEodPage />} />
            <Route path={ROUTES.eod} element={<EodPage />} />
            {/* My Work is the automatic To-Do itself now: one page, no manual task actions. */}
            <Route path={ROUTES.myWork} element={<Navigate to={ROUTES.todoEod} replace />} />
            <Route element={<RequireRole role={['owner', 'admin', 'manager']} />}>
              <Route path={ROUTES.teamWork} element={<TeamWorkPage />} />
            </Route>
            <Route element={<RequireModule module="ai_agent" />}>
              <Route path={ROUTES.chat} element={<ChatPage />} />
              <Route path={`${ROUTES.chat}/:conversationId`} element={<ChatPage />} />
              <Route path={ROUTES.chatHistory} element={<ChatHistoryPage />} />
            </Route>
            <Route path={ROUTES.notifications} element={<NotificationsPage />} />
            <Route path={ROUTES.profile} element={<ProfilePage />} />
            <Route path={ROUTES.help} element={<HelpSupportPage />} />

            <Route element={<RequireRole role="platform_admin" />}>
              <Route path={ROUTES.platformAdminBilling} element={<PlatformAdminBillingPage />} />
            </Route>

            <Route element={<RequireFeature feature="email_inbox" />}>
              {/* Legacy/OAuth-callback path — backend/src/outlook/outlook.controller.ts
                  redirects here directly after the Microsoft OAuth round trip
                  (`/integrations?outlook=<status>`), and IntegrationsPage's own
                  useEffect reads that query param. Kept rendering the same page
                  so that flow keeps working; Settings → Integrations below is
                  the discoverable entry point now. */}
              <Route path={ROUTES.integrations} element={<IntegrationsPage />} />
            </Route>

            {/* Billing and subscription are never given to a team member, whatever their permissions. */}
            <Route element={<BlockRole role="agent_user" />}>
              <Route path={ROUTES.billing} element={<BillingPage />} />
              <Route path={ROUTES.pricing} element={<PricingPage />} />
              <Route path={ROUTES.addCredits} element={<AddCreditsPage />} />
            </Route>
            {/* Settings: closed to older team members, as before. Someone with their own
                permission list gets their own settings plus the tabs their modules open. */}
            <Route element={<BlockRole role="agent_user" exceptPermissionList />}>
              <Route path={ROUTES.settings} element={<SettingsLayout />}>
                <Route index element={<Navigate to={ROUTES.settingsGeneral} replace />} />
                <Route element={<RequireModule module="settings" fallback={ROUTES.settingsNotifications} />}>
                  <Route path="general" element={<GeneralSettings />} />
                </Route>
                <Route path="notifications" element={<NotificationSettings />} />
                <Route path="voice" element={<VoiceSettings />} />
                <Route path="ai-conversations" element={<AiConversationSettings />} />
                <Route path="security" element={<SecuritySettings />} />
                {/* No role gate here: everyone follows their own approval requests,
                    and the server decides what else each person may see or do. */}
                <Route path="agent-governance" element={<AgentGovernanceSettings />} />
                <Route element={<RequireModule module="ai_roles" />}>
                  <Route path="agent-roles" element={<AgentRolesSettings />} />
                </Route>
                <Route element={<RequireModule module={['integrations', 'crm_integrations', 'email']} />}>
                  <Route path="integrations" element={<IntegrationsPage />} />
                </Route>
                <Route element={<BlockRole role="agent_user" />}>
                  <Route path="sub-accounts" element={<SubAccountsPage />} />
                  <Route path="sub-accounts/:id" element={<SubAccountDetailPage />} />
                </Route>
                <Route element={<RequireRole role="admin" module="users" />}>
                  <Route path="users" element={<UsersSettings />} />
                </Route>
                <Route element={<RequireRole role="admin" module="settings" />}>
                  <Route path="sales-targets" element={<SalesTargetsSettings />} />
                  <Route path="deal-assignment" element={<DealAssignmentSettings />} />
                </Route>
                <Route element={<RequireRole role={['owner', 'admin']} module="integrations" />}>
                  <Route path="calling" element={<CallingSettings />} />
                </Route>
                <Route element={<RequireRole role={['owner', 'admin']} module="crm_integrations" />}>
                  <Route path="data-sources" element={<DataSourcesSettings />} />
                </Route>
                <Route element={<RequireRole role={['owner', 'admin']} module="branding" />}>
                  <Route path="branding" element={<BrandingSettings />} />
                </Route>
                <Route element={<RequireRole role={['owner', 'admin']} module="settings" />}>
                  <Route path="royalty-rules" element={<RoyaltyRulesSettings />} />
                  <Route path="email-sla" element={<EmailSlaSettings />} />
                  <Route path="work-automation" element={<WorkAutomationSettings />} />
                </Route>
              </Route>
              {/* Siblings of, not children under, SettingsLayout above — the
                  Agent Builder wizard needs the full viewport, not the
                  persistent Settings sidebar. Same admin-only gate as the
                  backend's own agent-roles mutation routes (or AI Roles access). */}
              <Route element={<RequireRole role="admin" module="ai_roles" />}>
                <Route path={ROUTES.settingsAgentRolesNew} element={<AgentBuilderPage />} />
                <Route path={ROUTES.settingsAgentRolesEdit} element={<AgentBuilderPage />} />
              </Route>
            </Route>
          </Route>
        </Route>

        {/* Unguarded: reached mid-flow with no session yet — the page
            itself establishes one from the token in the URL. */}
        <Route path={ROUTES.oauthCallback} element={<OAuthCallbackPage />} />
        {/* SalesBoard's "Copy Guest View Link" — fully public, no session
            at all, same unguarded shape as the activate route below. */}
        <Route path={ROUTES.quoteGuestView} element={<QuoteGuestViewPage />} />
        <Route
          path={ROUTES.activate}
          element={
            <AuthLayout title="Activate your account" subtitle="Choose a password to start using HaiVE.">
              <ActivateAccountPage />
            </AuthLayout>
          }
        />

        {/* A completely separate area — its own layout, its own sign-in,
            entirely outside AppLayout/ProtectedRoute above. Must be declared
            before the catch-all so it doesn't fall through to NotFoundPage. */}
        <Route path="/Admin-haive/*" element={<AdminRoutes />} />

        <Route path="*" element={<NotFoundPage />} />
      </Routes>
    </Suspense>
  );
}

import {
  FiActivity,
  FiBarChart2,
  FiBookOpen,
  FiCheckCircle,
  FiCheckSquare,
  FiClock,
  FiCreditCard,
  FiDollarSign,
  FiFolder,
  FiHome,
  FiInbox,
  FiMessageSquare,
  FiMic,
  FiPieChart,
  FiSun,
  FiUsers,
  FiZap,
} from 'react-icons/fi';
import { ROUTES } from './routes';
import type { NavGroup } from '@/types';

// Config-driven sidebar nav — Sidebar/SidebarNav render purely from this
// array, filtering each group's items by hideForRoles. Every group carries
// a label so the sidebar reads consistently top to bottom. "Settings"
// itself lives in the profile dropdown (Sidebar.tsx), not here —
// Integrations/Users & Roles stay reachable via Settings' own internal tab
// nav (SettingsLayout), same as before this nav was redesigned.
export const NAV_GROUPS: NavGroup[] = [
  // Haive first: Home (today at a glance), My Actions (what needs a person) and Haive at Work.
  // Every business page below stays where it was.
  {
    id: 'haive',
    label: 'Haive AI',
    items: [
      {
        id: 'command-center',
        label: 'Home',
        path: ROUTES.commandCenter,
        icon: FiHome,
        module: 'ai_agent',
        hint: 'Today at a glance: what needs you, key figures and what Haive recommends',
        hideForRoles: ['agent_user'],
      },
      {
        id: 'action-center',
        label: 'My Actions',
        path: ROUTES.actionCenter,
        icon: FiCheckCircle,
        module: 'ai_agent',
        hint: 'Your decisions, issues Haive can’t sort out on its own, and your tasks',
        hideForRoles: ['agent_user'],
      },
      {
        id: 'agent-workforce',
        label: 'Haive at Work',
        path: ROUTES.agentWorkforce,
        icon: FiZap,
        module: 'ai_agent',
        hint: 'What Haive is doing for the business, and what it has finished',
        hideForRoles: ['agent_user'],
      },
      {
        id: 'chat-history',
        label: 'Conversations',
        path: ROUTES.chatHistory,
        icon: FiMessageSquare,
        module: 'ai_agent',
        hint: 'Your conversations with Haive',
      },
    ],
  },
  {
    id: 'workspace',
    label: 'Workspace',
    items: [
      {
        id: 'dashboard',
        label: 'Dashboard',
        path: ROUTES.dashboard,
        icon: FiBarChart2,
        module: ['dashboard', 'analytics'],
        hint: 'Key numbers and trends at a glance',
      },
      {
        id: 'employee-activity',
        label: 'Employee Activity',
        path: ROUTES.employeeActivity,
        icon: FiActivity,
        module: 'dashboard',
        hint: 'Sales, email, calls and working time — per employee',
      },
      {
        id: 'timeline',
        label: 'Timeline',
        path: ROUTES.timeline,
        icon: FiClock,
        hint: "The business's memory — events as they happen",
      },
      {
        id: 'business-knowledge',
        label: 'Business Knowledge',
        path: ROUTES.businessKnowledge,
        icon: FiBookOpen,
        module: 'business_knowledge',
        hint: 'What the AI knows about your business',
        // Owner/admin/manager only, matching CRM-dashboard-tier visibility.
        hideForRoles: ['agent_user', 'user', 'consultant'],
        feature: 'business_knowledge',
      },
      {
        id: 'email-intelligence',
        label: 'AI Email Inbox',
        path: ROUTES.emailIntelligence,
        icon: FiInbox,
        module: 'email',
        hint: 'AI-sorted inbox and emails waiting on you',
        // Self-scoped to the caller's own connected mailbox — every real role
        // benefits, hidden only for agent_user (an AI-persona account, not a
        // real salesperson mailbox).
        hideForRoles: ['agent_user'],
        feature: 'email_inbox',
      },
      {
        id: 'customers',
        label: 'Customers',
        path: ROUTES.customers,
        icon: FiUsers,
        module: ['customers', 'job_board'],
        hint: 'Inquiries, quotes, invoices and email for every customer, in one view',
        // Owner/admin/manager, like the other sales pages (enforced by the API too). The
        // feature key predates the page: it was "New Inquiries" before this view replaced it.
        hideForRoles: ['agent_user', 'user', 'consultant'],
        feature: 'inquiries',
      },
      {
        id: 'files',
        label: 'Files',
        path: ROUTES.files,
        icon: FiFolder,
        module: 'files',
        // Everyone's own Google Drive / OneDrive, and the company folders shared with their role.
        hint: 'Google Drive and OneDrive files, in one place',
      },
      {
        id: 'call-copilot',
        label: 'Call Copilot',
        path: ROUTES.callCopilot,
        icon: FiMic,
        module: 'call_copilot',
        hint: 'Live call coaching, summaries and recordings',
        // Same reasoning as AI Email Inbox above — a live sales-call tool for
        // a real salesperson on the phone, not relevant to an AI-persona account.
        hideForRoles: ['agent_user'],
        feature: 'call_copilot',
      },
    ],
  },
  {
    id: 'operations',
    label: 'Operations',
    items: [
      {
        id: 'finance',
        label: 'Finance AI',
        path: ROUTES.finance,
        icon: FiDollarSign,
        module: 'finance',
        hint: 'Vendor payment documents, paid and pending',
        hideForRoles: ['agent_user', 'user', 'manager', 'consultant'],
      },
      {
        id: 'reporting',
        label: 'Reporting',
        path: ROUTES.reporting,
        icon: FiPieChart,
        module: 'reports',
        hint: 'Financial, customer and team performance',
        hideForRoles: ['agent_user', 'user', 'consultant'],
      },
      // Split from one combined "To-Do / EOD" entry into two — EOD now has
      // its own real page (EodPage.tsx) instead of being invisible inside
      // the To-Do board. Kept adjacent in this same group so they still
      // read as connected, not unrelated, features.
      {
        id: 'todo',
        label: 'To-Do',
        path: ROUTES.todoEod,
        icon: FiCheckSquare,
        hint: "Today's tasks, generated before opening",
      },
      { id: 'eod', label: 'EOD Report', path: ROUTES.eod, icon: FiSun, hint: 'End-of-day summary of how the day went' },
      // My Work (/my-work) and Team Work (/team-work) are intentionally not
      // in the sidebar. Their routes, pages and APIs are kept, so a direct
      // URL still opens them under the same route guards as before.
      {
        id: 'billing',
        label: 'Billing',
        path: ROUTES.billing,
        icon: FiCreditCard,
        hint: 'Your plan, credits and invoices',
        hideForRoles: ['agent_user'],
      },
    ],
  },
];

import { useMemo } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import clsx from 'clsx';
import { motion } from 'framer-motion';
import { FiBell, FiSidebar, FiMenu, FiCommand, FiChevronRight } from 'react-icons/fi';
import { IconButton, Avatar } from '@/components/ui';
import { useUiStore } from '@/stores/uiStore';
import { useAuthStore } from '@/stores/authStore';
import { useNotificationsStore } from '@/stores/notificationsStore';
import { useBranding } from '@/features/branding/BrandingProvider';
import { BrandSymbol } from '@/features/branding/BrandSymbol';
import { brandedNavGroups } from '@/features/branding/navigation';
import { ROUTES } from '@/constants/routes';
import { AccountSwitcher } from './AccountSwitcher';
import styles from './TopBar.module.css';

const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPod|iPhone|iPad/.test(navigator.platform);
const QUICK_ACTIONS_SHORTCUT = IS_MAC ? '⌘ /' : 'Ctrl /';

export interface TopBarProps {
  onMenuClick?: () => void;
}

export function TopBar({ onMenuClick }: TopBarProps) {
  const location = useLocation();
  const navigate = useNavigate();
  const rightPanelOpen = useUiStore((state) => state.rightPanelOpen);
  const toggleRightPanel = useUiStore((state) => state.toggleRightPanel);
  const setCommandPaletteOpen = useUiStore((state) => state.setCommandPaletteOpen);
  const assistantPanelOpen = useUiStore((state) => state.assistantPanelOpen);
  const toggleAssistantPanel = useUiStore((state) => state.toggleAssistantPanel);
  const unreadCount = useNotificationsStore((state) => state.unreadCount());
  const user = useAuthStore((state) => state.user);
  const { branding } = useBranding();

  // Two-level breadcrumb: the owning nav group's label (Workspace/
  // Operations), then the page title — falls back to a bare title for
  // routes that aren't in NAV_GROUPS (Chat, Profile, Settings, Help).
  const breadcrumb = useMemo((): { group: string | null; title: string; hint?: string } => {
    if (location.pathname.startsWith(ROUTES.chat)) return { group: null, title: 'Chat' };
    if (location.pathname.startsWith(ROUTES.profile)) return { group: null, title: 'Profile' };
    if (location.pathname.startsWith(ROUTES.settings)) return { group: null, title: 'Settings' };
    if (location.pathname.startsWith(ROUTES.help)) return { group: null, title: 'Help & Support' };
    // The longest matching path wins (My Actions, not Home, on /command-center/actions).
    let best: { group: string | null; title: string; hint?: string; length: number } | null = null;
    for (const group of brandedNavGroups(branding)) {
      for (const item of group.items) {
        if (location.pathname.startsWith(item.path) && item.path.length > (best?.length ?? -1)) {
          best = { group: group.label ?? null, title: item.label, hint: item.hint, length: item.path.length };
        }
      }
    }
    if (best) return { group: best.group, title: best.title, hint: best.hint };
    return { group: null, title: 'HaiVE AI' };
  }, [location.pathname, branding]);

  const isChatRoute = location.pathname.startsWith(ROUTES.chat);

  return (
    <header className={styles.topbar}>
      <div className={styles.left}>
        {onMenuClick && <IconButton icon={<FiMenu />} label="Open menu" onClick={onMenuClick} />}
        <AccountSwitcher />
        <span className={styles.breadcrumb}>
          {breadcrumb.group && (
            <>
              <span className={styles.breadcrumbGroup}>{breadcrumb.group}</span>
              <FiChevronRight className={styles.breadcrumbSeparator} />
            </>
          )}
          <>
            <motion.span
              key={breadcrumb.title}
              className={styles.breadcrumbCurrent}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
            >
              <span className={styles.breadcrumbTitle}>{breadcrumb.title}</span>
              {breadcrumb.hint && <span className={styles.breadcrumbHint}>{breadcrumb.hint}</span>}
            </motion.span>
          </>
        </span>
      </div>
      <div className={styles.right}>
        <button type="button" className={styles.quickActions} onClick={() => setCommandPaletteOpen(true)}>
          <FiCommand />
          <span className={styles.quickActionsLabel}>Quick actions</span>
          <span className={styles.quickActionsShortcut}>{QUICK_ACTIONS_SHORTCUT}</span>
        </button>

        <span className={styles.notificationWrapper}>
          <IconButton icon={<FiBell />} label="Notifications" onClick={() => navigate(ROUTES.notifications)} />
          {unreadCount > 0 && <span className={styles.notificationDot} />}
        </span>
        {isChatRoute && (
          <IconButton
            icon={<FiSidebar />}
            label={rightPanelOpen ? 'Hide details panel' : 'Show details panel'}
            active={rightPanelOpen}
            onClick={toggleRightPanel}
          />
        )}

        {/* Hidden on the full Chat page itself — that page already IS the
            complete Agentic Chat experience this panel is a compact,
            workspace-wide shortcut to (see AppLayout.tsx's matching
            auto-close effect). */}
        {!isChatRoute && (
          <button
            type="button"
            className={clsx(styles.assistantTrigger, assistantPanelOpen && styles.assistantTriggerActive)}
            aria-label={assistantPanelOpen ? 'Close AI Assistant' : 'Open AI Assistant'}
            title={assistantPanelOpen ? 'Close AI Assistant' : 'Open AI Assistant'}
            onClick={toggleAssistantPanel}
          >
            <BrandSymbol className={styles.assistantTriggerIcon} />
            <span className={styles.assistantTriggerLabel}>Haive AI</span>
          </button>
        )}

        <button
          type="button"
          className={styles.avatarButton}
          onClick={() => navigate(ROUTES.profile)}
          aria-label="Profile"
        >
          <Avatar name={user ? `${user.firstName} ${user.lastName}` : 'User'} src={user?.avatarUrl} size="sm" />
        </button>
      </div>
    </header>
  );
}

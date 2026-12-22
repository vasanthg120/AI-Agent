import { SetMetadata } from '@nestjs/common';

export const ADMIN_PANEL_ONLY_KEY = 'adminPanelOnly';

/**
 * Part of HaiVE's admin panel although it isn't behind AdminJwtAuthGuard (signing
 * in to it). Routes that are behind that guard need no mark: see AdminHostGuard.
 */
export const AdminPanelOnly = () => SetMetadata(ADMIN_PANEL_ONLY_KEY, true);

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import { focusManager } from '@tanstack/react-query';
import userEvent from '@testing-library/user-event';
import type { BrandingState } from '@/features/branding/types';
import { renderWithProviders } from '@/test/renderWithProviders';

const auth = vi.hoisted(() => ({ user: { id: 'u1', roles: ['owner'] } as Record<string, unknown> }));

vi.mock('@/stores/authStore', () => ({
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: auth.user }),
}));
vi.mock('react-hot-toast', () => {
  const toast = Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() });
  return { default: toast };
});
vi.mock('@/services/brandingService', async (orig) => {
  const actual = await orig<typeof import('@/services/brandingService')>();
  return {
    ...actual,
    brandingService: {
      state: vi.fn(),
      saveDraft: vi.fn(),
      discardDraft: vi.fn(),
      publish: vi.fn(),
      versions: vi.fn(async () => []),
      rollback: vi.fn(),
      preview: vi.fn(),
      emailPreview: vi.fn(),
      onboarding: vi.fn(async () => []),
      audit: vi.fn(async () => []),
      assetObjectUrl: vi.fn(),
      uploadAsset: vi.fn(),
      deleteAsset: vi.fn(),
    },
  };
});

import { brandingService as api } from '@/services/brandingService';
import { LegacyBrandingSettings as BrandingSettings } from './LegacyBrandingSettings';

function state(overrides: Partial<BrandingState> = {}): BrandingState {
  return {
    draft: {
      mode: 'co_branded',
      companyName: 'Acme',
      theme: {
        palette: { primary: '#1d4ed8', secondary: '#1e3a8a', accent: '#2563eb', background: '#ffffff', surface: '#ffffff', text: '#0f172a', border: '#e2e8f0' },
        typography: { fontFamily: 'inter', headingFontFamily: 'inter', baseFontSize: 14 },
        buttonStyle: 'rounded',
        radius: 'default',
        sidebarStyle: 'dark',
      },
      assets: {},
      attribution: { showPoweredBy: true, placement: 'sidebar' },
      navigation: { labels: {}, hidden: [] },
      welcome: {},
      email: { showLogo: true },
    },
    draftRevision: 3,
    published: null,
    publishedVersion: 0,
    status: 'unpublished',
    capabilities: {
      enforced: true,
      modes: ['haive', 'co_branded', 'white_label'],
      customTheme: true,
      removeAttribution: true,
      customDomains: { allowed: true, limit: 3 },
      customEmail: true,
      customOnboarding: true,
      customAi: true,
      modelSelection: true,
    },
    contrast: [{ pair: 'Text on background', ratio: 17.85, minimum: 4.5, passes: true }],
    publishProblems: [],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  auth.user = { id: 'u1', roles: ['owner'] };
  vi.mocked(api.state).mockResolvedValue(state());
});

describe('BrandingSettings', () => {
  it('saves the draft with the revision it was edited from', async () => {
    const user = userEvent.setup();
    vi.mocked(api.saveDraft).mockImplementation(async (config) => state({ draft: config, draftRevision: 4 }));
    renderWithProviders(<BrandingSettings />);

    const name = await screen.findByLabelText('Company name');
    await user.clear(name);
    await user.type(name, 'Acme Health');
    await user.click(screen.getByRole('button', { name: 'Save draft' }));

    await waitFor(() => expect(api.saveDraft).toHaveBeenCalledTimes(1));
    const [config, revision] = vi.mocked(api.saveDraft).mock.calls[0];
    expect(config.companyName).toBe('Acme Health');
    expect(revision).toBe(3);
    // Saved: nothing left unsaved.
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save draft' })).not.toBeInTheDocument());
  });

  it('opens with a stored draft that has no images, welcome or navigation labels (MongoDB drops empty objects)', async () => {
    // The exact shape an untouched organization's draft had in the database.
    const stored = {
      mode: 'haive',
      companyName: 'Fully Promoted India',
      theme: state().draft.theme,
      attribution: { showPoweredBy: true, placement: 'both' },
      navigation: { hidden: [] },
      email: { showLogo: true },
    } as unknown as BrandingState['draft'];
    vi.mocked(api.state).mockResolvedValue(state({ draft: stored }));
    renderWithProviders(<BrandingSettings />);

    expect(await screen.findByLabelText('Company name')).toHaveValue('Fully Promoted India');
    expect(screen.getByLabelText('Live preview of the draft branding')).toBeInTheDocument();
    // Nothing was edited: loading alone doesn't count as an unsaved change.
    expect(screen.queryByRole('button', { name: 'Save draft' })).not.toBeInTheDocument();
  });

  it('says so when someone else saved first, instead of overwriting their draft', async () => {
    const user = userEvent.setup();
    vi.mocked(api.saveDraft).mockRejectedValue({ response: { status: 409, data: { message: 'Changed by someone else.' } } });
    renderWithProviders(<BrandingSettings />);

    await user.type(await screen.findByLabelText('Tagline'), 'Care, connected');
    await user.click(screen.getByRole('button', { name: 'Save draft' }));

    expect(await screen.findByText(/Someone else saved the branding draft/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reload their version' })).toBeInTheDocument();
  });

  it('keeps unsaved edits when someone else’s newer draft arrives, and saves against the revision they were based on', async () => {
    const user = userEvent.setup();
    vi.mocked(api.saveDraft).mockRejectedValue({ response: { status: 409, data: { message: 'Changed by someone else.' } } });
    renderWithProviders(<BrandingSettings />);

    const tagline = await screen.findByLabelText('Tagline');
    await user.type(tagline, 'Mine');
    // Another admin saved revision 5; the page refetches when the window regains focus.
    vi.mocked(api.state).mockResolvedValue(state({ draftRevision: 5, draft: { ...state().draft, tagline: 'Theirs' } }));
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });

    expect(await screen.findByText(/Someone else saved the branding draft/)).toBeInTheDocument();
    expect(screen.getByLabelText('Tagline')).toHaveValue('Mine');
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(api.saveDraft).toHaveBeenCalled());
    expect(vi.mocked(api.saveDraft).mock.calls[0][1]).toBe(3);

    await user.click(screen.getByRole('button', { name: 'Reload their version' }));
    await waitFor(() => expect(screen.getByLabelText('Tagline')).toHaveValue('Theirs'));
    expect(screen.queryByText(/Someone else saved the branding draft/)).not.toBeInTheDocument();
    act(() => focusManager.setFocused(undefined));
  });

  it('does not offer publishing while the draft has problems', async () => {
    const user = userEvent.setup();
    vi.mocked(api.state).mockResolvedValue(
      state({ publishProblems: [{ field: 'mode', message: 'White label isn’t included in your plan.', kind: 'plan' }] }),
    );
    renderWithProviders(<BrandingSettings />);

    await user.click(await screen.findByRole('tab', { name: /Preview & publish/ }));
    expect(await screen.findByText('White label isn’t included in your plan.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Publish' })).toBeDisabled();
  });

  it('publishes the saved revision', async () => {
    const user = userEvent.setup();
    vi.mocked(api.publish).mockResolvedValue(state({ status: 'published', publishedVersion: 1, published: state().draft }));
    renderWithProviders(<BrandingSettings />);

    await user.click(await screen.findByRole('tab', { name: /Preview & publish/ }));
    await user.click(await screen.findByRole('button', { name: 'Publish' }));
    // Publishing asks to confirm first.
    await user.click(await screen.findByRole('button', { name: 'Publish now' }));
    await waitFor(() => expect(api.publish).toHaveBeenCalledWith(3));
  });

  it('is read-only for someone who may only view branding', async () => {
    auth.user = { id: 'u2', roles: ['agent_user'], permissions: ['branding:view'] };
    renderWithProviders(<BrandingSettings />);

    expect(await screen.findByText('View only')).toBeInTheDocument();
    expect(screen.getByLabelText('Company name')).toBeDisabled();
    // AI configuration needs the AI Roles module, which this person doesn't have.
    expect(screen.queryByRole('tab', { name: /AI configuration/ })).not.toBeInTheDocument();
  });

  it('shows plan limits instead of letting a mode be chosen that can’t be published', async () => {
    vi.mocked(api.state).mockResolvedValue(state({ capabilities: { ...state().capabilities, modes: ['haive'] } }));
    renderWithProviders(<BrandingSettings />);

    expect((await screen.findAllByLabelText('Not in your plan')).length).toBeGreaterThan(0);
  });
});

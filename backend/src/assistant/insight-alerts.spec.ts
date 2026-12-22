import { defaultSettings } from './conversation-settings';
import { insightMessages } from './proactive.service';
import { Insight } from '../intelligence/insight.types';

// Haive reaching out about what its own agents found: only new, important
// problems the person follows, once per finding and situation, never what the
// business alerts already say (enquiries waiting, a connection down).

const NOW = new Date('2026-11-30T05:00:00Z');
const insight = (extra: Partial<Insight> = {}): Insight =>
  ({
    id: 'i1',
    organizationId: 'org',
    businessName: 'T.Nagar',
    kind: 'stalled_deals',
    agent: 'sales',
    key: 'stalled_deals:org',
    priority: 'high',
    tone: 'risk',
    confidence: 0.75,
    title: '3 high-value deals worth ₹8,50,000 have had no update for 14+ days',
    whyItMatters: 'They are among the biggest open deals.',
    evidence: [],
    discussPrompt: '',
    suggestedActions: [],
    fingerprint: 'a,b,c',
    status: 'open',
    firstSeenAt: new Date('2026-11-30T03:00:00Z'),
    lastSeenAt: NOW,
    ...extra,
  }) as Insight;

describe('insightMessages', () => {
  const metrics = defaultSettings().metrics;

  it('turns a new high-priority finding into an alert that opens a briefing about it', () => {
    const [m] = insightMessages([insight()], metrics, NOW);
    expect(m).toMatchObject({ key: 'insight:i1:a,b,c', slot: 'i-i1', kind: 'alert', label: 'Haive noticed · T.Nagar' });
    expect(m.title).toBe('3 high-value deals worth ₹8,50,000 have had no update for 14+ days · T.Nagar');
    expect(m.body).toBe('They are among the biggest open deals. Tap and Haive will talk it through.');
    expect(m.focus).toContain('counted from the records');
  });

  it('speaks as the organization’s own product in white label', () => {
    const [m] = insightMessages([insight()], metrics, NOW, 'Acme AI');
    expect(m.label).toBe('Acme AI noticed · T.Nagar');
    expect(JSON.stringify(m)).not.toMatch(/haive/i);
  });

  it('stays quiet about medium, positive, old or already-alerted findings', () => {
    expect(
      insightMessages(
        [
          insight({ id: 'm', priority: 'medium' }),
          insight({ id: 'p', tone: 'positive' }),
          insight({ id: 'o', firstSeenAt: new Date('2026-11-28T00:00:00Z') }),
          insight({ id: 'e', kind: 'enquiries_waiting' }),
          insight({ id: 's', kind: 'sync_problem', priority: 'critical' }),
          insight({ id: 'd', status: 'dismissed' }),
        ],
        metrics,
        NOW,
      ),
    ).toEqual([]);
  });

  it('leaves out what the person chose not to follow', () => {
    expect(insightMessages([insight()], { ...metrics, pipeline: false }, NOW)).toEqual([]);
  });

  it('says it again only when the situation changes (a new fingerprint is a new key)', () => {
    expect(insightMessages([insight({ fingerprint: 'a,b,d' })], metrics, NOW)[0].key).toBe('insight:i1:a,b,d');
  });
});

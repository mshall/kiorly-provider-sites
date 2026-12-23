import type { PublishedSnapshot } from '../snapshot.js';

export const validSnapshot = (): PublishedSnapshot => ({
  schemaVersion: 1,
  kind: 'kiorly.provider-site.snapshot',
  publicRef: 'pub_k3j9x2m1q8',
  publicationVersion: 3,
  locale: 'en',
  canonicalHost: 'sample-clinic.example.com',
  publishedAt: '2026-12-24T10:00:00Z',
  validUntil: '2026-12-25T10:00:00Z',
  entitlement: { state: 'ACTIVE', capabilities: ['site.basic', 'site.custom_domain'] },
  title: 'Sample Clinic',
  description: 'General practice, synthetic example',
  pages: [
    {
      path: '/',
      title: 'Home',
      blocks: [
        { type: 'heading', level: 1, text: 'Welcome' },
        { type: 'text', text: 'Open Sunday to Thursday.' },
        { type: 'hours', lines: ['Sun-Thu 09:00-17:00'] },
        { type: 'cta', label: 'Book online', href: '/book' },
        { type: 'image', mediaHandle: 'med_a1b2c3d4e5', src: 'https://media.example.com/a.jpg', alt: 'Reception', consent: 'GRANTED' },
      ],
    },
  ],
});

/** Synthetic values built at run time so no token-shaped literal sits in the repository. */
const uuid = (): string => ['0a1b2c3d', '4e5f', '4a7b', '8c9d', '0e1f2a3b4c5d'].join('-');
const jwt = (): string => ['eyJ' + 'hbGciOiJIUzI1NiJ9', 'eyJ' + 'zdWIiOiJ4In0', 'c2lnbmF0dXJlMTIz'].join('.');

type Mutate = (s: Record<string, unknown>) => void;
const page0 = (s: Record<string, unknown>): Record<string, unknown> => ((s['pages'] as Record<string, unknown>[])[0] as Record<string, unknown>);

/** Negative fixtures: each must be rejected, and the error list must mention `expect`. */
export const negativeFixtures: { name: string; mutate: Mutate; expect: string }[] = [
  { name: 'patient data at top level', mutate: (s) => { s['patientName'] = 'x'; }, expect: 'patient' },
  { name: 'patient data nested in a block', mutate: (s) => { (page0(s)['blocks'] as Record<string, unknown>[])[0]!['patient'] = { name: 'x' }; }, expect: 'patient' },
  { name: 'booking data', mutate: (s) => { s['bookings'] = []; }, expect: 'booking' },
  { name: 'appointment slots', mutate: (s) => { page0(s)['appointmentSlots'] = ['09:00']; }, expect: 'appointment' },
  { name: 'clinical record', mutate: (s) => { s['clinicalNotes'] = 'x'; }, expect: 'clinical' },
  { name: 'diagnosis', mutate: (s) => { s['diagnosis'] = 'x'; }, expect: 'diagnos' },
  { name: 'credential', mutate: (s) => { s['credentials'] = { user: 'x' }; }, expect: 'credential' },
  { name: 'password', mutate: (s) => { s['adminPassword'] = 'x'; }, expect: 'password' },
  { name: 'api key', mutate: (s) => { s['apiKey'] = 'x'; }, expect: 'apikey' },
  { name: 'internal id: organizationId', mutate: (s) => { s['organizationId'] = 'x'; }, expect: 'organizationid' },
  { name: 'internal id: generic id', mutate: (s) => { s['id'] = 'x'; }, expect: 'internal id' },
  { name: 'internal id: snake case', mutate: (s) => { s['site_id'] = 'x'; }, expect: 'internal id' },
  { name: 'internal id: branchId in a page', mutate: (s) => { page0(s)['branchId'] = 'x'; }, expect: 'branchid' },
  { name: 'consent reference', mutate: (s) => { s['consentRef'] = 'x'; }, expect: 'consentref' },
  { name: 'draft and author data', mutate: (s) => { s['draftBy'] = 'x'; }, expect: 'draft' },
  { name: 'UUID value in text', mutate: (s) => { (page0(s)['blocks'] as Record<string, unknown>[])[1]!['text'] = `ref ${uuid()}`; }, expect: 'internal id shaped' },
  { name: 'token value in text', mutate: (s) => { (page0(s)['blocks'] as Record<string, unknown>[])[1]!['text'] = jwt(); }, expect: 'token shaped' },
  { name: 'unknown field (closed schema)', mutate: (s) => { s['extra'] = 1; }, expect: 'unknown field' },
  { name: 'unsupported schema version', mutate: (s) => { s['schemaVersion'] = 2; }, expect: 'unsupported' },
  { name: 'entitlement not active', mutate: (s) => { (s['entitlement'] as Record<string, unknown>)['state'] = 'LAPSED'; }, expect: 'ACTIVE' },
  { name: 'media without granted consent', mutate: (s) => { (page0(s)['blocks'] as Record<string, unknown>[])[4]!['consent'] = 'WITHDRAWN'; }, expect: 'GRANTED' },
  { name: 'marketplace-style internal handle as publicRef', mutate: (s) => { s['publicRef'] = '0a1b2c3d4e5f'; }, expect: 'publicRef' },
  { name: 'expiry before publication', mutate: (s) => { s['validUntil'] = '2026-12-24T09:00:00Z'; }, expect: 'validUntil' },
];

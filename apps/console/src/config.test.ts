import { describe, expect, it } from 'vitest';
import { parseConfig } from './config.js';

describe('console config', () => {
  it('accepts https API base and exact parent origins, normalising both', () => {
    expect(parseConfig({ providerApiBase: 'https://api.example/api/v1/', allowedParents: ['https://b.example/path', 'https://b.example'] })).toEqual({ providerApiBase: 'https://api.example/api/v1', allowedParents: ['https://b.example'] });
  });
  it('allows http only for localhost', () => {
    expect(parseConfig({ providerApiBase: 'http://localhost:4100/api/v1', allowedParents: [] })).not.toBeNull();
    expect(parseConfig({ providerApiBase: 'http://api.example/api/v1', allowedParents: [] })).toBeNull();
  });
  it.each([null, undefined, 'x', {}, { providerApiBase: 5, allowedParents: [] }, { providerApiBase: 'https://a.example', allowedParents: 'https://b.example' },
    { providerApiBase: 'https://a.example', allowedParents: ['*'] }, { providerApiBase: 'https://a.example', allowedParents: ['not a url'] }, { providerApiBase: 'javascript:alert(1)', allowedParents: [] }])('rejects %j', (c) => {
    expect(parseConfig(c)).toBeNull();
  });
});

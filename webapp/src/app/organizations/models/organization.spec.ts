import { canManage, isAllowedSlug, PLAN_NAMES, slugFromName } from './organization';

describe('organization model', () => {
  it('suggests the slug the API would derive', () => {
    expect(slugFromName('Acme GmbH & Co.')).toBe('acme-gmbh-co');
    expect(slugFromName('Café Zürich')).toBe('cafe-zurich');
    expect(slugFromName('  ')).toBe('');
    // `deleted-…` is the prefix of the addresses deleted organizations release
    expect(slugFromName('Deleted Things Ltd')).toBe('org-deleted-things-ltd');
    expect(slugFromName('Deleted')).toBe('deleted');
    expect(isAllowedSlug(slugFromName('Deleted Things Ltd'))).toBe(true);
  });

  it('allows the same slugs as the API', () => {
    expect(isAllowedSlug('acme')).toBe(true);
    expect(isAllowedSlug('deleted')).toBe(true);
    for (const slug of ['ab', 'admin', 'default', 'a--b', '-abc', 'abc-', 'Acme', 'x'.repeat(41), 'deleted-things-ltd']) {
      expect(isAllowedSlug(slug)).withContext(slug).toBe(false);
    }
  });

  it('lets owners and admins manage, not members', () => {
    expect(canManage('owner')).toBe(true);
    expect(canManage('admin')).toBe(true);
    expect(canManage('member')).toBe(false);
    expect(canManage(undefined)).toBe(false);
  });

  it('names the plans as the price list does', () => {
    expect(PLAN_NAMES).toEqual({ starter: 'Starter', small_business: 'Business', enterprise: 'Unlimited' });
  });
});

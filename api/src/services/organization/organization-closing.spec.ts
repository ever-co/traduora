import { HttpStatus } from '@nestjs/common';
import { config } from '../../config';
import { OrganizationPlanCode, OrganizationStatus } from '../../domain/organization-actions';
import { Organization } from '../../entity/organization.entity';
import { OrganizationRole } from '../../domain/organization-actions';
import { OrganizationUser } from '../../entity/organization-user.entity';
import { Project } from '../../entity/project.entity';
import { assertChoicesConsistent, lockOrganizationsOfDeletion } from './account-deletion';
import {
  assertNoLiveSubscription,
  closeIfEmpty,
  deleteOrganizationData,
  organizationDeletionHold,
  ProjectsChangedError,
  retryOnProjectsChanged,
} from './organization-membership';

const organization = (overrides: Partial<Organization> = {}): Organization =>
  Object.assign(new Organization(), {
    id: 'org-1',
    name: 'Acme',
    slug: 'acme',
    status: OrganizationStatus.Active,
    planCode: OrganizationPlanCode.SmallBusiness,
    isDefault: false,
    stripeSubscriptionId: null,
    billingStatus: null,
    ...overrides,
  });

/** A transaction whose organization row is `row` and whose organization has `members` memberships left */
function transaction(row: Organization | null, members = false) {
  return {
    findOne: jest.fn(async () => row),
    exists: jest.fn(async () => members),
    delete: jest.fn(async () => undefined),
    update: jest.fn(async () => undefined),
  };
}

/**
 * `closeIfEmpty` is the one way besides the organization deletion (`deleteOrganizationData`, which queues the
 * subscription's cancellation) that an organization becomes `deleted`. It never does so under a live Stripe subscription,
 * whichever caller reaches it (an account deletion, Ever Connect's person deletion, a member's removal).
 */
describe('closing an organization with nobody left', () => {
  const saasBefore = config.saasEnabled;
  // The seat recount after closing is SaaS mode's; off here, it reads nothing more
  beforeEach(() => (config.saasEnabled = false));
  afterAll(() => (config.saasEnabled = saasBefore));

  it('refuses while the organization holds a live subscription, and changes nothing', async () => {
    for (const billingStatus of ['trialing', 'active', 'past_due', 'unpaid', 'incomplete', 'paused']) {
      const tx = transaction(organization({ stripeSubscriptionId: 'sub_1', billingStatus }));
      await expect(closeIfEmpty(tx as any, 'org-1')).rejects.toMatchObject({
        code: 'subscription_active',
        status: HttpStatus.UNPROCESSABLE_ENTITY,
      });
      expect(tx.update).not.toHaveBeenCalled();
      expect(tx.delete).not.toHaveBeenCalled();
    }
  });

  it('closes one whose subscription ended, or that never had one', async () => {
    for (const row of [organization(), organization({ stripeSubscriptionId: 'sub_1', billingStatus: 'canceled' })]) {
      const tx = transaction(row);
      await expect(closeIfEmpty(tx as any, 'org-1')).resolves.toBe(true);
      expect(tx.update).toHaveBeenCalledWith(Organization, { id: 'org-1' }, { status: OrganizationStatus.Deleted });
    }
  });

  it('leaves alone an organization that still has members, the default organization, and one deleted already', async () => {
    const paid = { stripeSubscriptionId: 'sub_1', billingStatus: 'active' };
    for (const tx of [
      transaction(organization(paid), true),
      transaction(organization({ ...paid, isDefault: true })),
      // Deleted with its owner's account in the same transaction: the outbox cancels its subscription after the commit
      transaction(organization({ ...paid, status: OrganizationStatus.Deleted })),
    ]) {
      await expect(closeIfEmpty(tx as any, 'org-1')).resolves.toBe(false);
      expect(tx.update).not.toHaveBeenCalled();
    }
  });

  it('names the organization and both ways out in the refusal', () => {
    expect(() => assertNoLiveSubscription(organization({ stripeSubscriptionId: 'sub_1', billingStatus: 'active' }))).toThrow(
      "'Acme' has a paid subscription. Cancel it under Billing, Manage billing, or delete the organization with your account",
    );
    expect(() => assertNoLiveSubscription(null)).not.toThrow();
  });
});

describe('the hold of a deletion without choices (Ever Connect)', () => {
  /** A manager with these memberships: the deleting account's, then each organization's members */
  const manager = (mine: object[], members: Record<string, object[]>) =>
    ({
      find: jest.fn(async (entity: unknown, options: { where: { userId?: unknown; organizationId?: string } }) =>
        entity === OrganizationUser && options.where.organizationId ? (members[options.where.organizationId] ?? []) : mine,
      ),
    }) as any;
  const membership = (role: OrganizationRole, overrides: Partial<Organization> = {}) => ({
    organizationId: 'org-1',
    userId: 'u1',
    role,
    organization: organization(overrides),
  });

  it('holds a suspended organization its owner or last member would leave, as the deletion would refuse it', async () => {
    const suspended = { status: OrganizationStatus.Suspended };
    const alone = { 'org-1': [{ userId: 'u1' }] };
    const withOwner = { 'org-1': [{ userId: 'u1' }, { userId: 'u2' }] };
    expect(await organizationDeletionHold(manager([membership(OrganizationRole.Owner, suspended)], alone), ['u1'])).toBe('Acme');
    expect(await organizationDeletionHold(manager([membership(OrganizationRole.Member, suspended)], alone), ['u1'])).toBe('Acme');
    // A member who is not the last one leaves a suspended organization as usual
    expect(await organizationDeletionHold(manager([membership(OrganizationRole.Member, suspended)], withOwner), ['u1'])).toBeNull();
  });

  it('holds an owner with members left, and an organization that would close under a live subscription', async () => {
    const paid = { stripeSubscriptionId: 'sub_1', billingStatus: 'active' };
    expect(
      await organizationDeletionHold(manager([membership(OrganizationRole.Owner)], { 'org-1': [{ userId: 'u1' }, { userId: 'u2' }] }), ['u1']),
    ).toBe('Acme');
    expect(await organizationDeletionHold(manager([membership(OrganizationRole.Owner, paid)], { 'org-1': [{ userId: 'u1' }] }), ['u1'])).toBe('Acme');
    expect(await organizationDeletionHold(manager([membership(OrganizationRole.Owner)], { 'org-1': [{ userId: 'u1' }] }), ['u1'])).toBeNull();
  });
});

describe('an organization deletion and its locked projects', () => {
  it('deletes nothing and asks to start again when a project it did not lock was added', async () => {
    const tx = {
      find: jest.fn(async () => [{ id: 'p1' }, { id: 'p2' }]),
      delete: jest.fn(async () => undefined),
      update: jest.fn(async () => undefined),
    };
    await expect(deleteOrganizationData(tx as any, 'org-1', new Set(['p1']))).rejects.toBeInstanceOf(ProjectsChangedError);
    expect(tx.find).toHaveBeenCalledWith(Project, expect.anything());
    expect(tx.delete).not.toHaveBeenCalled();
    expect(tx.update).not.toHaveBeenCalled();
  });

  it('runs the deletion again, up to three times, then answers 409 projects_changed', async () => {
    let runs = 0;
    expect(
      await retryOnProjectsChanged(async () => {
        if (++runs < 3) {
          throw new ProjectsChangedError();
        }
        return 'deleted';
      }),
    ).toBe('deleted');
    runs = 0;
    await expect(
      retryOnProjectsChanged(async () => {
        runs++;
        throw new ProjectsChangedError();
      }),
    ).rejects.toMatchObject({ code: 'projects_changed', status: 409 });
    expect(runs).toBe(3);
    // Anything else is no reason to start again
    await expect(retryOnProjectsChanged(() => Promise.reject(new Error('other')))).rejects.toThrow('other');
  });
});

describe("an account deletion's organization locks and choices", () => {
  it('locks every organization it touches once, in the order of their ids, before any project role changes hands', async () => {
    const locked: string[] = [];
    const tx = {
      find: jest.fn(async (entity: unknown) =>
        entity === OrganizationUser
          ? [{ organizationId: 'org-c' }, { organizationId: 'org-a' }]
          : [
              { id: 'p1', organizationId: 'org-b' },
              { id: 'p2', organizationId: 'org-a' },
            ],
      ),
      findOne: jest.fn(async (_entity: unknown, options: { where: { id: string } }) => {
        locked.push(options.where.id);
        return null;
      }),
    };
    await lockOrganizationsOfDeletion(tx as any, 'u1', [
      { projectId: 'p1', userId: 'u2' },
      { projectId: 'p2', userId: 'u3' },
    ]);
    expect(locked).toEqual(['org-a', 'org-b', 'org-c']);
  });

  it('refuses an organization or a project chosen twice, and takes each list alone', () => {
    const org = (organizationId: string) => ({ organizationId, userId: 'u2' });
    expect(() => assertChoicesConsistent({ organizationOwners: [org('o1')], deleteOrganizations: [{ organizationId: 'o1', slug: 'x' }] })).toThrow(
      expect.objectContaining({ code: 'transfer_invalid' }),
    );
    expect(() => assertChoicesConsistent({ organizationOwners: [org('o1'), org('o1')] })).toThrow(
      expect.objectContaining({ code: 'transfer_invalid' }),
    );
    expect(() =>
      assertChoicesConsistent({
        projectAdmins: [
          { projectId: 'p1', userId: 'u2' },
          { projectId: 'p1', userId: 'u3' },
        ],
      }),
    ).toThrow(expect.objectContaining({ code: 'transfer_invalid' }));
    // The same UUID in two cases is one project, and one organization, on PostgreSQL
    const id = 'a3bb189e-8bf9-3888-9912-ace4e6543002';
    expect(() =>
      assertChoicesConsistent({
        projectAdmins: [
          { projectId: id, userId: 'u2' },
          { projectId: id.toUpperCase(), userId: 'u3' },
        ],
      }),
    ).toThrow(expect.objectContaining({ code: 'transfer_invalid' }));
    expect(() =>
      assertChoicesConsistent({ organizationOwners: [org(id)], deleteOrganizations: [{ organizationId: id.toUpperCase(), slug: 'x' }] }),
    ).toThrow(expect.objectContaining({ code: 'transfer_invalid' }));
    expect(() =>
      assertChoicesConsistent({ organizationOwners: [org('o1')], deleteOrganizations: [{ organizationId: 'o2', slug: 'x' }], projectAdmins: [] }),
    ).not.toThrow();
    expect(() => assertChoicesConsistent({})).not.toThrow();
  });
});

import { HttpStatus } from '@nestjs/common';
import { config } from '../../config';
import { OrganizationPlanCode, OrganizationStatus } from '../../domain/organization-actions';
import { Organization } from '../../entity/organization.entity';
import { assertNoLiveSubscription, closeIfEmpty } from './organization-membership';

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

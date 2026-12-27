import Stripe = require('stripe');
import { config } from '../config';
import { OrganizationPlanCode, OrganizationStatus } from '../domain/organization-actions';
import { OrganizationUser } from '../entity/organization-user.entity';
import { Organization } from '../entity/organization.entity';
import { User } from '../entity/user.entity';
import { effectivePlan } from '../domain/organization-plans';
import { BillingInterval } from './billing-plans';
import {
  BillingService,
  checkoutSessionParams,
  idempotencyKey,
  invoiceSubscriptionId,
  refundLatestPayment,
  raisesTheBillOf,
  subscriptionChanges,
  subscriptionState,
} from './billing.service';

const SECRET = 'whsec_unit_test';
const ORG_ID = '7d4b3f3e-3b8a-4c1e-9a43-1f8f0b6a2c11';

const price = (lookupKey: string) => ({ id: `price_${lookupKey}`, lookup_key: lookupKey }) as Stripe.Price;
const subscription = (overrides: Partial<Record<string, any>> = {}): Stripe.Subscription =>
  ({
    id: 'sub_1',
    customer: 'cus_1',
    status: 'active',
    trial_end: null,
    items: {
      data: [
        { id: 'si_plan', price: price('ever_traduora_cloud_small_business_monthly'), quantity: 1, current_period_end: 1_900_000_000 },
        { id: 'si_seat', price: price('seat_ever_traduora_cloud_small_business_monthly'), quantity: 3, current_period_end: 1_900_000_000 },
      ],
    },
    ...overrides,
  }) as unknown as Stripe.Subscription;

function organization(overrides: Partial<Organization> = {}): Organization {
  return Object.assign(new Organization(), {
    id: ORG_ID,
    name: 'Acme',
    slug: 'acme',
    status: OrganizationStatus.Active,
    planCode: OrganizationPlanCode.Starter,
    isDefault: false,
    stripeCustomerId: null,
    stripeSubscriptionId: null,
    billingStatus: null,
    trialEndsAt: null,
    pastDueSince: null,
    checkoutSessionId: null,
    checkoutExpiresAt: null,
    checkoutAttempt: 0,
    extraSeats: 0,
    ...overrides,
  });
}

/** A Stripe client of mocks; webhook signatures are Stripe's own */
function mockStripe() {
  return {
    webhooks: Stripe.webhooks,
    customers: { create: jest.fn().mockResolvedValue({ id: 'cus_new' }) },
    prices: {
      list: jest.fn(async ({ lookup_keys }) => ({ data: lookup_keys.map(price) })),
    },
    checkout: {
      sessions: {
        create: jest.fn(async (params: any, _options?: any): Promise<any> => ({
          id: 'cs_test_1',
          url: 'https://checkout.stripe.test/1',
          expires_at: Math.floor(Date.now() / 1000) + 86400,
        })),
        retrieve: jest.fn(),
        expire: jest.fn(),
      },
    },
    billingPortal: { sessions: { create: jest.fn().mockResolvedValue({ url: 'https://billing.stripe.test/p' }) } },
    subscriptions: { retrieve: jest.fn(), update: jest.fn(), cancel: jest.fn(), list: jest.fn().mockResolvedValue({ data: [] }) },
    invoices: { createPreview: jest.fn(), list: jest.fn().mockResolvedValue({ data: [] }) },
    invoicePayments: { list: jest.fn().mockResolvedValue({ data: [] }) },
    refunds: {
      create: jest.fn(async (params: any): Promise<any> => ({ id: `re_${params.payment_intent}` })),
      list: jest.fn().mockResolvedValue({ data: [] }),
    },
  };
}

/** A data source whose transaction runs at once on `tx`; the organization row is `row`, the caller's role `role` */
function mockDataSource(row: () => Organization | null, role: () => string | null = () => 'owner') {
  const tx = {
    findOne: jest.fn(async (entity: unknown) => (entity === OrganizationUser ? (role() ? { role: role() } : null) : row())),
    update: jest.fn(async () => undefined),
    exists: jest.fn(async () => false),
    insert: jest.fn(async () => undefined),
  };
  const state = { inTransaction: false };
  const manager = {
    transaction: jest.fn(async (...args: any[]) => {
      state.inTransaction = true;
      try {
        return await args[args.length - 1](tx);
      } finally {
        state.inTransaction = false;
      }
    }),
    findOne: jest.fn(async () => null),
    exists: jest.fn(async () => false),
  };
  return { tx, state, dataSource: { manager } as any };
}

describe('BillingService', () => {
  const ORDER = { plan: OrganizationPlanCode.Enterprise, interval: BillingInterval.Monthly };
  const saved = { saas: config.saasEnabled, billing: { ...config.billing } };
  const owner = Object.assign(new User(), { id: 'user-1', email: 'owner@acme.test' });

  beforeEach(() => {
    config.saasEnabled = true;
    Object.assign(config.billing, { stripeSecretKey: 'sk_test_unit', stripeWebhookSecret: SECRET, trialDays: 90, automaticTax: true });
  });

  afterAll(() => {
    config.saasEnabled = saved.saas;
    Object.assign(config.billing, saved.billing);
  });

  describe('checkout', () => {
    it('makes the customer, then the session, and stores it under the organization lock', async () => {
      const stripe = mockStripe();
      const { tx, dataSource } = mockDataSource(() => organization());
      const service = new BillingService(stripe as any, dataSource);

      const result = await service.checkout(ORG_ID, owner, {
        plan: OrganizationPlanCode.SmallBusiness,
        interval: BillingInterval.Monthly,
        extraSeats: 2,
      });

      expect(result).toEqual({ url: 'https://checkout.stripe.test/1' });
      expect(stripe.customers.create).toHaveBeenCalledWith(expect.objectContaining({ email: 'owner@acme.test' }), {
        idempotencyKey: expect.stringMatching(new RegExp(`^traduora-customer-${ORG_ID}-0-[0-9a-f]{16}$`)),
      });
      const [params, options] = stripe.checkout.sessions.create.mock.calls[0];
      expect(params).toMatchObject({
        mode: 'subscription',
        customer: 'cus_new',
        client_reference_id: ORG_ID,
        subscription_data: { trial_period_days: 90, metadata: { organizationId: ORG_ID } },
        payment_method_collection: 'always',
        automatic_tax: { enabled: true },
        billing_address_collection: 'required',
      });
      expect(options).toEqual({ idempotencyKey: idempotencyKey('checkout', ORG_ID, 1, params) });
      expect(tx.update).toHaveBeenCalledWith(
        Organization,
        { id: ORG_ID },
        expect.objectContaining({ stripeCustomerId: 'cus_new', checkoutSessionId: 'cs_test_1', checkoutAttempt: 1 }),
      );
    });

    it('gives the trial once: not after a trial, nor after a subscription', async () => {
      for (const done of [{ trialEndsAt: new Date('2026-01-01') }, { stripeSubscriptionId: 'sub_old', billingStatus: 'canceled' }]) {
        const stripe = mockStripe();
        const { dataSource } = mockDataSource(() => organization({ stripeCustomerId: 'cus_1', ...done }));
        await new BillingService(stripe as any, dataSource).checkout(ORG_ID, owner, {
          plan: OrganizationPlanCode.Enterprise,
          interval: BillingInterval.Annual,
        });
        expect(stripe.checkout.sessions.create.mock.calls[0][0].subscription_data.trial_period_days).toBeUndefined();
        expect(stripe.customers.create).not.toHaveBeenCalled();
      }
    });

    it('turns Stripe Tax off when told to', async () => {
      config.billing.automaticTax = false;
      const stripe = mockStripe();
      const { dataSource } = mockDataSource(() => organization());
      await new BillingService(stripe as any, dataSource).checkout(ORG_ID, owner, {
        plan: OrganizationPlanCode.Enterprise,
        interval: BillingInterval.Monthly,
      });
      expect(stripe.checkout.sessions.create.mock.calls[0][0].automatic_tax).toEqual({ enabled: false });
    });

    it('refuses while a subscription lives, and asks Stripe nothing', async () => {
      const stripe = mockStripe();
      const { dataSource } = mockDataSource(() =>
        organization({ stripeCustomerId: 'cus_1', stripeSubscriptionId: 'sub_1', billingStatus: 'past_due' }),
      );
      await expect(
        new BillingService(stripe as any, dataSource).checkout(ORG_ID, owner, {
          plan: OrganizationPlanCode.Enterprise,
          interval: BillingInterval.Monthly,
        }),
      ).rejects.toMatchObject({ code: 'subscription_exists' });
      expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
    });

    it('hands out the open session for the same order, and expires one for another order', async () => {
      const open = organization({
        stripeCustomerId: 'cus_1',
        checkoutSessionId: 'cs_open',
        checkoutExpiresAt: new Date(Date.now() + 30 * 60_000),
        checkoutAttempt: 4,
      });
      const stripe = mockStripe();
      stripe.checkout.sessions.retrieve.mockResolvedValue({
        id: 'cs_open',
        status: 'open',
        url: 'https://checkout.stripe.test/open',
        expires_at: Math.floor(Date.now() / 1000) + 3600,
        metadata: { plan: 'ever_traduora_cloud_enterprise_monthly', extraSeats: '0' },
      });
      const { dataSource } = mockDataSource(() => open);
      const service = new BillingService(stripe as any, dataSource);

      expect(await service.checkout(ORG_ID, owner, { plan: OrganizationPlanCode.Enterprise, interval: BillingInterval.Monthly })).toEqual({
        url: 'https://checkout.stripe.test/open',
      });
      expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();

      await service.checkout(ORG_ID, owner, { plan: OrganizationPlanCode.Enterprise, interval: BillingInterval.Annual });
      expect(stripe.checkout.sessions.expire).toHaveBeenCalledWith('cs_open');
      const [params, options] = stripe.checkout.sessions.create.mock.calls[0];
      expect(params.metadata.plan).toBe('ever_traduora_cloud_enterprise_annual');
      expect(options).toEqual({ idempotencyKey: idempotencyKey('checkout', ORG_ID, 5, params) });
    });

    it('asks Stripe about the stored session even past its stored expiry, and refuses a paid one', async () => {
      const stripe = mockStripe();
      stripe.checkout.sessions.retrieve.mockResolvedValue({ id: 'cs_paid', status: 'complete', url: null, metadata: {} });
      const { dataSource } = mockDataSource(() =>
        organization({ stripeCustomerId: 'cus_1', checkoutSessionId: 'cs_paid', checkoutExpiresAt: new Date(Date.now() - 3600_000) }),
      );
      await expect(
        new BillingService(stripe as any, dataSource).checkout(ORG_ID, owner, {
          plan: OrganizationPlanCode.Enterprise,
          interval: BillingInterval.Monthly,
        }),
      ).rejects.toMatchObject({ code: 'subscription_exists' });
      expect(stripe.checkout.sessions.retrieve).toHaveBeenCalledWith('cs_paid');
      expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
    });

    it('refuses while Stripe lists a live Traduora subscription of the customer', async () => {
      const stripe = mockStripe();
      stripe.subscriptions.list.mockResolvedValue({ data: [subscription({ status: 'trialing' })] });
      const { dataSource } = mockDataSource(() => organization({ stripeCustomerId: 'cus_1' }));
      await expect(
        new BillingService(stripe as any, dataSource).checkout(ORG_ID, owner, {
          plan: OrganizationPlanCode.Enterprise,
          interval: BillingInterval.Monthly,
        }),
      ).rejects.toMatchObject({ code: 'subscription_exists' });
      expect(stripe.subscriptions.list).toHaveBeenCalledWith(expect.objectContaining({ customer: 'cus_1', status: 'all' }));
      expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
    });

    it('calls Stripe outside the lock: two transactions, the session stored by the second', async () => {
      const stripe = mockStripe();
      const { tx, state, dataSource } = mockDataSource(() => organization({ stripeCustomerId: 'cus_1' }));
      const insideAtCall: boolean[] = [];
      for (const call of [stripe.checkout.sessions.create, stripe.subscriptions.list, stripe.prices.list]) {
        const original = call.getMockImplementation();
        call.mockImplementation(async (...args: any[]) => {
          insideAtCall.push(state.inTransaction);
          return original(...args);
        });
      }
      await new BillingService(stripe as any, dataSource).checkout(ORG_ID, owner, {
        plan: OrganizationPlanCode.Enterprise,
        interval: BillingInterval.Monthly,
      });
      expect(dataSource.manager.transaction).toHaveBeenCalledTimes(2);
      // The session was made between the two: the first transaction wrote nothing
      expect(tx.update).toHaveBeenCalledTimes(1);
      expect(stripe.checkout.sessions.create.mock.invocationCallOrder[0]).toBeLessThan(tx.update.mock.invocationCallOrder[0]);
      // No Stripe call while a transaction (the organization's lock) is open
      expect(insideAtCall.length).toBeGreaterThanOrEqual(2);
      expect(insideAtCall.every(inside => !inside)).toBe(true);
    });

    it('expires the session it made when storing it fails, and answers the error', async () => {
      const stripe = mockStripe();
      const { tx, dataSource } = mockDataSource(() => organization({ stripeCustomerId: 'cus_1' }));
      tx.update.mockRejectedValue(new Error('connection lost'));
      await expect(
        new BillingService(stripe as any, dataSource).checkout(ORG_ID, owner, {
          plan: OrganizationPlanCode.Enterprise,
          interval: BillingInterval.Monthly,
        }),
      ).rejects.toThrow('connection lost');
      expect(stripe.checkout.sessions.expire).toHaveBeenCalledWith('cs_test_1');
    });

    it('hands out no session for an organization closed meanwhile', async () => {
      const stripe = mockStripe();
      let reads = 0;
      const { tx, dataSource } = mockDataSource(() =>
        organization({ stripeCustomerId: 'cus_1', status: reads++ === 0 ? OrganizationStatus.Active : OrganizationStatus.Deleted }),
      );
      await expect(
        new BillingService(stripe as any, dataSource).checkout(ORG_ID, owner, {
          plan: OrganizationPlanCode.Enterprise,
          interval: BillingInterval.Monthly,
        }),
      ).rejects.toMatchObject({ code: 'checkout_busy' });
      expect(stripe.checkout.sessions.expire).toHaveBeenCalledWith('cs_test_1');
      expect(tx.update).not.toHaveBeenCalled();
    });

    it('expires its session and answers checkout_busy when another Checkout was stored meanwhile', async () => {
      const stripe = mockStripe();
      let reads = 0;
      const { tx, dataSource } = mockDataSource(() =>
        organization({ stripeCustomerId: 'cus_1', checkoutAttempt: reads++ === 0 ? 0 : 1, checkoutSessionId: reads > 1 ? 'cs_other' : null }),
      );
      stripe.checkout.sessions.retrieve.mockResolvedValue({ id: 'cs_test_1', status: 'expired' });
      await expect(
        new BillingService(stripe as any, dataSource).checkout(ORG_ID, owner, {
          plan: OrganizationPlanCode.Enterprise,
          interval: BillingInterval.Monthly,
        }),
      ).rejects.toMatchObject({ code: 'checkout_busy' });
      expect(stripe.checkout.sessions.expire).toHaveBeenCalledWith('cs_test_1');
      expect(tx.update).not.toHaveBeenCalled();
    });

    it('hands out the session a parallel click for the same order stored', async () => {
      const stripe = mockStripe();
      let reads = 0;
      const { tx, dataSource } = mockDataSource(() =>
        organization({ stripeCustomerId: 'cus_1', checkoutAttempt: reads++ === 0 ? 0 : 1, checkoutSessionId: reads > 1 ? 'cs_test_1' : null }),
      );
      const result = await new BillingService(stripe as any, dataSource).checkout(ORG_ID, owner, {
        plan: OrganizationPlanCode.Enterprise,
        interval: BillingInterval.Monthly,
      });
      expect(result).toEqual({ url: 'https://checkout.stripe.test/1' });
      expect(stripe.checkout.sessions.expire).not.toHaveBeenCalled();
      expect(tx.update).not.toHaveBeenCalled();
    });

    it('is off without a key, or outside SaaS mode', async () => {
      const { dataSource } = mockDataSource(() => organization());
      await expect(
        new BillingService(null, dataSource).checkout(ORG_ID, owner, { plan: OrganizationPlanCode.Enterprise, interval: BillingInterval.Monthly }),
      ).rejects.toMatchObject({ code: 'billing_disabled' });
      config.saasEnabled = false;
      await expect(
        new BillingService(mockStripe() as any, dataSource).checkout(ORG_ID, owner, {
          plan: OrganizationPlanCode.Enterprise,
          interval: BillingInterval.Monthly,
        }),
      ).rejects.toMatchObject({ code: 'billing_disabled' });
    });

    it('decides under the lock with the role and status of now: a former owner or a suspended organization asks Stripe nothing', async () => {
      for (const [row, role, code] of [
        [organization(), 'admin', undefined],
        [organization({ status: OrganizationStatus.Suspended }), 'owner', 'organization_suspended'],
      ] as const) {
        const stripe = mockStripe();
        const { dataSource } = mockDataSource(
          () => row,
          () => role,
        );
        const refused = new BillingService(stripe as any, dataSource).checkout(ORG_ID, owner, ORDER);
        await expect(refused).rejects.toMatchObject(code ? { code } : { status: 403 });
        expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
        expect(stripe.prices.list).not.toHaveBeenCalled();
      }
    });

    it('refuses a Checkout while a subscription lives before it reads the prices, even with a price missing', async () => {
      const stripe = mockStripe();
      stripe.prices.list.mockResolvedValue({ data: [] });
      const { dataSource } = mockDataSource(() =>
        organization({ stripeCustomerId: 'cus_1', stripeSubscriptionId: 'sub_1', billingStatus: 'past_due' }),
      );
      await expect(new BillingService(stripe as any, dataSource).checkout(ORG_ID, owner, ORDER)).rejects.toMatchObject({
        code: 'subscription_exists',
      });
      expect(stripe.prices.list).not.toHaveBeenCalled();
    });

    it('opens a new session when Stripe replays one an earlier failed attempt expired', async () => {
      const stripe = mockStripe();
      stripe.checkout.sessions.create
        .mockResolvedValueOnce({
          id: 'cs_replayed',
          url: 'https://checkout.stripe.test/replayed',
          status: 'open',
          expires_at: Math.floor(Date.now() / 1000) + 86400,
          lastResponse: { headers: { 'idempotent-replayed': 'true' } },
        })
        .mockResolvedValueOnce({ id: 'cs_fresh', url: 'https://checkout.stripe.test/fresh', expires_at: Math.floor(Date.now() / 1000) + 86400 });
      stripe.checkout.sessions.retrieve.mockResolvedValue({ id: 'cs_replayed', status: 'expired' });
      const { tx, dataSource } = mockDataSource(() => organization({ stripeCustomerId: 'cus_1' }));
      expect(await new BillingService(stripe as any, dataSource).checkout(ORG_ID, owner, ORDER)).toEqual({
        url: 'https://checkout.stripe.test/fresh',
      });
      const [first, second] = stripe.checkout.sessions.create.mock.calls.map(call => call[1].idempotencyKey);
      expect(second).not.toBe(first);
      expect(second.startsWith(first)).toBe(true);
      expect(tx.update).toHaveBeenCalledWith(Organization, { id: ORG_ID }, expect.objectContaining({ checkoutSessionId: 'cs_fresh' }));
    });

    it('keeps a session a parallel request stored when its own store fails', async () => {
      const stripe = mockStripe();
      const { tx, dataSource } = mockDataSource(() => organization({ stripeCustomerId: 'cus_1' }));
      tx.update.mockRejectedValue(new Error('deadlock detected'));
      // The parallel request for the same order (same key, same session) stored it and handed its page out
      dataSource.manager.findOne.mockResolvedValue({ id: ORG_ID, checkoutSessionId: 'cs_test_1' });
      await expect(new BillingService(stripe as any, dataSource).checkout(ORG_ID, owner, ORDER)).rejects.toThrow('deadlock detected');
      expect(stripe.checkout.sessions.expire).not.toHaveBeenCalled();
    });

    it('holds no transaction open while Stripe makes the session', async () => {
      const stripe = mockStripe();
      let answer: (session: object) => void;
      stripe.checkout.sessions.create.mockImplementation(() => new Promise(resolve => (answer = resolve)));
      const { dataSource } = mockDataSource(() => organization({ stripeCustomerId: 'cus_1' }));
      const pending = new BillingService(stripe as any, dataSource).checkout(ORG_ID, owner, ORDER);
      for (let turn = 0; turn < 20 && !answer; turn++) {
        await new Promise(resolve => setImmediate(resolve));
      }
      // Stripe has not answered: the decision's transaction is over, and the store's has not begun
      expect(dataSource.manager.transaction).toHaveBeenCalledTimes(1);
      answer({ id: 'cs_test_1', url: 'https://checkout.stripe.test/1', expires_at: Math.floor(Date.now() / 1000) + 86400 });
      expect(await pending).toEqual({ url: 'https://checkout.stripe.test/1' });
      expect(dataSource.manager.transaction).toHaveBeenCalledTimes(2);
    });
  });

  describe('changes of the subscription', () => {
    it('brings what Stripe holds after the change to the order, once: a seat item another change added goes', async () => {
      const stripe = mockStripe();
      const enterprise = { id: 'si_plan', price: price('ever_traduora_cloud_enterprise_monthly'), quantity: 1, current_period_end: 1_900_000_000 };
      const seat = { id: 'si_seat', price: price('seat_ever_traduora_cloud_small_business_monthly'), quantity: 1, current_period_end: 1_900_000_000 };
      // Read before a parallel change added a seat: Small Business, no seat item
      stripe.subscriptions.retrieve.mockResolvedValueOnce(
        subscription({ items: { data: [{ ...enterprise, price: price('ever_traduora_cloud_small_business_monthly') }] } }),
      );
      stripe.subscriptions.retrieve.mockResolvedValue(subscription({ items: { data: [enterprise] } }));
      stripe.subscriptions.update
        .mockResolvedValueOnce(subscription({ items: { data: [enterprise, seat] } }))
        .mockResolvedValueOnce(subscription({ items: { data: [enterprise] } }));
      const { dataSource } = mockDataSource(() =>
        organization({ stripeCustomerId: 'cus_1', stripeSubscriptionId: 'sub_1', billingStatus: 'active' }),
      );
      const result = await new BillingService(stripe as any, dataSource).changeSubscription(ORG_ID, owner, ORDER);
      expect(result).toEqual({ pending: false });
      expect(stripe.subscriptions.update).toHaveBeenCalledTimes(2);
      expect(stripe.subscriptions.update.mock.calls[1][1].items).toEqual([{ id: 'si_seat', deleted: true }]);
    });

    it('refuses a former owner under the lock, before Stripe', async () => {
      const stripe = mockStripe();
      const { dataSource } = mockDataSource(
        () => organization({ stripeCustomerId: 'cus_1', stripeSubscriptionId: 'sub_1', billingStatus: 'active' }),
        () => 'admin',
      );
      await expect(new BillingService(stripe as any, dataSource).changeSubscription(ORG_ID, owner, ORDER)).rejects.toMatchObject({ status: 403 });
      expect(stripe.subscriptions.retrieve).not.toHaveBeenCalled();
      expect(stripe.subscriptions.update).not.toHaveBeenCalled();
    });
  });

  describe('the webhook', () => {
    const signed = (body: object, secret = SECRET) => {
      const payload = JSON.stringify(body);
      return { payload: Buffer.from(payload), signature: Stripe.webhooks.generateTestHeaderString({ payload, secret }) };
    };
    const event = (type: string, object: object, livemode = false) => ({
      id: 'evt_1',
      object: 'event',
      type,
      livemode,
      created: 1_800_000_000,
      data: { object },
    });

    it('refuses a missing body or signature, and a wrong one', async () => {
      const { dataSource } = mockDataSource(() => organization());
      const service = new BillingService(mockStripe() as any, dataSource);
      const { payload, signature } = signed(event('customer.subscription.updated', { id: 'sub_1', customer: 'cus_1' }));
      await expect(service.handleWebhook(payload, undefined)).rejects.toMatchObject({ status: 400 });
      await expect(service.handleWebhook(undefined, signature)).rejects.toMatchObject({ status: 400 });
      const other = signed(event('customer.subscription.updated', { id: 'sub_1', customer: 'cus_1' }), 'whsec_other');
      await expect(service.handleWebhook(other.payload, other.signature)).rejects.toMatchObject({ status: 400 });
      expect(dataSource.manager.transaction).not.toHaveBeenCalled();
    });

    it('ignores events of the other mode, other types and customers of no organization, writing nothing', async () => {
      const stripe = mockStripe();
      const { dataSource } = mockDataSource(() => organization());
      const service = new BillingService(stripe as any, dataSource);
      const live = signed(event('customer.subscription.updated', { id: 'sub_1', customer: 'cus_1' }, true));
      expect(await service.handleWebhook(live.payload, live.signature)).toBe('other_mode');
      const other = signed(event('product.updated', { id: 'prod_1' }));
      expect(await service.handleWebhook(other.payload, other.signature)).toBe('ignored_type');
      const foreign = signed(event('customer.subscription.updated', { id: 'sub_1', customer: 'cus_gauzy' }));
      expect(await service.handleWebhook(foreign.payload, foreign.signature)).toBe('foreign_customer');
      const notUuid = signed(
        event('checkout.session.completed', { id: 'cs_1', mode: 'subscription', client_reference_id: 'tenant-7', customer: 'cus_gauzy' }),
      );
      expect(await service.handleWebhook(notUuid.payload, notUuid.signature)).toBe('foreign_customer');
      expect(dataSource.manager.exists).not.toHaveBeenCalled();
      expect(dataSource.manager.transaction).not.toHaveBeenCalled();
      expect(stripe.subscriptions.retrieve).not.toHaveBeenCalled();
    });

    it('applies a subscription of its customer read again from Stripe, and records the event with it', async () => {
      const stripe = mockStripe();
      stripe.subscriptions.retrieve.mockResolvedValue(subscription({ status: 'trialing', trial_end: 1_850_000_000 }));
      const { tx, dataSource } = mockDataSource(() => organization({ stripeCustomerId: 'cus_1' }));
      dataSource.manager.findOne.mockResolvedValue({ id: ORG_ID });
      const service = new BillingService(stripe as any, dataSource);
      const { payload, signature } = signed(event('customer.subscription.created', { id: 'sub_1', customer: 'cus_1' }));

      expect(await service.handleWebhook(payload, signature)).toBe('applied');
      expect(stripe.subscriptions.retrieve).toHaveBeenCalledWith('sub_1', {}, { timeout: 5000, maxNetworkRetries: 0 });
      expect(tx.update).toHaveBeenCalledWith(
        Organization,
        { id: ORG_ID },
        expect.objectContaining({ planCode: 'small_business', billingStatus: 'trialing', extraSeats: 3, stripeSubscriptionId: 'sub_1' }),
      );
      expect(tx.insert).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: 'evt_1', organizationId: ORG_ID, outcome: 'applied' }));
    });

    it('changes nothing for an event recorded already', async () => {
      const stripe = mockStripe();
      const { tx, dataSource } = mockDataSource(() => organization({ stripeCustomerId: 'cus_1' }));
      dataSource.manager.findOne.mockResolvedValue({ id: ORG_ID });
      tx.exists.mockResolvedValue(true);
      const { payload, signature } = signed(event('customer.subscription.updated', { id: 'sub_1', customer: 'cus_1' }));
      expect(await new BillingService(stripe as any, dataSource).handleWebhook(payload, signature)).toBe('duplicate');
      expect(stripe.subscriptions.retrieve).not.toHaveBeenCalled();
      expect(tx.update).not.toHaveBeenCalled();
      expect(tx.insert).not.toHaveBeenCalled();
    });

    it('treats a primary key clash of two deliveries as the duplicate it is', async () => {
      const stripe = mockStripe();
      stripe.subscriptions.retrieve.mockResolvedValue(subscription());
      const { tx, dataSource } = mockDataSource(() => organization({ stripeCustomerId: 'cus_1' }));
      dataSource.manager.findOne.mockResolvedValue({ id: ORG_ID });
      tx.insert.mockRejectedValue(Object.assign(new Error('duplicate key'), { code: '23505' }));
      // The other delivery's row, there once it committed
      dataSource.manager.exists.mockResolvedValue(true);
      const { payload, signature } = signed(event('customer.subscription.updated', { id: 'sub_1', customer: 'cus_1' }));
      expect(await new BillingService(stripe as any, dataSource).handleWebhook(payload, signature)).toBe('duplicate');
    });

    it('answers an error for any other unique key failing, so Stripe sends the event again', async () => {
      const stripe = mockStripe();
      stripe.subscriptions.retrieve.mockResolvedValue(subscription());
      const { tx, dataSource } = mockDataSource(() => organization({ stripeCustomerId: 'cus_1' }));
      dataSource.manager.findOne.mockResolvedValue({ id: ORG_ID });
      tx.update.mockRejectedValue(Object.assign(new Error('duplicate key value violates "UQ_organization_stripe_customer_id"'), { code: '23505' }));
      const { payload, signature } = signed(event('customer.subscription.updated', { id: 'sub_1', customer: 'cus_1' }));
      await expect(new BillingService(stripe as any, dataSource).handleWebhook(payload, signature)).rejects.toMatchObject({ code: '23505' });
    });

    it("ends a deleted organization's own live subscription without a refund, and refunds one paid after the deletion", async () => {
      const deleted = organization({
        status: OrganizationStatus.Deleted,
        stripeCustomerId: 'cus_1',
        stripeSubscriptionId: 'sub_1',
        billingStatus: 'active',
      });
      for (const [id, refunded] of [
        ['sub_1', false],
        ['sub_late', true],
      ] as const) {
        const stripe = mockStripe();
        stripe.subscriptions.retrieve.mockResolvedValue(subscription({ id, status: 'active' }));
        stripe.invoices.list.mockResolvedValue({ data: [{ id: 'in_1', amount_paid: 4900, currency: 'usd' }] });
        stripe.invoicePayments.list.mockResolvedValue({ data: [{ id: 'inpay_1', amount_paid: 4900, payment: { payment_intent: 'pi_1' } }] });
        const { dataSource } = mockDataSource(() => deleted);
        dataSource.manager.findOne.mockResolvedValue({ id: ORG_ID });
        const { payload, signature } = signed(
          event('invoice.paid', { id: 'in_1', customer: 'cus_1', parent: { subscription_details: { subscription: id } } }),
        );
        expect(await new BillingService(stripe as any, dataSource).handleWebhook(payload, signature)).toBe('closed_organization');
        expect(stripe.subscriptions.cancel).toHaveBeenCalledTimes(1);
        expect(stripe.subscriptions.cancel.mock.calls[0][0]).toBe(id);
        expect(stripe.refunds.create).toHaveBeenCalledTimes(refunded ? 1 : 0);
        if (!refunded) {
          // The same call and key as the deletion's own cancellation
          expect(stripe.subscriptions.cancel.mock.calls[0][1]).toEqual({ prorate: false, invoice_now: false });
          expect(stripe.subscriptions.cancel.mock.calls[0][2]).toMatchObject({ idempotencyKey: 'traduora-cancel-sub_1' });
        }
      }
    });

    it('finishes the refund of a second subscription it canceled, also once the first one has ended', async () => {
      const comment = 'Traduora: canceled at once, the organization has another subscription or was closed';
      // The first subscription still runs, has ended, or is not known here
      for (const first of [
        { stripeSubscriptionId: 'sub_1', billingStatus: 'active' },
        { stripeSubscriptionId: 'sub_1', billingStatus: 'canceled' },
        {},
      ]) {
        const stripe = mockStripe();
        stripe.subscriptions.retrieve.mockResolvedValue(
          subscription({ id: 'sub_2', status: 'canceled', cancellation_details: { comment, feedback: null, reason: 'cancellation_requested' } }),
        );
        stripe.invoices.list.mockResolvedValue({ data: [{ id: 'in_2', amount_paid: 4900, currency: 'usd' }] });
        stripe.invoicePayments.list.mockResolvedValue({ data: [{ id: 'inpay_2', amount_paid: 4900, payment: { payment_intent: 'pi_2' } }] });
        const { tx, dataSource } = mockDataSource(() => organization({ stripeCustomerId: 'cus_1', ...first }));
        dataSource.manager.findOne.mockResolvedValue({ id: ORG_ID });
        const { payload, signature } = signed(event('customer.subscription.created', { id: 'sub_2', customer: 'cus_1' }));

        expect(await new BillingService(stripe as any, dataSource).handleWebhook(payload, signature)).toBe('second_subscription_canceled');
        expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
        expect(stripe.refunds.create).toHaveBeenCalledTimes(1);
        // The first subscription's state stays: nothing of the second one is written to the organization
        expect(tx.update).not.toHaveBeenCalled();
      }
    });

    it('records a failed refund of the backstop for the operators, and never refunds again', async () => {
      const stripe = mockStripe();
      const { tx, dataSource } = mockDataSource(() => organization({ stripeCustomerId: 'cus_1' }));
      dataSource.manager.exists.mockResolvedValue(true);
      const failed = signed(
        event('refund.failed', {
          id: 're_1',
          object: 'refund',
          status: 'failed',
          failure_reason: 'expired_or_canceled_card',
          metadata: { organizationId: ORG_ID, invoicePayment: 'inpay_1' },
        }),
      );
      expect(await new BillingService(stripe as any, dataSource).handleWebhook(failed.payload, failed.signature)).toBe('refund_failed');
      expect(tx.insert).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ outcome: 'refund_failed', detail: 're_1 failed: expired_or_canceled_card' }),
      );
      expect(stripe.refunds.create).not.toHaveBeenCalled();
      // Another product's refund is not recorded
      const foreign = signed(event('refund.failed', { id: 're_2', object: 'refund', status: 'failed', metadata: {} }));
      expect(await new BillingService(stripe as any, dataSource).handleWebhook(foreign.payload, foreign.signature)).toBe('foreign_customer');
    });

    it('reads the subscription of an invoice of this API version, and of an older one', () => {
      expect(invoiceSubscriptionId({ parent: { subscription_details: { subscription: 'sub_new' } } } as any)).toBe('sub_new');
      expect(invoiceSubscriptionId({ parent: null, subscription: 'sub_old' } as any)).toBe('sub_old');
      expect(invoiceSubscriptionId({ parent: null, subscription: { id: 'sub_obj' } } as any)).toBe('sub_obj');
      expect(invoiceSubscriptionId({ parent: null } as any)).toBeNull();
    });
  });

  describe("cancelForDeletion (P6's BILLING_CANCELLATION)", () => {
    /** The `deleted` tombstone the deletion hands over, with P4's billing columns as they were */
    const tombstone = (overrides: Partial<Organization> = {}) =>
      organization({
        status: OrganizationStatus.Deleted,
        stripeCustomerId: 'cus_1',
        stripeSubscriptionId: 'sub_1',
        billingStatus: 'active',
        ...overrides,
      });

    it('cancels the live subscription at once, without proration, from the row read again under the lock', async () => {
      const stripe = mockStripe();
      stripe.subscriptions.cancel.mockResolvedValue(subscription({ status: 'canceled' }));
      stripe.subscriptions.retrieve.mockResolvedValue(subscription({ status: 'canceled' }));
      const { tx, dataSource } = mockDataSource(() => tombstone());
      await new BillingService(stripe as any, dataSource).cancelForDeletion(tombstone());
      expect(stripe.subscriptions.cancel).toHaveBeenCalledWith(
        'sub_1',
        { prorate: false, invoice_now: false },
        { idempotencyKey: 'traduora-cancel-sub_1' },
      );
      // The state is written as the webhook would: Starter, canceled
      expect(tx.update).toHaveBeenCalledWith(
        Organization,
        { id: ORG_ID },
        expect.objectContaining({ billingStatus: 'canceled', planCode: 'starter' }),
      );
    });

    it('asks Stripe nothing when there is nothing to cancel: never subscribed, or canceled already (a retry)', async () => {
      for (const row of [tombstone({ stripeSubscriptionId: null, billingStatus: null }), tombstone({ billingStatus: 'canceled' })]) {
        const stripe = mockStripe();
        const { dataSource } = mockDataSource(() => row);
        await expect(new BillingService(stripe as any, dataSource).cancelForDeletion(row)).resolves.toBeUndefined();
        expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
      }
    });

    it('fails while Stripe does, so the outbox keeps it for the operators', async () => {
      const stripe = mockStripe();
      stripe.subscriptions.cancel.mockRejectedValue(new Error('An error occurred with our connection to Stripe.'));
      stripe.subscriptions.retrieve.mockResolvedValue(subscription({ status: 'active' }));
      const { dataSource } = mockDataSource(() => tombstone());
      await expect(new BillingService(stripe as any, dataSource).cancelForDeletion(tombstone())).rejects.toThrow('connection to Stripe');
    });

    it('fails without billing for an organization that still holds a live subscription, and passes for one without', async () => {
      const { dataSource } = mockDataSource(() => tombstone());
      const off = new BillingService(null, dataSource);
      await expect(off.cancelForDeletion(tombstone())).rejects.toThrow('the live subscription could not be canceled');
      await expect(off.cancelForDeletion(tombstone({ stripeSubscriptionId: null, billingStatus: null }))).resolves.toBeUndefined();
      expect(dataSource.manager.transaction).not.toHaveBeenCalled();
    });
  });

  describe('refundLatestPayment', () => {
    it('refunds every paid payment of the invoice, page after page, and keeps a pending refund as pending', async () => {
      const stripe = mockStripe();
      stripe.invoices.list.mockResolvedValue({ data: [{ id: 'in_1', amount_paid: 9800, currency: 'usd' }] });
      stripe.invoicePayments.list
        .mockResolvedValueOnce({ data: [{ id: 'inpay_1', amount_paid: 4900, payment: { payment_intent: 'pi_1' } }], has_more: true })
        .mockResolvedValueOnce({ data: [{ id: 'inpay_2', amount_paid: 4900, payment: { charge: 'ch_2' } }], has_more: false });
      stripe.refunds.create.mockResolvedValueOnce({ id: 're_1', status: 'succeeded' }).mockResolvedValueOnce({ id: 're_2', status: 'pending' });
      const detail = await refundLatestPayment(stripe as any, 'sub_1', {}, ORG_ID);
      expect(stripe.invoicePayments.list.mock.calls[1][0]).toMatchObject({ invoice: 'in_1', starting_after: 'inpay_1' });
      expect(stripe.refunds.create).toHaveBeenCalledTimes(2);
      expect(stripe.refunds.create.mock.calls[0][0].metadata).toEqual({ subscription: 'sub_1', invoicePayment: 'inpay_1', organizationId: ORG_ID });
      expect(detail).toBe('refunded in_1 (9800 usd): re_1 re_2 (pending)');
    });
  });

  describe('raisesTheBillOf', () => {
    const priced = (lookupKey: string, amount: number, interval: 'month' | 'year' = 'month') =>
      ({ id: `price_${lookupKey}`, lookup_key: lookupKey, unit_amount: amount, recurring: { interval } }) as unknown as Stripe.Price;
    const sbMonthly = priced('ever_traduora_cloud_small_business_monthly', 4900);
    const seatMonthly = priced('seat_ever_traduora_cloud_small_business_monthly', 500);
    const entMonthly = priced('ever_traduora_cloud_enterprise_monthly', 49900);
    const holding = (...items: Array<[Stripe.Price, number]>) =>
      subscription({ items: { data: items.map(([itemPrice, quantity], index) => ({ id: `si_${index}`, price: itemPrice, quantity })) } });

    it('compares the bills: Enterprise to Small Business with 100 seats is a raise ($549 against $499)', () => {
      expect(
        raisesTheBillOf(
          holding([entMonthly, 1]),
          { plan: sbMonthly, seat: seatMonthly, extraSeats: 100 },
          { plan: OrganizationPlanCode.SmallBusiness, interval: BillingInterval.Monthly, extraSeats: 100 },
        ),
      ).toBe(true);
      expect(
        raisesTheBillOf(
          holding([entMonthly, 1]),
          { plan: sbMonthly, seat: seatMonthly, extraSeats: 2 },
          { plan: OrganizationPlanCode.SmallBusiness, interval: BillingInterval.Monthly, extraSeats: 2 },
        ),
      ).toBe(false);
      expect(
        raisesTheBillOf(
          holding([sbMonthly, 1], [seatMonthly, 120]),
          { plan: entMonthly, seat: null, extraSeats: 0 },
          { plan: OrganizationPlanCode.Enterprise, interval: BillingInterval.Monthly, extraSeats: 0 },
        ),
      ).toBe(false);
    });

    it('takes monthly to yearly as a raise always, and falls back to the plan rule without amounts', () => {
      const sbAnnual = priced('ever_traduora_cloud_small_business_annual', 40800, 'year');
      expect(
        raisesTheBillOf(
          holding([sbMonthly, 1]),
          { plan: sbAnnual, seat: null, extraSeats: 0 },
          { plan: OrganizationPlanCode.SmallBusiness, interval: BillingInterval.Annual, extraSeats: 0 },
        ),
      ).toBe(true);
      expect(
        raisesTheBillOf(
          subscription(),
          { plan: price('ever_traduora_cloud_enterprise_monthly'), seat: null, extraSeats: 0 },
          {
            plan: OrganizationPlanCode.Enterprise,
            interval: BillingInterval.Monthly,
            extraSeats: 0,
          },
        ),
      ).toBe(true);
    });
  });

  describe('idempotency keys', () => {
    const prices = { plan: price('ever_traduora_cloud_small_business_monthly'), seat: price('seat_ever_traduora_cloud_small_business_monthly') };
    const order = { plan: OrganizationPlanCode.SmallBusiness, interval: BillingInterval.Monthly, extraSeats: 2 };
    const keyOf = (slug: string, trialDays: number) =>
      idempotencyKey('checkout', ORG_ID, 1, checkoutSessionParams({ id: ORG_ID, slug }, 'cus_1', prices, order, trialDays, true));

    it('are the same for the same request, and differ with any parameter (the slug, the trial days)', () => {
      expect(keyOf('acme', 90)).toBe(keyOf('acme', 90));
      expect(keyOf('acme-gmbh', 90)).not.toBe(keyOf('acme', 90));
      expect(keyOf('acme', 0)).not.toBe(keyOf('acme', 90));
      expect(idempotencyKey('customer', ORG_ID, 0, { name: 'Acme', email: 'a@x.test' })).not.toBe(
        idempotencyKey('customer', ORG_ID, 0, { name: 'Acme', email: 'b@x.test' }),
      );
      expect(keyOf('acme', 90)).toMatch(new RegExp(`^traduora-checkout-${ORG_ID}-1-[0-9a-f]{16}$`));
    });
  });

  describe('subscriptionState', () => {
    const at = new Date('2026-11-28T10:00:00Z');
    const bought = { planCode: OrganizationPlanCode.SmallBusiness, interval: BillingInterval.Monthly, extraSeats: 3 };

    it('gives the plan while the subscription lives, with its seats and period end', () => {
      expect(subscriptionState(organization(), subscription(), bought, at)).toMatchObject({
        planCode: 'small_business',
        billingStatus: 'active',
        billingInterval: 'monthly',
        extraSeats: 3,
        currentPeriodEnd: new Date(1_900_000_000 * 1000),
        pastDueSince: null,
        checkoutSessionId: null,
      });
    });

    it('keeps a trial end once set, so a trial is given once', () => {
      const earlier = new Date('2026-05-01T00:00:00Z');
      expect(subscriptionState(organization({ trialEndsAt: earlier }), subscription(), bought, at).trialEndsAt).toEqual(earlier);
      expect(subscriptionState(organization(), subscription({ trial_end: 1_850_000_000 }), bought, at).trialEndsAt).toEqual(
        new Date(1_850_000_000 * 1000),
      );
    });

    it('dates the past due from the current delinquency when Stripe tells it, over any event and any stored date', () => {
      const delinquent = new Date('2026-11-27T09:00:00Z');
      const pastDue = organization({ billingStatus: 'past_due', pastDueSince: new Date('2026-10-01T00:00:00Z') });
      expect(subscriptionState(pastDue, subscription({ status: 'past_due' }), bought, at, delinquent).pastDueSince).toEqual(delinquent);
    });

    it('starts the past due at the event, and keeps its first date', () => {
      expect(subscriptionState(organization(), subscription({ status: 'past_due' }), bought, at).pastDueSince).toEqual(at);
      const since = new Date('2026-11-20T00:00:00Z');
      const pastDue = organization({ billingStatus: 'past_due', pastDueSince: since });
      expect(subscriptionState(pastDue, subscription({ status: 'past_due' }), bought, at).pastDueSince).toEqual(since);
      expect(subscriptionState(pastDue, subscription({ status: 'active' }), bought, at).pastDueSince).toBeNull();
    });

    it('falls back to Starter without extra seats once it ended', () => {
      for (const status of ['canceled', 'incomplete_expired']) {
        expect(subscriptionState(organization(), subscription({ status }), bought, at)).toMatchObject({ planCode: 'starter', extraSeats: 0 });
      }
    });

    it('keeps the plan a paused or not yet paid subscription buys, while Starter limits apply (effectivePlan)', () => {
      for (const status of ['incomplete', 'paused']) {
        const state = subscriptionState(organization(), subscription({ status }), bought, at);
        expect(state).toMatchObject({ planCode: 'small_business', extraSeats: 3, billingStatus: status });
        expect(effectivePlan({ ...state, planCode: state.planCode } as any, 14, at).plan.code).toBe('starter');
      }
    });
  });

  describe('subscriptionChanges', () => {
    const prices = (planKey: string, seats: number, seatKey: string | null = 'seat_ever_traduora_cloud_small_business_monthly') => ({
      plan: price(planKey),
      seat: seatKey ? price(seatKey) : null,
      extraSeats: seats,
    });

    it('changes only what differs', () => {
      expect(subscriptionChanges(subscription(), prices('ever_traduora_cloud_small_business_monthly', 3))).toEqual([]);
      expect(subscriptionChanges(subscription(), prices('ever_traduora_cloud_small_business_monthly', 8))).toEqual([
        { id: 'si_seat', price: 'price_seat_ever_traduora_cloud_small_business_monthly', quantity: 8 },
      ]);
    });

    it('swaps the plan price, and drops the seats for a plan that sells none', () => {
      expect(subscriptionChanges(subscription(), prices('ever_traduora_cloud_enterprise_monthly', 0, null))).toEqual([
        { id: 'si_plan', price: 'price_ever_traduora_cloud_enterprise_monthly', quantity: 1 },
        { id: 'si_seat', deleted: true },
      ]);
    });

    it('moves both items to the other interval together', () => {
      expect(
        subscriptionChanges(subscription(), prices('ever_traduora_cloud_small_business_annual', 3, 'seat_ever_traduora_cloud_small_business_annual')),
      ).toEqual([
        { id: 'si_plan', price: 'price_ever_traduora_cloud_small_business_annual', quantity: 1 },
        { id: 'si_seat', price: 'price_seat_ever_traduora_cloud_small_business_annual', quantity: 3 },
      ]);
    });

    it('adds the seat price when there was none', () => {
      const planOnly = subscription({ items: { data: [subscription().items.data[0]] } });
      expect(subscriptionChanges(planOnly, prices('ever_traduora_cloud_small_business_monthly', 2))).toEqual([
        { price: 'price_seat_ever_traduora_cloud_small_business_monthly', quantity: 2 },
      ]);
    });

    it('leaves one plan item, for the plan ordered, when a subscription holds several', () => {
      const two = subscription({
        items: {
          data: [
            { id: 'si_sb', price: price('ever_traduora_cloud_small_business_monthly'), quantity: 1 },
            { id: 'si_ent', price: price('ever_traduora_cloud_enterprise_monthly'), quantity: 1 },
            { id: 'si_other', price: price('ever_gauzy_cloud_enterprise_monthly'), quantity: 1 },
          ],
        },
      });
      // It reads as Enterprise; a Small Business order keeps the Small Business item and drops the Enterprise one
      expect(subscriptionChanges(two, prices('ever_traduora_cloud_small_business_monthly', 0))).toEqual([{ id: 'si_ent', deleted: true }]);
      expect(subscriptionChanges(two, prices('ever_traduora_cloud_enterprise_monthly', 0, null))).toEqual([{ id: 'si_sb', deleted: true }]);
    });

    it('refuses a subscription without a Traduora plan price', () => {
      const other = subscription({ items: { data: [{ id: 'si_x', price: price('ever_gauzy_cloud_enterprise_monthly'), quantity: 1 }] } });
      expect(() => subscriptionChanges(other, prices('ever_traduora_cloud_small_business_monthly', 0))).toThrow();
    });
  });
});

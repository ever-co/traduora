import { NotFoundException } from '@nestjs/common';
import { join } from 'path';
import { DataSource, DataSourceOptions } from 'typeorm';
import { FakeEverPlatform } from '../../test/fake-ever-platform';
import { config } from '../config';
import { EverConnectAudit } from '../entity/ever-connect-audit.entity';
import { EverConnectConnection } from '../entity/ever-connect-connection.entity';
import { EverConnectIntegration } from '../entity/ever-connect-integration.entity';
import { EverConnectOrgLink, unlinkedOrgLink } from '../entity/ever-connect-org-link.entity';
import { EverInstance } from '../entity/ever-instance.entity';
import { Organization } from '../entity/organization.entity';
import { User } from '../entity/user.entity';
import { EverPlatformException } from '../errors';
import { EverInstanceService } from '../ever-instance/ever-instance.service';
import { EverInstanceSettings } from '../ever-instance/ever-instance.settings';
import { createOrganizationWithOwner } from '../services/organization/organization-membership';
import { SnakeNamingStrategy } from '../utils/snake-naming-strategy';
import { EverConnectAuditService } from './ever-connect-audit.service';
import { EverConnectOrgLinksEnabledGuard } from './ever-connect-org-links.controller';
import { EverConnectOrgLinksService, linkIdempotencyKey, ORG_LINK_CLAIM_STALE_MS } from './ever-connect-org-links.service';
import { selfFromAnswer, TenantLinkAnswer } from './ever-connect-platform.client';
import { EverConnectSchedulerService } from './ever-connect-scheduler.service';
import { CONNECTION_ID, EverConnectService } from './ever-connect.service';
import { EverConnectSettings } from './ever-connect.settings';

const SETTINGS: EverConnectSettings = {
  apiUrl: 'http://127.0.0.1:8080',
  installSource: 'self-hosted',
  version: '0.25.0',
  connectCode: null,
  integrationsDeny: [],
  feedMode: 'interval',
  issuer: null,
  rootKeysFile: null,
  statsLoaded: false,
  orgLinksEnabled: true,
};

const INSTANCE_SETTINGS: EverInstanceSettings = { installSource: 'self-hosted', adminEmails: [], secret: 'unit-test-secret-of-this-installation' };

/** The Registry id and the installation's own link the fake platform answers to the redeem. */
const REGISTRY_ID = '01JMQCKINSTANCE0000000000A';
const OWN_LINK = '01JMQCKLINK000000000000000';
/** The Ever organizations of the fake's two link codes. */
const ACME = '01JMQCK0RG000000000000000B';
const GLOBEX = '01JMQCK0RG000000000000000C';

/** The service with only the settings it reads to decide whether its routes answer. */
const withSwitch = (orgLinksEnabled: boolean | undefined) =>
  new EverConnectOrgLinksService(null, { ...SETTINGS, orgLinksEnabled } as EverConnectSettings, null, null);

describe('EverConnectOrgLinksEnabledGuard', () => {
  it('lets the organization link routes answer only with TR_EVER_CONNECT_ORG_LINKS_ENABLED=true', () => {
    expect(() => new EverConnectOrgLinksEnabledGuard(withSwitch(undefined)).canActivate()).toThrow(NotFoundException);
    expect(() => new EverConnectOrgLinksEnabledGuard(withSwitch(false)).canActivate()).toThrow(NotFoundException);
    expect(new EverConnectOrgLinksEnabledGuard(withSwitch(true)).canActivate()).toBe(true);
  });
});

describe('linkIdempotencyKey', () => {
  it('is one key per connection, organization and code, and never carries the code', () => {
    const key = linkIdempotencyKey(REGISTRY_ID, 'org-1', 'EVL-TEST-0000-0001');
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(key).not.toContain('EVL');
    expect(linkIdempotencyKey(REGISTRY_ID, 'org-1', 'EVL-TEST-0000-0001')).toBe(key);
    expect(linkIdempotencyKey(REGISTRY_ID, 'org-2', 'EVL-TEST-0000-0001')).not.toBe(key);
    expect(linkIdempotencyKey('01JMQCKINSTANCE0000000000B', 'org-1', 'EVL-TEST-0000-0001')).not.toBe(key);
  });
});

// Runs the real migrations on an in-memory SQLite database: they follow TR_DB_TYPE, so only when it is SQLite (the
// default); the e2e suite covers the other databases
const describeOnSqlite = config.db.default.type === 'better-sqlite3' ? describe : describe.skip;

describeOnSqlite('EverConnectOrgLinksService', () => {
  let dataSource: DataSource;
  let platform: FakeEverPlatform;
  let owner: User;
  let organization: Organization;
  let other: Organization;

  const build = (settings: Partial<EverConnectSettings> = {}) => {
    const all = { ...SETTINGS, ...settings };
    const instance = new EverInstanceService(dataSource.getRepository(EverInstance), INSTANCE_SETTINGS);
    const audit = new EverConnectAuditService(dataSource.getRepository(EverConnectAudit));
    const connect = new EverConnectService(
      dataSource.getRepository(EverConnectConnection),
      dataSource.getRepository(EverConnectIntegration),
      all,
      INSTANCE_SETTINGS,
      platform.factory,
      instance,
      audit,
    );
    const orgLinks = new EverConnectOrgLinksService(dataSource.getRepository(EverConnectOrgLink), all, connect, audit);
    const scheduler = new EverConnectSchedulerService(
      dataSource.getRepository(EverConnectConnection),
      all,
      connect,
      false,
      undefined,
      undefined,
      undefined,
      orgLinks,
    );
    return { connect, orgLinks, scheduler, audit };
  };

  /**
   * A connected installation; the calls of the connect itself are forgotten. Ever Platform links organizations one by one
   * only on an installation that is not linked as a whole: its own link (`*`, made by the connect) is gone, unless
   * `wholeLink` keeps it.
   */
  const connected = async (settings: Partial<EverConnectSettings> = {}, { wholeLink = false } = {}) => {
    const built = build(settings);
    await built.connect.connect('EVC-TEST-0000-0001', 'Our translations', 'user:operator');
    if (!wholeLink) {
      platform.linkState = 'unlinked';
      await built.connect.refreshSelf();
    }
    platform.calls.length = 0;
    return built;
  };

  /** The answer a call is refused with: its status and code. */
  const refusal = async (call: Promise<unknown>) => {
    try {
      await call;
    } catch (error) {
      if (error instanceof EverPlatformException) {
        return { status: error.getStatus(), code: error.code };
      }
      throw error;
    }
    throw new Error('the call was not refused');
  };

  const row = (organizationId = organization.id) => dataSource.getRepository(EverConnectOrgLink).findOne({ where: { organizationId } });
  const auditActions = async () => (await dataSource.getRepository(EverConnectAudit).find({ order: { seq: 'ASC' } })).map(entry => entry.action);
  const linkCalls = () => platform.calls.filter(call => call.name === 'createTenantLink');

  /** Runs `meanwhile` once Ever Platform answered the next redemption, before the link is stored here (once only). */
  const whileRedeeming = async (connect: EverConnectService, meanwhile: (answer: TenantLinkAnswer) => Promise<unknown>) => {
    const live = await connect.liveClient();
    const create = live.client.createTenantLink.bind(live.client);
    live.client.createTenantLink = async (input, idempotencyKey) => {
      live.client.createTenantLink = create;
      const answer = await create(input, idempotencyKey);
      await meanwhile(answer);
      return answer;
    };
  };

  beforeEach(async () => {
    dataSource = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      foreignKeys: true,
      entities: [join(__dirname, '../entity/*.entity.ts')],
      migrations: [join(__dirname, '../migrations/*.ts')],
      namingStrategy: new SnakeNamingStrategy(),
      logging: false,
    } as DataSourceOptions);
    await dataSource.initialize();
    await dataSource.runMigrations();
    platform = new FakeEverPlatform();
    const users = dataSource.getRepository(User);
    owner = await users.save(users.create({ name: 'Owner', email: 'owner@example.test', encryptedPassword: Buffer.from('x') }));
    organization = (await createOrganizationWithOwner(dataSource.manager, { name: 'Acme Translations', ownerId: owner.id })).organization;
    other = (await createOrganizationWithOwner(dataSource.manager, { name: 'Globex Translations', ownerId: owner.id })).organization;
  });

  afterEach(async () => {
    await dataSource.destroy();
  });

  it('shows no link and calls nothing before the installation is connected', async () => {
    const { orgLinks } = build();
    expect(await orgLinks.view(organization.id)).toEqual({ connected: false, connectionStatus: 'not_connected', link: null });
    expect(await refusal(orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1'))).toEqual({ status: 409, code: 'not_connected' });
    expect(platform.calls).toEqual([]);
    expect(await row()).toBeNull();
  });

  it('refuses what is not a link code before any call', async () => {
    const { orgLinks } = await connected();
    for (const code of ['EVC-TEST-0000-0001', 'nope', '', undefined, 42]) {
      expect(await refusal(orgLinks.link(organization.id, code, 'user:u1'))).toEqual({ status: 400, code: 'code_invalid' });
    }
    expect(platform.calls).toEqual([]);
  });

  it('waits for the approval of the installation before linking', async () => {
    platform.redeemStatus = 'pending_approval';
    const { orgLinks } = await connected({}, { wholeLink: true });
    expect((await orgLinks.view(organization.id)).connectionStatus).toBe('pending_approval');
    expect(await refusal(orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1'))).toEqual({
      status: 409,
      code: 'connection_pending_approval',
    });
    expect(linkCalls()).toEqual([]);
  });

  it('redeems the code with the organization id only, and keeps the link with ids only', async () => {
    const { orgLinks } = await connected();
    const view = await orgLinks.link(organization.id, ' evl-test 0000 0001 ', `user:${owner.id}`);

    expect(linkCalls()).toHaveLength(1);
    const [input, idempotencyKey] = linkCalls()[0].args as [Record<string, unknown>, string];
    // No name, no member, no e-mail: the code and the organization id
    expect(input).toEqual({ code: 'EVL-TEST-0000-0001', productTenantId: organization.id });
    expect(idempotencyKey).toBe(linkIdempotencyKey(REGISTRY_ID, organization.id, 'EVL-TEST-0000-0001'));
    expect(view).toEqual({
      connected: true,
      connectionStatus: 'active',
      link: { state: 'active', everOrgId: ACME, everOrgHandle: 'acme', linkedAt: expect.any(Number) },
    });

    const stored = await row();
    expect(stored).toMatchObject({
      state: 'active',
      everOrgId: ACME,
      registryInstanceId: REGISTRY_ID,
      linkedBy: `user:${owner.id}`,
      claimToken: null,
    });
    expect(JSON.stringify(stored)).not.toMatch(/EVL|owner@example/);
    expect(await auditActions()).toContain('org_link.create');
    const entry = (await dataSource.getRepository(EverConnectAudit).find()).find(audit => audit.action === 'org_link.create');
    expect(entry.detail).toBe(`organization=${organization.id} link=${stored.tenantLinkId}`);
    // The other organization is not linked by it
    expect((await orgLinks.view(other.id)).link).toBeNull();
  });

  it('refuses a second link of the same organization before any call', async () => {
    const { orgLinks } = await connected();
    await orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1');
    platform.calls.length = 0;
    expect(await refusal(orgLinks.link(organization.id, 'EVL-TEST-0000-0002', 'user:u1'))).toEqual({ status: 409, code: 'already_linked' });
    expect(linkCalls()).toEqual([]);
  });

  it('links two organizations of one installation to two Ever organizations', async () => {
    const { orgLinks } = await connected();
    await orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1');
    await orgLinks.link(other.id, 'EVL-TEST-0000-0002', 'user:u1');
    expect((await orgLinks.view(organization.id)).link.everOrgId).toBe(ACME);
    expect((await orgLinks.view(other.id)).link.everOrgId).toBe(GLOBEX);
    expect(Object.keys(platform.tenantLinks)).toHaveLength(2);
  });

  it("never takes an organization's link for the installation's own: state, documents and persons", async () => {
    const { orgLinks, connect } = await connected();
    await orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1');
    await orgLinks.link(other.id, 'EVL-TEST-0000-0002', 'user:u1');
    // Ever Platform lists both organizations' links (before the installation's own, which is gone)
    await connect.refreshSelf();
    await connect.refreshEntitlements();
    const status = await connect.status();
    expect(status.linkId).toBe(OWN_LINK);
    expect(status.linkState).toBe('unlinked');
    // Only the installation's document is read: no organization's link document stands for the installation
    expect(platform.calls.filter(call => call.name === 'entitlement').map(call => call.args[0])).toEqual([null]);
    // The installation's own link is its `*` link, wherever Ever Platform lists it; without one it has none
    const orgLink = (id: string, tenant: string) => ({ id, state: 'active', product_tenant_id: tenant });
    const both = [orgLink('L-A', organization.id), orgLink('L-B', other.id)];
    expect(selfFromAnswer({ instance: { status: 'active' }, tenant_links: both }).link).toBeNull();
    expect(selfFromAnswer({ instance: { status: 'active' }, tenant_links: [...both, orgLink('L-ALL', '*')] }).link).toMatchObject({ id: 'L-ALL' });
    expect(selfFromAnswer({ instance: { status: 'active' }, tenant_links: [...both, orgLink('L-ALL', '*')] }).links).toHaveLength(3);
  });

  it('refuses a link while the installation is linked as a whole, and the code stays usable', async () => {
    const { orgLinks, connect } = await connected({}, { wholeLink: true });
    expect(await refusal(orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1'))).toEqual({ status: 409, code: 'installation_linked' });
    expect(await row()).toMatchObject({ state: 'unlinked', tenantLinkId: null });
    // The operator removed the whole-installation link in app.ever.co
    platform.linkState = 'unlinked';
    await connect.refreshSelf();
    expect((await orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1')).link.state).toBe('active');
  });

  it("answers Ever Platform's refusals with their code and leaves the organization free to try again", async () => {
    const { orgLinks } = await connected();
    expect(await refusal(orgLinks.link(organization.id, 'EVL-TEST-9999-9999', 'user:u1'))).toEqual({ status: 422, code: 'code_invalid' });
    platform.linkProblem = { status: 422, code: 'product_mismatch' };
    expect(await refusal(orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1'))).toEqual({ status: 422, code: 'product_mismatch' });
    platform.linkProblem = { status: 409, code: 'already_linked' };
    expect(await refusal(orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1'))).toEqual({ status: 409, code: 'linked_elsewhere' });
    // An installation whose organizations Ever Platform does not link one by one (it operates it, or provisioned on it)
    platform.linkProblem = { status: 409, code: 'tenant_links_not_allowed' };
    expect(await refusal(orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1'))).toEqual({ status: 409, code: 'org_links_refused' });
    // The organization's id refused as a tenant
    platform.linkProblem = { status: 422, code: 'validation_failed' };
    expect(await refusal(orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1'))).toEqual({ status: 422, code: 'tenant_refused' });
    platform.linkProblem = { status: 429, code: 'rate_limited' };
    expect(await refusal(orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1'))).toEqual({ status: 429, code: 'rate_limited' });
    platform.linkProblem = { status: 404, code: 'not_found' };
    expect(await refusal(orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1'))).toEqual({ status: 409, code: 'link_codes_unavailable' });
    platform.unreachable = true;
    expect(await refusal(orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1'))).toEqual({ status: 502, code: 'platform_unavailable' });
    platform.unreachable = false;
    // Nothing was kept from any of them, and the next code links
    expect(await row()).toMatchObject({ state: 'unlinked', claimToken: null, tenantLinkId: null });
    expect((await orgLinks.view(organization.id)).link).toBeNull();
    expect((await orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1')).link.state).toBe('active');
  });

  it('ends the connection when Ever Platform revoked its credential', async () => {
    const { orgLinks, connect } = await connected();
    platform.revoked = true;
    expect(await refusal(orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1'))).toEqual({ status: 409, code: 'not_connected' });
    expect((await connect.status()).status).toBe('revoked');
    expect((await orgLinks.view(organization.id)).link).toBeNull();
  });

  it('records the removal asked for when Ever Platform answers it with a revocation', async () => {
    const { orgLinks, connect } = await connected();
    await orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1');
    const linkId = (await row()).tenantLinkId;
    platform.revoked = true;
    expect((await orgLinks.unlink(organization.id, 'user:u2')).link).toBeNull();
    expect((await connect.status()).status).toBe('revoked');
    expect(await row()).toMatchObject({ state: 'unlinked', tenantLinkId: null });
    const entry = (await dataSource.getRepository(EverConnectAudit).find()).find(audit => audit.action === 'org_link.remove');
    expect(entry).toMatchObject({ actorRef: 'user:u2', detail: `organization=${organization.id} link=${linkId} remote=revoked` });
  });

  describe('an Ever Platform that links Ever Traduora only as a whole installation', () => {
    it("stores nothing and leaves the installation's own link alone", async () => {
      platform.wholeInstallationLinks = true;
      const { orgLinks, connect } = await connected({}, { wholeLink: true });
      expect(await refusal(orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1'))).toEqual({ status: 409, code: 'org_links_unsupported' });
      expect(platform.names()).not.toContain('removeTenantLink');
      expect((await orgLinks.view(organization.id)).link).toBeNull();
      expect(await row()).toMatchObject({ state: 'unlinked', tenantLinkId: null });
      expect((await connect.status()).linkId).toBe(OWN_LINK);
      const entry = (await dataSource.getRepository(EverConnectAudit).find()).find(audit => audit.action === 'org_link.refused');
      expect(entry.detail).toBe(`organization=${organization.id} reason=whole_installation link=kept`);
    });

    it('never removes the link of another tenant that Ever Platform answered', async () => {
      const { orgLinks, connect } = await connected();
      // An answer with the link of a project of this installation, not of the organization
      await whileRedeeming(connect, async answer => {
        answer.productTenantId = 'a-project-of-this-installation';
      });
      expect(await refusal(orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1'))).toEqual({ status: 409, code: 'org_links_unsupported' });
      expect(platform.names()).not.toContain('removeTenantLink');
      expect(Object.keys(platform.tenantLinks)).toHaveLength(1);
      expect(await row()).toMatchObject({ state: 'unlinked', tenantLinkId: null });
      const entry = (await dataSource.getRepository(EverConnectAudit).find()).find(audit => audit.action === 'org_link.refused');
      expect(entry.detail).toBe(`organization=${organization.id} reason=other_tenant link=kept`);
    });

    it('removes a whole-installation link the redemption made', async () => {
      platform.wholeInstallationLinks = true;
      const { orgLinks } = await connected();
      // The installation's own link was removed in app.ever.co: the code makes a new whole-installation link
      platform.linkState = 'unlinked';
      expect(await refusal(orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1'))).toEqual({ status: 409, code: 'org_links_unsupported' });
      expect(linkCalls()).toHaveLength(1);
      expect(platform.names()).toContain('removeTenantLink');
      expect(platform.tenantLinks).toEqual({});
      expect((await orgLinks.view(organization.id)).link).toBeNull();
    });
  });

  describe('a redemption in progress', () => {
    const holdRow = (updatedAt: number) =>
      dataSource
        .getRepository(EverConnectOrgLink)
        .insert({ organizationId: organization.id, state: 'linking', claimToken: 'another-request', updatedAt });

    it('keeps another one from starting', async () => {
      const { orgLinks } = await connected();
      await holdRow(Date.now());
      expect((await orgLinks.view(organization.id)).link).toEqual({ state: 'linking', everOrgId: null, everOrgHandle: null, linkedAt: null });
      expect(await refusal(orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1'))).toEqual({ status: 409, code: 'link_in_progress' });
      expect(linkCalls()).toEqual([]);
    });

    it('is taken over once it was interrupted', async () => {
      const { orgLinks } = await connected();
      await holdRow(Date.now() - ORG_LINK_CLAIM_STALE_MS - 1000);
      expect((await orgLinks.view(organization.id)).link).toBeNull();
      expect((await orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1')).link.state).toBe('active');
    });

    it('stores its link itself when the redemption that took over ended without one', async () => {
      const { orgLinks, connect } = await connected();
      // The other redemption took the claim over and ended without a link
      await whileRedeeming(connect, () =>
        dataSource
          .getRepository(EverConnectOrgLink)
          .update({ organizationId: organization.id }, { state: 'unlinked', claimToken: null, updatedAt: Date.now() }),
      );
      expect((await orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1')).link).toMatchObject({ state: 'active', everOrgId: ACME });
      // The link Ever Platform made is the one stored here: nothing removed
      expect(platform.names()).not.toContain('removeTenantLink');
      expect(Object.keys(platform.tenantLinks)).toEqual([(await row()).tenantLinkId]);
      expect(await auditActions()).toContain('org_link.create');
    });

    it('leaves the link to another redemption still in progress, which may store it', async () => {
      const { orgLinks, connect } = await connected();
      let made: TenantLinkAnswer;
      await whileRedeeming(connect, answer => {
        made = answer;
        return dataSource
          .getRepository(EverConnectOrgLink)
          .update({ organizationId: organization.id }, { claimToken: 'another-request', updatedAt: Date.now() });
      });
      expect(await refusal(orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1'))).toEqual({ status: 409, code: 'link_in_progress' });
      // Nothing removed while the other one may still store this link
      expect(platform.names()).not.toContain('removeTenantLink');
      const entry = (await dataSource.getRepository(EverConnectAudit).find()).find(audit => audit.action === 'org_link.refused');
      expect(entry.detail).toBe(`organization=${organization.id} reason=claim_lost link=left`);
      // The other one (Ever Platform answers it the same link) stores it: both sides have it
      await dataSource
        .getRepository(EverConnectOrgLink)
        .update(
          { organizationId: organization.id, claimToken: 'another-request' },
          { state: 'active', claimToken: null, tenantLinkId: made.id, everOrgId: made.orgId, registryInstanceId: REGISTRY_ID, updatedAt: Date.now() },
        );
      expect((await orgLinks.view(organization.id)).link).toMatchObject({ state: 'active', everOrgId: ACME });
      expect(Object.keys(platform.tenantLinks)).toEqual([made.id]);
    });

    it('gets the link it left back when the redemption in progress then fails', async () => {
      const { orgLinks, connect } = await connected();
      let made: TenantLinkAnswer;
      await whileRedeeming(connect, answer => {
        made = answer;
        return dataSource
          .getRepository(EverConnectOrgLink)
          .update({ organizationId: organization.id }, { claimToken: 'another-request', updatedAt: Date.now() });
      });
      expect(await refusal(orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1'))).toEqual({ status: 409, code: 'link_in_progress' });
      // The other redemption fails and gives the row back: Ever Platform still has the link, this installation does not
      await dataSource
        .getRepository(EverConnectOrgLink)
        .update({ organizationId: organization.id, claimToken: 'another-request' }, { state: 'unlinked', claimToken: null, updatedAt: Date.now() });
      expect((await orgLinks.view(organization.id)).link).toBeNull();
      // A redemption with a fresh code of the same Ever organization gets that link from Ever Platform and stores it
      expect((await orgLinks.link(organization.id, 'EVL-TEST-0000-0003', 'user:u1')).link).toMatchObject({ state: 'active', everOrgId: ACME });
      const keys = linkCalls().map(call => call.args[1]);
      expect(keys).toHaveLength(2);
      expect(keys[1]).not.toBe(keys[0]);
      expect((await row()).tenantLinkId).toBe(made.id);
      expect(Object.keys(platform.tenantLinks)).toEqual([made.id]);
    });

    it('answers the link another redemption stored meanwhile', async () => {
      const { orgLinks, connect } = await connected();
      await whileRedeeming(connect, answer =>
        dataSource.getRepository(EverConnectOrgLink).update(
          { organizationId: organization.id },
          {
            state: 'active',
            claimToken: null,
            tenantLinkId: answer.id,
            everOrgId: answer.orgId,
            registryInstanceId: REGISTRY_ID,
            updatedAt: Date.now(),
          },
        ),
      );
      expect((await orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1')).link).toMatchObject({ state: 'active', everOrgId: ACME });
      expect(platform.names()).not.toContain('removeTenantLink');
    });

    it('admits no redemption once the connection it started with ended', async () => {
      const { orgLinks, connect } = await connected();
      const live = await connect.liveClient();
      await connect.disconnect('user:operator');
      platform.calls.length = 0;
      // The connection as another API process read it, just before the disconnect
      jest.spyOn(connect, 'liveClient').mockResolvedValueOnce(live);
      expect(await refusal(orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1'))).toEqual({ status: 409, code: 'not_connected' });
      expect(linkCalls()).toEqual([]);
      expect(await row()).toBeNull();
    });

    it('ends with a disconnect made meanwhile', async () => {
      const { orgLinks, connect } = await connected();
      await whileRedeeming(connect, () => connect.disconnect('user:operator'));
      expect(await refusal(orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1'))).toEqual({ status: 409, code: 'not_connected' });
      expect(await row()).toMatchObject({ state: 'unlinked', tenantLinkId: null });
    });

    it('ends with a disconnect made while the link was stored', async () => {
      const { orgLinks, connect } = await connected();
      const read = connect.read.bind(connect);
      // The connection as it is read once the link is stored: another API process disconnected it
      jest
        .spyOn(connect, 'read')
        .mockImplementationOnce(read)
        .mockImplementationOnce(async () => ({ ...(await read()), status: 'disconnected' }));
      expect(await refusal(orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1'))).toEqual({ status: 409, code: 'not_connected' });
      expect(await row()).toMatchObject({ state: 'unlinked', tenantLinkId: null });
    });

    it('answers not_connected when a disconnect lands between the second claim and the second store', async () => {
      const { orgLinks, connect } = await connected();
      await whileRedeeming(connect, () =>
        dataSource
          .getRepository(EverConnectOrgLink)
          .update({ organizationId: organization.id }, { state: 'unlinked', claimToken: null, updatedAt: Date.now() }),
      );
      const repo = dataSource.getRepository(EverConnectOrgLink);
      const update = repo.update.bind(repo);
      let stores = 0;
      const spy = jest.spyOn(repo, 'update').mockImplementation(async (criteria, partialEntity) => {
        if (typeof criteria === 'object' && criteria !== null && 'claimToken' in criteria && ++stores === 2) {
          await connect.disconnect('user:operator');
        }
        return update(criteria, partialEntity);
      });
      try {
        expect(await refusal(orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1'))).toEqual({ status: 409, code: 'not_connected' });
      } finally {
        spy.mockRestore();
      }
      expect(await row()).toMatchObject({ state: 'unlinked', tenantLinkId: null });
    });

    it('ends a link Ever Platform removed before it was stored here', async () => {
      const { orgLinks, connect } = await connected();
      await whileRedeeming(connect, async answer => {
        // Removed in app.ever.co at once: its tenant link event is handled while the redemption still holds the row
        delete platform.tenantLinks[answer.id];
        const self = await connect.refreshSelf();
        await orgLinks.sync(self.links, self.registryInstanceId, self.readAt);
      });
      expect(await refusal(orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1'))).toEqual({ status: 409, code: 'link_removed' });
      expect(await row()).toMatchObject({ state: 'unlinked', tenantLinkId: null });
      expect((await orgLinks.view(organization.id)).link).toBeNull();
      expect((await auditActions()).filter(action => action.startsWith('org_link.'))).toEqual(['org_link.create', 'org_link.state']);
    });

    it('shows a link Ever Platform suspended before it was stored here as suspended', async () => {
      const { orgLinks, connect } = await connected();
      await whileRedeeming(connect, async answer => {
        platform.tenantLinks[answer.id].state = 'suspended';
      });
      expect((await orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1')).link).toMatchObject({ state: 'suspended', everOrgId: ACME });
    });

    it('ends a link Ever Platform suspended and then removed before the read after the store', async () => {
      const { orgLinks, connect, audit } = await connected();
      const record = audit.record.bind(audit);
      jest.spyOn(audit, 'record').mockImplementation(async (action: string, actorRef: string, detail?: string | null) => {
        await record(action, actorRef, detail);
        if (action !== 'org_link.create') return;
        // Once stored, suspended in app.ever.co (its tenant link event is handled here), then removed there
        const [id] = Object.keys(platform.tenantLinks);
        platform.tenantLinks[id].state = 'suspended';
        await new Promise(resolve => setTimeout(resolve, 2));
        const self = await connect.refreshSelf();
        await orgLinks.sync(self.links, self.registryInstanceId, self.readAt);
        expect(await row()).toMatchObject({ state: 'suspended' });
        delete platform.tenantLinks[id];
      });
      expect(await refusal(orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1'))).toEqual({ status: 409, code: 'link_removed' });
      expect(await row()).toMatchObject({ state: 'unlinked', tenantLinkId: null });
    });

    it('ends a link Ever Platform removed even when an older tenant link event is handled during the read after the store', async () => {
      const { orgLinks, connect } = await connected();
      const live = await connect.liveClient();
      const self = live.client.self.bind(live.client);
      live.client.self = async () => {
        live.client.self = self;
        // Removed in app.ever.co: the list no longer has it
        const [id] = Object.keys(platform.tenantLinks);
        delete platform.tenantLinks[id];
        const answer = await self();
        // Meanwhile an older tenant link event (its suspension) is handled here
        await new Promise(resolve => setTimeout(resolve, 2));
        await orgLinks.sync([{ id, state: 'suspended', productTenantId: organization.id }], REGISTRY_ID, Date.now());
        expect(await row()).toMatchObject({ state: 'suspended' });
        return answer;
      };
      expect(await refusal(orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1'))).toEqual({ status: 409, code: 'link_removed' });
      expect(await row()).toMatchObject({ state: 'unlinked', tenantLinkId: null });
    });

    it('ends the connection and the link when Ever Platform answers the read after the store with a revoked credential', async () => {
      const { orgLinks, connect } = await connected();
      await whileRedeeming(connect, async () => {
        // Revoked in app.ever.co once the link was made: the next call answers 401 credential_revoked
        platform.revoked = true;
      });
      expect(await refusal(orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1'))).toEqual({ status: 409, code: 'not_connected' });
      expect(await row()).toMatchObject({ state: 'unlinked', tenantLinkId: null, claimToken: null });
      expect((await connect.read()).status).toBe('revoked');
    });

    for (const ended of ['revoked', 'disconnected']) {
      it(`ends the connection and the link when Ever Platform ${ended} the connection before the read after the store`, async () => {
        const { orgLinks, connect } = await connected();
        await whileRedeeming(connect, async () => {
          // Ended in app.ever.co once the link was made, before Traduora reads its links
          platform.instanceStatus = ended;
        });
        expect(await refusal(orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1'))).toEqual({ status: 409, code: 'not_connected' });
        expect(await row()).toMatchObject({ state: 'unlinked', tenantLinkId: null, claimToken: null });
        expect((await connect.read()).status).toBe(ended);
        expect((await orgLinks.view(organization.id)).link).toBeNull();
        expect(await auditActions()).toContain(`instance.${ended}`);
      });
    }

    it('ends the link a stalled redemption stores after an unlink here removed it', async () => {
      const { orgLinks, connect } = await connected();
      await whileRedeeming(connect, async answer => {
        // Stalled past the claim's 2 minutes: another redemption stored the same link, and an admin unlinked it
        delete platform.tenantLinks[answer.id];
        await dataSource.getRepository(EverConnectOrgLink).update({ organizationId: organization.id }, unlinkedOrgLink(Date.now()));
      });
      expect(await refusal(orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1'))).toEqual({ status: 409, code: 'link_removed' });
      expect(await row()).toMatchObject({ state: 'unlinked', tenantLinkId: null });
    });

    it('keeps the link as stored when Ever Platform cannot be asked afterwards', async () => {
      const { orgLinks, connect } = await connected();
      const live = await connect.liveClient();
      const self = live.client.self.bind(live.client);
      live.client.self = async () => {
        live.client.self = self;
        throw new Error('connect ECONNREFUSED');
      };
      expect((await orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1')).link).toMatchObject({ state: 'active', everOrgId: ACME });
    });

    it('catches a removal up on the 6-hour round when the read after the store failed', async () => {
      const { orgLinks, connect, scheduler } = await connected();
      const live = await connect.liveClient();
      await whileRedeeming(connect, async answer => {
        // Removed in app.ever.co: its tenant link event is handled before the store, and the read after the store fails
        delete platform.tenantLinks[answer.id];
        const listed = await connect.refreshSelf();
        await orgLinks.sync(listed.links, listed.registryInstanceId, listed.readAt);
        const self = live.client.self.bind(live.client);
        live.client.self = async () => {
          live.client.self = self;
          throw new Error('connect ECONNREFUSED');
        };
      });
      expect((await orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1')).link).toMatchObject({ state: 'active', everOrgId: ACME });
      // Hours later, the scheduler's round is due
      await dataSource.getRepository(EverConnectOrgLink).update({ organizationId: organization.id }, { updatedAt: Date.now() - 60000 });
      await dataSource.getRepository(EverConnectConnection).update({ id: CONNECTION_ID }, { nextEntitlementAt: 0 });
      await scheduler.tick();
      expect(await row()).toMatchObject({ state: 'unlinked', tenantLinkId: null });
    });

    it('asks Ever Platform nothing on the round while no organization is linked', async () => {
      const { orgLinks } = await connected();
      await orgLinks.reconcile();
      expect(platform.calls).toEqual([]);
    });

    it('never ends the connection that replaced the one a delayed disconnect started with', async () => {
      const { orgLinks, connect } = await connected();
      await orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1');
      const live = await connect.liveClient();
      const disconnect = live.client.disconnect.bind(live.client);
      live.client.disconnect = async (...args: Parameters<typeof disconnect>) => {
        live.client.disconnect = disconnect;
        await disconnect(...args);
        // Meanwhile another request disconnected, and the operator connected again (another key), and the organization
        // is linked under the new connection
        await dataSource.getRepository(EverConnectConnection).update({ id: CONNECTION_ID }, { kid: 'KID-OF-THE-NEW-CONNECTION' });
      };
      await connect.disconnect('user:operator');
      expect(await connect.read()).toMatchObject({ status: 'active', kid: 'KID-OF-THE-NEW-CONNECTION' });
      expect(await row()).toMatchObject({ state: 'active', everOrgId: ACME });
      const entry = (await dataSource.getRepository(EverConnectAudit).find()).find(audit => audit.action === 'instance.disconnect');
      expect(entry.detail).toBe('remote=done local=superseded');
    });
  });

  it('does not count a link of an earlier connection, and replaces it', async () => {
    const { orgLinks } = await connected();
    await dataSource.getRepository(EverConnectOrgLink).insert({
      organizationId: organization.id,
      state: 'active',
      tenantLinkId: 'OLDLINK',
      everOrgId: GLOBEX,
      registryInstanceId: 'EARLIER-CONNECTION',
      updatedAt: Date.now(),
    });
    expect((await orgLinks.view(organization.id)).link).toBeNull();
    expect((await orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1')).link.everOrgId).toBe(ACME);
  });

  describe('unlink', () => {
    it('tells Ever Platform first, then ends the link here; the organization can link again', async () => {
      const { orgLinks } = await connected();
      await orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1');
      const linkId = (await row()).tenantLinkId;
      platform.calls.length = 0;

      const view = await orgLinks.unlink(organization.id, 'user:u2');
      expect(platform.calls).toEqual([{ name: 'removeTenantLink', args: [linkId] }]);
      expect(view.link).toBeNull();
      expect(await row()).toMatchObject({ state: 'unlinked', tenantLinkId: null, everOrgId: null, registryInstanceId: null });
      expect(platform.tenantLinks).toEqual({});
      const entry = (await dataSource.getRepository(EverConnectAudit).find()).find(audit => audit.action === 'org_link.remove');
      expect(entry).toMatchObject({ actorRef: 'user:u2', detail: `organization=${organization.id} link=${linkId} remote=done` });

      expect((await orgLinks.link(organization.id, 'EVL-TEST-0000-0002', 'user:u1')).link.everOrgId).toBe(GLOBEX);
    });

    it('keeps the link when Ever Platform cannot be reached', async () => {
      const { orgLinks } = await connected();
      await orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1');
      platform.unreachable = true;
      expect(await refusal(orgLinks.unlink(organization.id, 'user:u1'))).toEqual({ status: 502, code: 'platform_unavailable' });
      platform.unreachable = false;
      expect((await orgLinks.view(organization.id)).link.state).toBe('active');
    });

    it('ends a link Ever Platform no longer has', async () => {
      const { orgLinks } = await connected();
      await orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1');
      platform.tenantLinks = {};
      expect((await orgLinks.unlink(organization.id, 'user:u1')).link).toBeNull();
      const entry = (await dataSource.getRepository(EverConnectAudit).find()).find(audit => audit.action === 'org_link.remove');
      expect(entry.detail).toMatch(/remote=gone$/);
    });

    it('keeps the link when the Ever Platform address of this server cannot be used', async () => {
      const { orgLinks } = await connected();
      await orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1');
      platform.calls.length = 0;
      // The same database after a restart with an address that cannot be used
      const restarted = build({ apiUrl: null }).orgLinks;
      expect(await refusal(restarted.unlink(organization.id, 'user:u1'))).toEqual({ status: 409, code: 'no_destination' });
      expect(platform.calls).toEqual([]);
      expect((await orgLinks.view(organization.id)).link.state).toBe('active');
    });

    it('keeps returning no_destination for an unchanged pending_approval connection without an API URL', async () => {
      const { orgLinks } = await connected();
      await orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1');
      await dataSource.getRepository(EverConnectConnection).update({ id: CONNECTION_ID }, { status: 'pending_approval' });
      platform.calls.length = 0;
      const restarted = build({ apiUrl: null }).orgLinks;
      expect(await refusal(restarted.unlink(organization.id, 'user:u1'))).toEqual({ status: 409, code: 'no_destination' });
      expect(platform.calls).toEqual([]);
      expect(await row()).toMatchObject({ state: 'active' });
    });

    it('answers not_connected when a disconnect lands between the first read and liveClient()', async () => {
      const { orgLinks, connect } = await connected();
      await orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1');
      platform.calls.length = 0;
      const liveClient = connect.liveClient.bind(connect);
      jest.spyOn(connect, 'liveClient').mockImplementationOnce(async () => {
        await connect.disconnect('user:operator');
        return liveClient();
      });
      expect(await refusal(orgLinks.unlink(organization.id, 'user:u1'))).toEqual({ status: 409, code: 'not_connected' });
      expect(platform.names()).not.toContain('removeTenantLink');
      expect((await orgLinks.view(organization.id)).link).toBeNull();
    });

    it('refuses an organization that has no link', async () => {
      const { orgLinks } = await connected();
      expect(await refusal(orgLinks.unlink(organization.id, 'user:u1'))).toEqual({ status: 409, code: 'not_linked' });
      expect(platform.calls).toEqual([]);
    });
  });

  it("follows Ever Platform's state after a tenant link event of the feed", async () => {
    const { orgLinks, scheduler } = await connected();
    await orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1');
    await orgLinks.link(other.id, 'EVL-TEST-0000-0002', 'user:u1');
    const [first, second] = [(await row()).tenantLinkId, (await row(other.id)).tenantLinkId];

    // Suspended in app.ever.co, then the other one removed there
    platform.tenantLinks[first].state = 'suspended';
    delete platform.tenantLinks[second];
    platform.events = [{ id: 'evt-1', type: 'ever.registry.tenant_link.unlinked' }];
    await scheduler.readFeed(0);

    expect((await orgLinks.view(organization.id)).link.state).toBe('suspended');
    expect((await orgLinks.view(other.id)).link).toBeNull();
    expect(await row(other.id)).toMatchObject({ state: 'unlinked', tenantLinkId: null });
    const states = (await dataSource.getRepository(EverConnectAudit).find()).filter(audit => audit.action === 'org_link.state');
    expect(states.map(audit => [audit.actorRef, audit.detail]).sort()).toEqual(
      [
        ['platform', `organization=${organization.id} link=${first} state=suspended`],
        ['platform', `organization=${other.id} link=${second} state=unlinked`],
      ].sort(),
    );
  });

  it('keeps a link made after Ever Platform listed the links', async () => {
    const { orgLinks } = await connected();
    const listedAt = Date.now() - 60 * 1000;
    await orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1');
    // A list read before the link was made does not name it: that is not a removal
    await orgLinks.sync([], REGISTRY_ID, listedAt);
    expect((await orgLinks.view(organization.id)).link.state).toBe('active');
    // Nor does one asked for in the same millisecond as the link was stored
    await orgLinks.sync([], REGISTRY_ID, (await row()).updatedAt);
    expect((await orgLinks.view(organization.id)).link.state).toBe('active');
    // A list read after it does
    await orgLinks.sync([], REGISTRY_ID, (await row()).updatedAt + 1);
    expect((await orgLinks.view(organization.id)).link).toBeNull();
  });

  it('ends every link with a disconnect, and with a revocation', async () => {
    const { orgLinks, connect } = await connected();
    await orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1');
    await connect.disconnect('user:operator');
    expect(await orgLinks.view(organization.id)).toEqual({ connected: false, connectionStatus: 'disconnected', link: null });
    expect(await row()).toMatchObject({ state: 'unlinked', tenantLinkId: null });
    // A row that still names a link of the ended connection is not shown as a link
    await dataSource
      .getRepository(EverConnectOrgLink)
      .update({ organizationId: organization.id }, { state: 'active', tenantLinkId: 'LEFT-OVER', registryInstanceId: REGISTRY_ID });
    expect((await orgLinks.view(organization.id)).link).toBeNull();

    await connect.connect('EVC-TEST-0000-0001', 'Our translations', 'user:operator');
    await orgLinks.link(other.id, 'EVL-TEST-0000-0002', 'user:u1');
    await connect.endedByPlatform('revoked', 'feed');
    expect(await row(other.id)).toMatchObject({ state: 'unlinked', tenantLinkId: null });
  });

  it("goes with its organization's row", async () => {
    const { orgLinks } = await connected();
    await orgLinks.link(organization.id, 'EVL-TEST-0000-0001', 'user:u1');
    await dataSource.getRepository(Organization).delete({ id: organization.id });
    expect(await row()).toBeNull();
  });
});

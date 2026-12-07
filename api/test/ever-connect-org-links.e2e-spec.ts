// The optional modules are chosen when app.module.ts is first loaded: switch the connection on before anything imports it
process.env.TR_EVER_CONNECT_ENABLED = 'true';
// The statistics (on by default) stay off here: this suite talks to a local fake platform only
process.env.TR_EVER_STATS_ENABLED = 'false';

import { INestApplication } from '@nestjs/common';
import * as request from 'supertest';
import { Connection } from 'typeorm';
import { OrganizationRole } from '../src/domain/organization-actions';
import { EverConnectOrgLink } from '../src/entity/ever-connect-org-link.entity';
import { Organization } from '../src/entity/organization.entity';
import { EVER_CONNECT_CLIENT_FACTORY } from '../src/ever-connect/ever-connect-platform.client';
import { EVER_CONNECT_AUTOSTART } from '../src/ever-connect/ever-connect-scheduler.service';
import { EverConnectService } from '../src/ever-connect/ever-connect.service';
import { EVER_CONNECT_SETTINGS, readEverConnectSettings } from '../src/ever-connect/ever-connect.settings';
import { EVER_INSTANCE_SETTINGS } from '../src/ever-instance/ever-instance.settings';
import { createOrganizationWithOwner, ensureMember } from '../src/services/organization/organization-membership';
import { FakeEverPlatform } from './fake-ever-platform';
import './util';
import { createAndMigrateAppWith, signupTestUser, TestingUser } from './util';

const OPERATOR_EMAIL = 'operator@traduora.test';

/**
 * The app with the fake platform, the organization links switch as given, and the operator connected. Ever Platform links
 * organizations one by one only on an installation that is not linked as a whole, so the connect's own link is gone.
 */
async function connectedApp(platform: FakeEverPlatform, orgLinksEnabled: boolean) {
  const app = await createAndMigrateAppWith([
    { provide: EVER_CONNECT_AUTOSTART, useValue: false },
    { provide: EVER_CONNECT_CLIENT_FACTORY, useValue: platform.factory },
    {
      provide: EVER_CONNECT_SETTINGS,
      useValue: { ...readEverConnectSettings(), apiUrl: 'http://127.0.0.1:8080', orgLinksEnabled },
    },
    { provide: EVER_INSTANCE_SETTINGS, useValue: { installSource: 'self-hosted', adminEmails: [OPERATOR_EMAIL], secret: 'e2e-org-links-secret' } },
  ]);
  const operator = await signupTestUser(app, OPERATOR_EMAIL);
  await request(app.getHttpServer())
    .post('/api/v1/ever-connect/connect')
    .set('Authorization', `Bearer ${operator.accessToken}`)
    .send({ code: 'EVC-TEST-0000-0001', displayName: 'Traduora cloud' })
    .expect(200);
  platform.linkState = 'unlinked';
  await app.get(EverConnectService).refreshSelf();
  platform.calls.length = 0;
  return app;
}

const as = (user: TestingUser, call: request.Test) => call.set('Authorization', `Bearer ${user.accessToken}`);

describe('Ever Platform organization links, switched on (e2e)', () => {
  let app: INestApplication;
  let owner: TestingUser;
  let admin: TestingUser;
  let member: TestingUser;
  let outsider: TestingUser;
  let organization: Organization;
  const platform = new FakeEverPlatform();

  const server = () => app.getHttpServer();
  const path = () => `/api/v1/organizations/${organization.id}/ever-connect/link`;
  const linkCalls = () => platform.calls.filter(call => call.name === 'createTenantLink');

  beforeAll(async () => {
    app = await connectedApp(platform, true);
    owner = await signupTestUser(app, 'owner@traduora.test');
    admin = await signupTestUser(app, 'admin@traduora.test');
    member = await signupTestUser(app, 'member@traduora.test');
    outsider = await signupTestUser(app, 'outsider@traduora.test');
    const manager = app.get(Connection).manager;
    organization = (await createOrganizationWithOwner(manager, { name: 'Acme Translations', ownerId: owner.id })).organization;
    // In a transaction, as the app adds members: the organization's lock needs one on PostgreSQL and MySQL
    await manager.transaction(async tx => {
      await ensureMember(tx, organization.id, admin.id, OrganizationRole.Admin);
      await ensureMember(tx, organization.id, member.id, OrganizationRole.Member);
    });
  });

  afterAll(async () => {
    await app.get(Connection).close();
    await app.close();
  });

  it('answers only the owner and the admins of the organization', async () => {
    for (const user of [member, outsider]) {
      await as(user, request(server()).get(path())).expect(404);
      await as(user, request(server()).post(path()).send({ code: 'EVL-TEST-0000-0001' })).expect(404);
      await as(user, request(server()).delete(path())).expect(404);
    }
    expect(platform.calls).toEqual([]);

    const res = await as(owner, request(server()).get(path())).expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.data).toEqual({ connected: true, connectionStatus: 'active', link: null });
  });

  it('refuses what is not a link code before any call', async () => {
    const res = await as(owner, request(server()).post(path()).send({ code: 'EVC-TEST-0000-0001' })).expect(400);
    expect(res.body.error.code).toBe('code_invalid');
    expect(linkCalls()).toEqual([]);
  });

  it('links the organization with a link code, and an admin removes the link', async () => {
    const linked = await as(owner, request(server()).post(path()).send({ code: 'evl-test-0000-0001' })).expect(200);
    expect(linked.body.data.link).toMatchObject({ state: 'active', everOrgId: '01JMQCK0RG000000000000000B', everOrgHandle: 'acme' });
    // The code and the organization id only
    expect(linkCalls().map(call => call.args[0])).toEqual([{ code: 'EVL-TEST-0000-0001', productTenantId: organization.id }]);
    const stored = await app.get(Connection).getRepository(EverConnectOrgLink).findOneByOrFail({ organizationId: organization.id });
    expect(stored).toMatchObject({ state: 'active', linkedBy: `user:${owner.id}` });

    expect((await as(admin, request(server()).get(path())).expect(200)).body.data.link.state).toBe('active');
    const removed = await as(admin, request(server()).delete(path())).expect(200);
    expect(removed.body.data.link).toBeNull();
    expect(platform.tenantLinks).toEqual({});

    const again = await as(admin, request(server()).delete(path())).expect(409);
    expect(again.body.error.code).toBe('not_linked');
  });
});

describe('Ever Platform organization links, switched off (e2e)', () => {
  let app: INestApplication;
  let owner: TestingUser;
  let organization: Organization;
  const platform = new FakeEverPlatform();

  const server = () => app.getHttpServer();
  const path = () => `/api/v1/organizations/${organization.id}/ever-connect/link`;

  beforeAll(async () => {
    app = await connectedApp(platform, false);
    owner = await signupTestUser(app, 'owner-off@traduora.test');
    organization = (await createOrganizationWithOwner(app.get(Connection).manager, { name: 'Globex Translations', ownerId: owner.id })).organization;
  });

  afterAll(async () => {
    await app.get(Connection).close();
    await app.close();
  });

  it('answers 404 to everyone and calls nothing', async () => {
    await request(server()).get(path()).expect(404);
    await as(owner, request(server()).get(path())).expect(404);
    await as(owner, request(server()).post(path()).send({ code: 'EVL-TEST-0000-0001' })).expect(404);
    await as(owner, request(server()).delete(path())).expect(404);
    expect(platform.calls).toEqual([]);
    expect(await app.get(Connection).getRepository(EverConnectOrgLink).count()).toBe(0);
  });
});

import { join } from 'path';
import { DataSource, DataSourceOptions, QueryRunner } from 'typeorm';
import { config } from '../src/config';
import { EverConnectAudit } from '../src/entity/ever-connect-audit.entity';
import { EverConnectConnection } from '../src/entity/ever-connect-connection.entity';
import { EverConnectIntegration } from '../src/entity/ever-connect-integration.entity';
import { EverConnectOrgLink } from '../src/entity/ever-connect-org-link.entity';
import { EverConnectPersonLink } from '../src/entity/ever-connect-person-link.entity';
import { EverInstance } from '../src/entity/ever-instance.entity';
import { Organization } from '../src/entity/organization.entity';
import { User } from '../src/entity/user.entity';
import { EverPlatformException } from '../src/errors';
import { EverConnectAuditService } from '../src/ever-connect/ever-connect-audit.service';
import { EverConnectOrgLinksService } from '../src/ever-connect/ever-connect-org-links.service';
import { TenantLinkAnswer } from '../src/ever-connect/ever-connect-platform.client';
import { CONNECTION_ID, EverConnectService } from '../src/ever-connect/ever-connect.service';
import { EverConnectSettings } from '../src/ever-connect/ever-connect.settings';
import { EverInstanceService } from '../src/ever-instance/ever-instance.service';
import { EverInstanceSettings } from '../src/ever-instance/ever-instance.settings';
import { createOrganizationWithOwner } from '../src/services/organization/organization-membership';
import { FakeEverPlatform } from './fake-ever-platform';

/**
 * The organization link claim against a disconnect, a revocation and another claim, each in its own database session
 * (two API processes, each with its own connection pool), on the database of the run: PostgreSQL or MySQL. SQLite runs
 * one write transaction at a time, so the run on SQLite skips this suite.
 *
 * A transaction is held open just before its commit (a gate on the query runner's commit), and the suite checks that
 * the other session really waits for its locks (pg_stat_activity, information_schema.innodb_trx) before letting it go.
 */
const type = config.db.default.type;
const describeOnServerDb = type === 'postgres' || type === 'mysql' ? describe : describe.skip;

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
const INSTANCE_SETTINGS: EverInstanceSettings = { installSource: 'self-hosted', adminEmails: [], secret: 'e2e-org-link-locks-secret' };
const CODE = 'EVL-TEST-0000-0001';

/** Holds the next transaction commit (of either process) until `open()`. */
class CommitGate {
  private armed = false;
  private reach: () => void;
  private release: () => void;
  reached: Promise<void>;
  private released: Promise<void>;

  arm(): void {
    this.armed = true;
    this.reached = new Promise(resolve => (this.reach = resolve));
    this.released = new Promise(resolve => (this.release = resolve));
  }

  async beforeCommit(): Promise<void> {
    if (!this.armed) return;
    this.armed = false;
    this.reach();
    await this.released;
  }

  open(): void {
    this.release();
  }

  /** Lets a held commit go and holds none (after a test, whether it passed or not). */
  reset(): void {
    this.armed = false;
    if (this.release) this.release();
  }
}

describeOnServerDb(`Organization link claims in two sessions (${type})`, () => {
  const gate = new CommitGate();
  const dataSources: DataSource[] = [];
  /** The calls a test started, which end before its processes do. */
  const started: Promise<unknown>[] = [];
  let platform: FakeEverPlatform;
  let organization: Organization;

  const options = (): DataSourceOptions =>
    ({
      ...config.db.default,
      entities: [join(__dirname, '../src/entity/*.entity.ts')],
      migrations: [join(__dirname, '../src/migrations/*.ts')],
      logging: false,
    }) as DataSourceOptions;

  /** One API process: its own connection pool and its own services. */
  const apiProcess = async () => {
    const dataSource = new DataSource(options());
    await dataSource.initialize();
    dataSources.push(dataSource);
    const audit = new EverConnectAuditService(dataSource.getRepository(EverConnectAudit));
    const instance = new EverInstanceService(dataSource.getRepository(EverInstance), INSTANCE_SETTINGS);
    const connect = new EverConnectService(
      dataSource.getRepository(EverConnectConnection),
      dataSource.getRepository(EverConnectIntegration),
      SETTINGS,
      INSTANCE_SETTINGS,
      platform.factory,
      instance,
      audit,
    );
    const orgLinks = new EverConnectOrgLinksService(dataSource.getRepository(EverConnectOrgLink), SETTINGS, connect, audit);
    return { dataSource, connect, orgLinks };
  };

  /** A call a test started: its processes end only after it. */
  const track = <T>(call: Promise<T>): Promise<T> => {
    started.push(call.catch(() => undefined));
    return call;
  };

  /** Waits until a session of the run's database waits for a lock held by another one, while `pending` has not ended. */
  const waitsForLock = async (observer: DataSource, pending: Promise<unknown>) => {
    let ended: string | null = null;
    pending.then(
      value => (ended = `answered ${String(value)}`),
      (error: Error) => (ended = `failed: ${error.message}`),
    );
    // innodb_trx lists the waits of the whole server and names no database: the session's processlist row says which one it
    // uses, so a wait in another database of the server (another run, another suite) does not count as this one's
    const sql =
      type === 'postgres'
        ? "SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()"
        : 'SELECT COUNT(*) AS n FROM information_schema.innodb_trx t JOIN information_schema.processlist p ON p.id = t.trx_mysql_thread_id ' +
          "WHERE t.trx_state = 'LOCK WAIT' AND p.db = DATABASE()";
    // InnoDB refreshes innodb_trx only when it was not read in the last 100 ms: a faster poll would read the same rows forever
    for (let i = 0; i < 100; i++) {
      if (ended) throw new Error(`no session waited for a lock: the call ${ended}`);
      const [{ n }] = await observer.query(sql);
      if (Number(n) > 0) return;
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    throw new Error('no session waited for a lock');
  };

  /** The code a refused call answers, or `ok`. */
  const outcome = (call: Promise<unknown>): Promise<string> =>
    track(call).then(
      () => 'ok',
      error => {
        if (error instanceof EverPlatformException) return error.code;
        throw error;
      },
    );

  /** Runs `meanwhile` once Ever Platform answered the next redemption of this process, before the link is stored. */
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

  const row = (dataSource: DataSource) => dataSource.getRepository(EverConnectOrgLink).findOne({ where: { organizationId: organization.id } });
  const connection = (dataSource: DataSource) => dataSource.getRepository(EverConnectConnection).findOne({ where: { id: CONNECTION_ID } });

  beforeAll(async () => {
    const setup = new DataSource(options());
    await setup.initialize();
    await setup.dropDatabase();
    await setup.runMigrations();
    await setup.destroy();
  });

  beforeEach(async () => {
    platform = new FakeEverPlatform();
    const setup = new DataSource(options());
    await setup.initialize();
    for (const entity of [EverConnectOrgLink, EverConnectPersonLink, EverConnectAudit, EverConnectIntegration, EverConnectConnection, EverInstance]) {
      await setup.getRepository(entity).createQueryBuilder().delete().execute();
    }
    const users = setup.getRepository(User);
    const owner = await users.save(users.create({ name: 'Owner', email: `owner-${Date.now()}@example.test`, encryptedPassword: Buffer.from('x') }));
    organization = (await createOrganizationWithOwner(setup.manager, { name: `Acme ${Date.now()}`, ownerId: owner.id })).organization;
    await setup.destroy();

    // Connected, and not linked as a whole: Ever Platform then links the organizations one by one
    const a = await apiProcess();
    await a.connect.connect('EVC-TEST-0000-0001', 'Our translations', 'user:operator');
    platform.linkState = 'unlinked';
    await a.connect.refreshSelf();

    // The commits of every process pass the gate
    const runner = a.dataSource.createQueryRunner();
    const proto = Object.getPrototypeOf(runner) as QueryRunner;
    await runner.release();
    const commit = proto.commitTransaction;
    jest.spyOn(proto, 'commitTransaction').mockImplementation(async function (this: QueryRunner) {
      await gate.beforeCommit();
      return commit.call(this);
    });
  });

  afterEach(async () => {
    gate.reset();
    await Promise.all(started.splice(0));
    jest.restoreAllMocks();
    while (dataSources.length) {
      await dataSources.pop().destroy();
    }
  });

  it('disconnect first: a claim waits for the disconnect held after it ended the links, then answers not_connected', async () => {
    const a = await apiProcess();
    const b = await apiProcess();
    gate.arm();
    const disconnecting = track(b.connect.disconnect('user:operator'));
    await gate.reached;
    // The disconnect changed the connection row and ended the links, and holds its transaction open
    const linking = outcome(a.orgLinks.link(organization.id, CODE, 'user:u1'));
    await waitsForLock(a.dataSource, linking);
    gate.open();
    await disconnecting;
    expect(await linking).toBe('not_connected');
    expect(platform.names()).not.toContain('createTenantLink');
    expect((await row(a.dataSource))?.state ?? 'none').not.toBe('active');
    expect(await connection(a.dataSource)).toMatchObject({ status: 'disconnected', kid: null });
  });

  it('revocation first: a claim waits for it, then answers not_connected', async () => {
    const a = await apiProcess();
    const b = await apiProcess();
    const kid = (await connection(a.dataSource)).kid;
    gate.arm();
    const revoking = track(b.connect.endedByPlatform('revoked', 'feed', kid));
    await gate.reached;
    const linking = outcome(a.orgLinks.link(organization.id, CODE, 'user:u1'));
    await waitsForLock(a.dataSource, linking);
    gate.open();
    await revoking;
    expect(await linking).toBe('not_connected');
    expect(platform.names()).not.toContain('createTenantLink');
    expect((await row(a.dataSource))?.state ?? 'none').not.toBe('active');
  });

  it('claim first: the disconnect waits for the claim, then ends it; the redemption keeps no link', async () => {
    const a = await apiProcess();
    const b = await apiProcess();
    let disconnecting: Promise<unknown>;
    // The redemption gets Ever Platform's answer only once the disconnect is done
    await whileRedeeming(a.connect, () => disconnecting);
    gate.arm();
    const linking = outcome(a.orgLinks.link(organization.id, CODE, 'user:u1'));
    await gate.reached;
    // The claim holds the connection row (for share) and the organization's row
    disconnecting = track(b.connect.disconnect('user:operator'));
    await waitsForLock(a.dataSource, disconnecting);
    gate.open();
    expect(await linking).toBe('not_connected');
    await disconnecting;
    expect(await row(a.dataSource)).toMatchObject({ state: 'unlinked', claimToken: null, tenantLinkId: null });
    expect(await connection(a.dataSource)).toMatchObject({ status: 'disconnected' });
  });

  it('claim first, then a disconnect held after it ended the links: the store waits for it, then keeps no link', async () => {
    const a = await apiProcess();
    const b = await apiProcess();
    let disconnecting: Promise<unknown>;
    await whileRedeeming(a.connect, async () => {
      // The claim committed; the disconnect runs and holds its transaction open after ending the links
      gate.arm();
      disconnecting = track(b.connect.disconnect('user:operator'));
      await gate.reached;
    });
    const linking = outcome(a.orgLinks.link(organization.id, CODE, 'user:u1'));
    // The store waits for the organization's row, which the disconnect changed
    await waitsForLock(a.dataSource, linking);
    gate.open();
    expect(await linking).toBe('not_connected');
    await disconnecting;
    expect(await row(a.dataSource)).toMatchObject({ state: 'unlinked', tenantLinkId: null });
  });

  for (const existing of [false, true]) {
    it(`two claims of one organization (${existing ? 'its row left from an earlier link' : 'no row yet'}): one links, the other waits and answers link_in_progress`, async () => {
      const a = await apiProcess();
      const b = await apiProcess();
      if (existing) {
        await a.dataSource.getRepository(EverConnectOrgLink).insert({ organizationId: organization.id, state: 'unlinked', updatedAt: Date.now() });
      }
      let second: Promise<string>;
      // The first redemption is stored only once the second claim has its answer (else it may see the link stored)
      await whileRedeeming(a.connect, () => second);
      gate.arm();
      const first = outcome(a.orgLinks.link(organization.id, CODE, 'user:u1'));
      await gate.reached;
      // The first claim holds the organization's row until it commits
      second = outcome(b.orgLinks.link(organization.id, CODE, 'user:u2'));
      await waitsForLock(a.dataSource, second);
      gate.open();
      expect(await first).toBe('ok');
      expect(await second).toBe('link_in_progress');
      expect(platform.names().filter(name => name === 'createTenantLink')).toHaveLength(1);
      expect(await row(a.dataSource)).toMatchObject({ state: 'active', claimToken: null });
    });
  }

  it('many claims of one organization at once, from two processes: exactly one links, the others are refused', async () => {
    const a = await apiProcess();
    const b = await apiProcess();
    for (let round = 0; round < 10; round++) {
      const links = a.dataSource.getRepository(EverConnectOrgLink);
      // Every other round starts from a row left by an earlier link, the others from none
      await links.delete({ organizationId: organization.id });
      if (round % 2) {
        await links.insert({ organizationId: organization.id, state: 'unlinked', updatedAt: Date.now() });
      }
      const outcomes = await Promise.all([a, b, a, b].map((proc, i) => outcome(proc.orgLinks.link(organization.id, CODE, `user:u${i}`))));
      expect(outcomes.filter(result => result === 'ok')).toHaveLength(1);
      expect(outcomes.filter(result => result !== 'ok').every(result => result === 'link_in_progress' || result === 'already_linked')).toBe(true);
      expect(await row(a.dataSource)).toMatchObject({ state: 'active', claimToken: null });
    }
  });
});

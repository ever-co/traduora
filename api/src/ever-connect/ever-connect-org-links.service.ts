import { HttpStatus, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { codes } from '@ever-co/connect-sdk';
import { createHash, randomUUID } from 'crypto';
import { In, Repository } from 'typeorm';
import { EverConnectConnection } from '../entity/ever-connect-connection.entity';
import { EverConnectOrgLink, unlinkedOrgLink } from '../entity/ever-connect-org-link.entity';
import { EverPlatformException } from '../errors';
import { EverInstanceKeyError } from '../ever-instance/key-wrap';
import { isUniqueViolation } from '../services/ever-id-session.service';
import { lockOrganization } from '../services/organization/organization-membership';
import { readCommittedTransaction } from '../utils/database-locks';
import { DbType, isDbType } from '../utils/database-type-helper';
import { EverConnectAuditService } from './ever-connect-audit.service';
import { EverConnectPlatformClient, PlatformTenantLink, problemOf, TenantLinkAnswer } from './ever-connect-platform.client';
import { CONNECTION_ID, EverConnectService } from './ever-connect.service';
import { EVER_CONNECT_SETTINGS, EverConnectSettings } from './ever-connect.settings';

/** A redemption that holds an organization's row longer than this was interrupted (the process stopped): it is taken over. */
export const ORG_LINK_CLAIM_STALE_MS = 2 * 60 * 1000;

/** The states of a link that exists on Ever Platform. */
const LINKED_STATES: ReadonlyArray<string> = ['active', 'suspended', 'orphaned'];

/** A tenant link id as the column holds it (Ever Platform issues ULIDs). */
const LINK_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** What the organization's settings page shows. Never a code, a key or a document. */
export interface EverConnectOrgLinkView {
  /** Whether the installation is connected to Ever Platform and approved: only then can an organization link. */
  connected: boolean;
  /** The installation's connection: `active`, `pending_approval`, `not_connected`, `disconnected` or `revoked`. */
  connectionStatus: string;
  /** The organization's link, or `null` when it has none. */
  link: { state: string; everOrgId: string | null; everOrgHandle: string | null; linkedAt: number | null } | null;
}

const refuse = (status: HttpStatus, code: string, message: string) => new EverPlatformException(status, code, message);

/** Whether the installation holds its whole-installation link (`*`), as Ever Platform last listed it. */
const wholeLinkLive = (connection: EverConnectConnection) => !!connection.linkId && LINKED_STATES.includes(connection.linkState || '');

/** Whether `current` is still the active connection a request started with (a reconnect has another key). */
const sameConnection = (current: EverConnectConnection | null, started: EverConnectConnection) =>
  !!current && current.status === 'active' && current.kid === started.kid && current.registryInstanceId === started.registryInstanceId;

/** Removes a tenant link this installation made, as far as Ever Platform can be told: `removed` or `remove_failed`. */
const removeQuietly = (client: EverConnectPlatformClient, linkId: string): Promise<string> =>
  client.removeTenantLink(linkId).then(
    () => 'removed',
    (error: unknown) => {
      const problem = problemOf(error);
      return problem && (problem.status === 404 || problem.status === 410) ? 'removed' : 'remove_failed';
    },
  );

/**
 * The idempotency key of a redemption: the same code for the same organization under the same connection is one request,
 * so a retry after a lost answer gets the same link. The code itself is never stored.
 */
export function linkIdempotencyKey(registryInstanceId: string, organizationId: string, code: string): string {
  return createHash('sha256').update(`org-link|${registryInstanceId}|${organizationId}|${code}`).digest('hex');
}

/**
 * Links of Traduora organizations to Ever Platform organizations, made with a link code (`EVL-XXXX-XXXX-XXXX`) that an
 * owner or admin of the Ever organization creates in app.ever.co and an owner or admin of the Traduora organization
 * pastes in the organization's settings. The connected installation redeems it
 * (`POST /v1/instances/me/tenant-links {link_code, product: traduora, product_tenant_id: <organization id>}`): no name,
 * no member, no e-mail. Ever Platform then shows Ever Traduora as in use for that organization.
 *
 * One Traduora organization has at most one link. Removing it tells Ever Platform first; when Ever Platform cannot be
 * reached the link stays, so the two sides never disagree. A link removed in app.ever.co ends here at the next tenant
 * link event of the feed; a disconnect or a revocation ends every link.
 *
 * Answers 404 unless `TR_EVER_CONNECT_ORG_LINKS_ENABLED=true` (and the connection module is loaded).
 */
@Injectable()
export class EverConnectOrgLinksService {
  private readonly logger = new Logger('EverConnectOrgLinks');

  constructor(
    @InjectRepository(EverConnectOrgLink) private readonly links: Repository<EverConnectOrgLink>,
    @Inject(EVER_CONNECT_SETTINGS) private readonly settings: EverConnectSettings,
    private readonly connect: EverConnectService,
    private readonly audit: EverConnectAuditService,
  ) {}

  /** The routes exist only with `TR_EVER_CONNECT_ORG_LINKS_ENABLED=true`: 404 otherwise, for everyone. */
  ensureEnabled(): void {
    if (!this.settings.orgLinksEnabled) {
      throw new NotFoundException();
    }
  }

  /** The organization's link and whether the installation can make one. */
  async view(organizationId: string): Promise<EverConnectOrgLinkView> {
    const [connection, row] = await Promise.all([this.connect.read(), this.links.findOne({ where: { organizationId } })]);
    return {
      connected: !!connection && connection.status === 'active' && this.settings.apiUrl !== null,
      connectionStatus: connection && connection.status !== 'connecting' ? connection.status : 'not_connected',
      link: this.shown(row, connection, Date.now()),
    };
  }

  private shown(row: EverConnectOrgLink | null, connection: EverConnectConnection | null, now: number): EverConnectOrgLinkView['link'] {
    if (!row) {
      return null;
    }
    if (row.state === 'linking') {
      return row.updatedAt > now - ORG_LINK_CLAIM_STALE_MS ? { state: 'linking', everOrgId: null, everOrgHandle: null, linkedAt: null } : null;
    }
    // A link of an earlier or an ended connection is not a link: Ever Platform ended it with that connection
    if (
      !LINKED_STATES.includes(row.state) ||
      !connection ||
      connection.status !== 'active' ||
      !connection.registryInstanceId ||
      row.registryInstanceId !== connection.registryInstanceId
    ) {
      return null;
    }
    return { state: row.state, everOrgId: row.everOrgId, everOrgHandle: row.everOrgHandle, linkedAt: row.linkedAt };
  }

  /**
   * Links the organization with a link code. A code that is not one, an installation that is not connected (or waits for
   * approval) and an organization that has a link are refused before any call. Ever Platform's refusals keep their code.
   */
  async link(organizationId: string, rawCode: unknown, actorRef: string): Promise<EverConnectOrgLinkView> {
    const code = typeof rawCode === 'string' ? codes.normalize(rawCode) : null;
    if (!code || !codes.isLinkCode(code)) {
      throw refuse(HttpStatus.BAD_REQUEST, 'code_invalid', 'This is not a link code (EVL-XXXX-XXXX-XXXX)');
    }
    const live = await this.liveClient();
    const { connection, client } = live;
    const claimToken = await this.claim(organizationId, connection);

    let answer: TenantLinkAnswer;
    try {
      answer = await client.createTenantLink(
        { code, productTenantId: organizationId },
        linkIdempotencyKey(connection.registryInstanceId, organizationId, code),
      );
    } catch (error) {
      await this.release(organizationId, claimToken);
      throw await this.refused(error, 'org_link', connection);
    }
    if (!answer || typeof answer.id !== 'string' || !LINK_ID.test(answer.id) || typeof answer.orgId !== 'string' || !answer.orgId) {
      await this.release(organizationId, claimToken);
      this.logger.warn('ever_connect.org_link outcome=failed reason=answer_without_ids');
      throw refuse(HttpStatus.BAD_GATEWAY, 'platform_unavailable', 'Ever Platform answered without the link; nothing was linked. Try again later');
    }
    if (answer.productTenantId !== organizationId) {
      await this.release(organizationId, claimToken);
      await this.refuseWholeInstallation(client, answer, connection.linkId, organizationId, actorRef);
    }

    const state = LINKED_STATES.includes(answer.state) ? answer.state : 'active';
    let affected = await this.store(organizationId, claimToken, answer, state, connection, actorRef);
    if (!affected) {
      // The claim went meanwhile: a disconnect ended every link, or another redemption took over an interrupted one
      if (!sameConnection(await this.connect.read(), connection)) {
        // Ever Platform ends the links of a connection with it
        throw refuse(HttpStatus.CONFLICT, 'not_connected', 'This installation was disconnected from Ever Platform meanwhile');
      }
      const current = await this.links.findOne({ where: { organizationId } });
      if (current && current.tenantLinkId === answer.id) {
        // The redemption that took over stored this same link
        return this.view(organizationId);
      }
      // Ever Platform keeps one link of the organization, and answers that link to a redemption with a code of the same
      // Ever organization: the link it made is never removed here (another redemption may be storing it). Once no other
      // redemption is in progress, this one stores it itself; while one is, the link is left to it
      let again: string;
      try {
        again = await this.claim(organizationId, connection);
      } catch (error) {
        // Another redemption is in progress (`link_in_progress`), or the organization has another link (`already_linked`)
        if (error instanceof EverPlatformException && (error.code === 'link_in_progress' || error.code === 'already_linked')) {
          await this.leftToOther(organizationId, actorRef);
        }
        throw error;
      }
      affected = await this.store(organizationId, again, answer, state, connection, actorRef);
      if (!affected) {
        if (!sameConnection(await this.connect.read(), connection)) {
          // A disconnect ended the connection and every link before the second store
          throw refuse(HttpStatus.CONFLICT, 'not_connected', 'This installation was disconnected from Ever Platform meanwhile');
        }
        await this.leftToOther(organizationId, actorRef);
        throw refuse(HttpStatus.CONFLICT, 'link_in_progress', 'Another link of this organization was being made; reload the page');
      }
    }
    if (!sameConnection(await this.connect.read(), connection)) {
      // A disconnect or a revocation ended the connection while the link was stored: the link ends with the others
      await this.links.update({ organizationId, tenantLinkId: answer.id }, unlinkedOrgLink(Date.now()));
      throw refuse(HttpStatus.CONFLICT, 'not_connected', 'This installation was disconnected from Ever Platform meanwhile');
    }
    await this.audit.record('org_link.create', actorRef, `organization=${organizationId} link=${answer.id}`);
    this.logger.log(`ever_connect.org_link outcome=linked state=${state}`);
    await this.followList(client, connection, organizationId, answer.id);
    return this.view(organizationId);
  }

  /**
   * Reads Ever Platform's list of links once the link is stored. A removal (in app.ever.co, or an unlink here while a
   * stalled redemption still held the answer) or a suspension that came before the store has no later tenant link event
   * to show it here, so the row follows the list now. When the list cannot be read, the row stays as stored: the next
   * tenant link event, or Disconnect, brings the two sides together. A connection Ever Platform ended meanwhile ends here
   * too, with every organization's link (409 `not_connected`).
   *
   * A change of state applies to the row as it was just before the list was asked for (its state and its last change),
   * like a tenant link event: a state the feed wrote first (a suspension) is followed too, and a change made here after
   * that is never overwritten by this older answer. A removal is final, so it ends the row while it still holds the link.
   */
  private async followList(
    client: EverConnectPlatformClient,
    connection: EverConnectConnection,
    organizationId: string,
    linkId: string,
  ): Promise<void> {
    const seen = await this.links.findOne({ where: { organizationId, tenantLinkId: linkId } });
    if (!seen || !LINKED_STATES.includes(seen.state)) return;
    let self: Awaited<ReturnType<EverConnectPlatformClient['self']>>;
    try {
      self = await client.self();
    } catch (error) {
      await this.connect.handleCallError(error, 'org_link_check', connection.kid);
      // A revoked credential ended the connection, and every organization's link, as the error was handled
      if (!sameConnection(await this.connect.read(), connection)) {
        throw refuse(HttpStatus.CONFLICT, 'not_connected', 'This installation was disconnected from Ever Platform meanwhile');
      }
      return;
    }
    if (self.status === 'revoked' || self.status === 'disconnected') {
      // Ever Platform ended the connection meanwhile, and its links with it: the connection and every organization's link
      // end here too (as a read of the installation's state does), so the link just stored is not shown as connected
      await this.connect.endedByPlatform(self.status, 'state', connection.kid);
      throw refuse(HttpStatus.CONFLICT, 'not_connected', 'This installation was disconnected from Ever Platform meanwhile');
    }
    const listed = (self.links || []).find(link => link.id === linkId && link.productTenantId === organizationId);
    const next = listed && LINKED_STATES.includes(listed.state) ? listed.state : 'unlinked';
    if (next === seen.state) return;
    const now = Date.now();
    // A removal is final (a link Ever Platform makes again has another id): it ends the row while the row still holds this
    // link, whatever was written meanwhile (an older tenant link event). A change of state applies only to the row as read
    const { affected } = await this.links.update(
      next === 'unlinked'
        ? { organizationId, tenantLinkId: linkId, state: In([...LINKED_STATES]) }
        : { organizationId, tenantLinkId: linkId, state: seen.state, updatedAt: seen.updatedAt },
      next === 'unlinked' ? unlinkedOrgLink(now) : { state: next, updatedAt: now },
    );
    if (!affected) return;
    await this.audit.record('org_link.state', 'platform', `organization=${organizationId} link=${linkId} state=${next}`);
    if (next === 'unlinked') {
      this.logger.warn('ever_connect.org_link outcome=removed_meanwhile');
      throw refuse(
        HttpStatus.CONFLICT,
        'link_removed',
        'Ever Platform removed the link this code made while it was being made, so it was not kept here. Make a new link code to link again',
      );
    }
  }

  /**
   * Removes the organization's link. Ever Platform is told first; when it cannot be reached the link stays (try again, or
   * remove it in app.ever.co). A link of an installation that is no longer connected just ends here: Ever Platform ended
   * it with the connection.
   */
  async unlink(organizationId: string, actorRef: string): Promise<EverConnectOrgLinkView> {
    const [connection, row] = await Promise.all([this.connect.read(), this.links.findOne({ where: { organizationId } })]);
    const registryInstanceId = connection ? connection.registryInstanceId : null;
    if (!row || !LINKED_STATES.includes(row.state) || !row.tenantLinkId) {
      throw refuse(HttpStatus.CONFLICT, 'not_linked', 'This organization is not linked to an Ever Platform organization');
    }
    let remote = 'skipped';
    if (registryInstanceId && row.registryInstanceId === registryInstanceId) {
      // A connection key that cannot be read any more (TR_SECRET changed) cannot tell Ever Platform: the link stays
      const live = await this.connect.liveClient().catch((error: unknown) => {
        if (error instanceof EverInstanceKeyError) {
          throw refuse(
            HttpStatus.CONFLICT,
            'connection_unusable',
            'The connection key of this installation cannot be read: its operator connects again',
          );
        }
        throw error;
      });
      if (!live && this.connect.isLive(connection)) {
        const current = await this.connect.read();
        if (
          !current ||
          !this.connect.isLive(current) ||
          current.kid !== connection.kid ||
          current.registryInstanceId !== connection.registryInstanceId
        ) {
          // A disconnect ended the connection and every link before liveClient() read it again
          throw refuse(HttpStatus.CONFLICT, 'not_connected', 'This installation was disconnected from Ever Platform meanwhile');
        }
        // The Ever Platform address of this server cannot be used: Ever Platform cannot be told, so the link stays
        throw refuse(HttpStatus.CONFLICT, 'no_destination', 'The Ever Platform address of this server cannot be used: the link stays');
      }
      if (live) {
        try {
          await live.client.removeTenantLink(row.tenantLinkId);
          remote = 'done';
        } catch (error) {
          const problem = problemOf(error);
          if (problem && (problem.status === 404 || problem.status === 410)) {
            // Gone there already: the same outcome
            remote = 'gone';
          } else if (problem && problem.status === 401 && problem.code === 'credential_revoked') {
            // The connection ends (and every link with it)
            await this.connect.handleCallError(error, 'org_unlink', live.connection.kid);
            remote = 'revoked';
          } else {
            await this.connect.handleCallError(error, 'org_unlink', live.connection.kid);
            throw problem && problem.status < 500
              ? refuse(
                  HttpStatus.CONFLICT,
                  problem.code || 'unlink_refused',
                  'Ever Platform did not remove the link: it stays. Remove it in app.ever.co',
                )
              : refuse(HttpStatus.BAD_GATEWAY, 'platform_unavailable', 'Ever Platform could not be reached: the link stays. Try again later');
          }
        }
      }
    }
    // Only the link that was read: one made again meanwhile stays. A link another request ended meanwhile was recorded by
    // that request; this one is recorded too when it removed the link on Ever Platform, or when the revocation it met
    // ended the link
    const { affected } = await this.links.update({ organizationId, tenantLinkId: row.tenantLinkId }, unlinkedOrgLink(Date.now()));
    if (affected || remote === 'done' || remote === 'revoked') {
      await this.audit.record('org_link.remove', actorRef, `organization=${organizationId} link=${row.tenantLinkId} remote=${remote}`);
    }
    this.logger.log(`ever_connect.org_link outcome=${affected ? 'unlinked' : 'ended_meanwhile'} remote=${remote}`);
    return this.view(organizationId);
  }

  /**
   * On the scheduler's 6-hour round: the organizations' links follow Ever Platform's list again, so a tenant link event
   * handled before a link was stored here, or a list that could not be read right after it, is caught up. Nothing is
   * asked while no organization is linked, or with the switch off.
   */
  async reconcile(): Promise<void> {
    if (!this.settings.orgLinksEnabled) return;
    const connection = await this.connect.read();
    if (!connection || connection.status !== 'active' || !connection.registryInstanceId) return;
    const linked = await this.links.count({ where: { registryInstanceId: connection.registryInstanceId, state: In([...LINKED_STATES]) } });
    if (!linked) return;
    const self = await this.connect.refreshSelf();
    if (self) {
      await this.sync(self.links, self.registryInstanceId, self.readAt);
    }
  }

  /**
   * After a tenant link event of the feed: Ever Platform's states win. A link it no longer lists (removed in app.ever.co)
   * ends here; a suspended or orphaned one is shown as such. Only the links of the connection `registryInstanceId`.
   */
  async sync(platformLinks: ReadonlyArray<PlatformTenantLink>, registryInstanceId: string | null, readAt: number): Promise<void> {
    if (!registryInstanceId) return;
    const rows = await this.links.find({ where: { registryInstanceId } });
    const byId = new Map(platformLinks.map(link => [link.id, link]));
    for (const row of rows) {
      if (!LINKED_STATES.includes(row.state) || !row.tenantLinkId) continue;
      // A link made or changed after Ever Platform's list was asked for (or in the same millisecond) may not be in it: the
      // next tenant link event covers it
      if (row.updatedAt >= readAt) continue;
      const remote = byId.get(row.tenantLinkId);
      const next = remote && LINKED_STATES.includes(remote.state) ? remote.state : 'unlinked';
      if (next === row.state) continue;
      const now = Date.now();
      const { affected } = await this.links.update(
        { organizationId: row.organizationId, tenantLinkId: row.tenantLinkId, state: row.state, updatedAt: row.updatedAt },
        next === 'unlinked' ? unlinkedOrgLink(now) : { state: next, updatedAt: now },
      );
      if (affected) {
        await this.audit.record('org_link.state', 'platform', `organization=${row.organizationId} link=${row.tenantLinkId} state=${next}`);
      }
    }
  }

  /** The client of a connection that is active (approved): only then does Ever Platform redeem link codes. */
  private async liveClient(): Promise<{ connection: EverConnectConnection; client: EverConnectPlatformClient }> {
    let live: { connection: EverConnectConnection; client: EverConnectPlatformClient } | null;
    try {
      live = await this.connect.liveClient();
    } catch (error) {
      if (error instanceof EverInstanceKeyError) {
        throw refuse(
          HttpStatus.CONFLICT,
          'connection_unusable',
          'The connection key of this installation cannot be read: its operator connects again',
        );
      }
      throw error;
    }
    if (live && live.connection.status === 'pending_approval') {
      throw refuse(
        HttpStatus.CONFLICT,
        'connection_pending_approval',
        'This installation waits for approval in app.ever.co: link once it is approved',
      );
    }
    if (!live || live.connection.status !== 'active' || !live.connection.registryInstanceId) {
      throw refuse(HttpStatus.CONFLICT, 'not_connected', 'This installation is not connected to Ever Platform: its operator connects it first');
    }
    return { connection: live.connection, client: live.client };
  }

  /**
   * Takes the organization's row for one redemption at a time, across API processes: from no link, from a redemption
   * that was interrupted, or from a link of an earlier connection. Answers the claim token.
   */
  private async claim(organizationId: string, started: EverConnectConnection): Promise<string> {
    const token = randomUUID();
    const registryInstanceId = started.registryInstanceId;
    // Under the connection's row, locked for share: a disconnect or a revocation (which change that row and end every
    // organization's link in one transaction) either commits first, and the claim sees the connection ended, or waits for
    // the claim, and then ends it with the others. SQLite runs one write transaction at a time
    const claimed = await readCommittedTransaction(this.links.manager, async manager => {
      const current = await manager.findOne(EverConnectConnection, {
        where: { id: CONNECTION_ID },
        ...(isDbType(DbType.BETTER_SQLITE3) ? {} : { lock: { mode: 'pessimistic_read' as const } }),
      });
      if (!sameConnection(current, started)) {
        throw refuse(HttpStatus.CONFLICT, 'not_connected', 'This installation was disconnected from Ever Platform meanwhile');
      }
      // Claims of one organization run one at a time, under the organization's lock, taken before any lock on its link row
      // (as deleting the organization does) and after the connection's (nothing locks an organization and then the
      // connection). A claim that waited sees the row as the other one committed it. Without it, two claims deadlocked on
      // MySQL when InnoDB still held the row deleted and unpurged: each locked that row (or the gap the lock moved to once
      // the row was purged), for the update or for the insert's duplicate check, and each then waited for the other's
      await lockOrganization(manager, organizationId);
      // The claim's time is read once it holds the lock: a claim that waited long is not stored as already stale
      const now = Date.now();
      const { affected } = await manager
        .createQueryBuilder()
        .update(EverConnectOrgLink)
        .set({ state: 'linking', claimToken: token, updatedAt: now })
        .where('organization_id = :organizationId', { organizationId })
        .andWhere(
          "(state = 'unlinked' OR (state = 'linking' AND updated_at < :stale) OR " +
            "(state <> 'linking' AND (registry_instance_id IS NULL OR registry_instance_id <> :registryInstanceId)))",
          { stale: now - ORG_LINK_CLAIM_STALE_MS, registryInstanceId },
        )
        .execute();
      if (affected) return true;
      if (await manager.findOne(EverConnectOrgLink, { where: { organizationId } })) return false;
      // The organization's first claim adds its row, taken
      await manager
        .createQueryBuilder()
        .insert()
        .into(EverConnectOrgLink)
        .values({ organizationId, state: 'linking', claimToken: token, updatedAt: now })
        .orIgnore()
        .execute();
      const row = await manager.findOne(EverConnectOrgLink, { where: { organizationId } });
      return !!row && row.claimToken === token;
    });
    if (!claimed) {
      const row = await this.links.findOne({ where: { organizationId } });
      throw row && row.state === 'linking'
        ? refuse(HttpStatus.CONFLICT, 'link_in_progress', 'A link of this organization is being made; try again in a moment')
        : refuse(
            HttpStatus.CONFLICT,
            'already_linked',
            'This organization is already linked to an Ever Platform organization: remove that link first',
          );
    }
    return token;
  }

  /** A redemption whose claim was taken over left the link Ever Platform made to the redemption that took it over. */
  private async leftToOther(organizationId: string, actorRef: string): Promise<void> {
    await this.audit.record('org_link.refused', actorRef, `organization=${organizationId} reason=claim_lost link=left`);
    this.logger.warn('ever_connect.org_link outcome=refused reason=claim_lost link=left');
  }

  /** Stores the link Ever Platform answered, while this redemption still holds the row: how many rows it changed. */
  private async store(
    organizationId: string,
    claimToken: string,
    answer: TenantLinkAnswer,
    state: string,
    connection: EverConnectConnection,
    actorRef: string,
  ): Promise<number> {
    const now = Date.now();
    try {
      const { affected } = await this.links.update(
        { organizationId, claimToken },
        {
          state,
          claimToken: null,
          tenantLinkId: answer.id,
          everOrgId: answer.orgId.slice(0, 64),
          everOrgHandle: answer.orgHandle ? answer.orgHandle.slice(0, 64) : null,
          registryInstanceId: connection.registryInstanceId,
          linkedBy: actorRef.slice(0, 64),
          linkedAt: now,
          updatedAt: now,
        },
      );
      return affected || 0;
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      // Another organization holds this tenant link here (a link of an earlier connection that was never cleared)
      await this.release(organizationId, claimToken);
      throw refuse(HttpStatus.CONFLICT, 'already_linked', 'This link is held by another organization of this installation');
    }
  }

  /** Gives the row back after a redemption that linked nothing (only while this redemption still holds it). */
  private async release(organizationId: string, claimToken: string): Promise<void> {
    await this.links.update({ organizationId, claimToken }, unlinkedOrgLink(Date.now()));
  }

  /**
   * Ever Platform answered a link of another tenant than the organization: an Ever Platform that still links Ever
   * Traduora only as a whole installation (`*`). Nothing is stored. A whole-installation link this redemption made (not
   * the installation's own one) is removed again: an organization's admin never links the whole installation. A link of
   * any other tenant (a project, another organization) is never removed: it is not this redemption's to remove.
   */
  private async refuseWholeInstallation(
    client: EverConnectPlatformClient,
    answer: TenantLinkAnswer,
    ownLinkId: string | null,
    organizationId: string,
    actorRef: string,
  ): Promise<never> {
    const whole = answer.productTenantId === '*';
    const removed = !whole || answer.id === ownLinkId ? 'kept' : await removeQuietly(client, answer.id);
    const reason = whole ? 'whole_installation' : 'other_tenant';
    await this.audit.record('org_link.refused', actorRef, `organization=${organizationId} reason=${reason} link=${removed}`);
    this.logger.warn(`ever_connect.org_link outcome=refused reason=${reason} link=${removed}`);
    throw refuse(
      HttpStatus.CONFLICT,
      'org_links_unsupported',
      !whole
        ? 'Ever Platform answered with the link of another part of this installation, not of this organization, so no link was ' +
            'stored here. Ask the operator of this installation'
        : removed === 'remove_failed'
          ? 'Ever Platform links this installation only as a whole, not one organization, so no link was stored here. Remove the link ' +
            'of the whole installation this code made in app.ever.co'
          : 'Ever Platform links this installation only as a whole, not one organization, so no link was stored here. Ask the operator ' +
            'of this installation',
    );
  }

  /** How a failed call to Ever Platform is answered here (a revoked credential also ends the connection). */
  private async refused(error: unknown, call: string, connection: EverConnectConnection): Promise<EverPlatformException> {
    if (error instanceof EverPlatformException) {
      return error;
    }
    await this.connect.handleCallError(error, call, connection.kid);
    const problem = problemOf(error);
    if (!problem || problem.status >= 500) {
      return refuse(HttpStatus.BAD_GATEWAY, 'platform_unavailable', 'Ever Platform could not be reached; nothing was linked. Try again later');
    }
    switch (problem.status) {
      case 401:
        return refuse(
          HttpStatus.CONFLICT,
          'not_connected',
          'Ever Platform no longer accepts the connection of this installation: its operator connects again',
        );
      case 403:
        return problem.code === 'instance_pending_approval'
          ? refuse(
              HttpStatus.CONFLICT,
              'connection_pending_approval',
              'This installation waits for approval in app.ever.co: link once it is approved',
            )
          : refuse(HttpStatus.CONFLICT, 'not_connected', 'Ever Platform does not count this installation as connected: its operator connects again');
      case 404:
        return refuse(HttpStatus.CONFLICT, 'link_codes_unavailable', 'Ever Platform does not take link codes at the address this installation uses');
      case 409:
        if (problem.code !== 'already_linked') {
          // Ever Platform links no organization of this installation one by one (one it operates, or one with projects
          // it provisioned)
          return refuse(
            HttpStatus.CONFLICT,
            'org_links_refused',
            'Ever Platform does not link the organizations of this installation one by one. Ask the operator of this installation',
          );
        }
        // While the installation is linked as a whole (connected with a code bound to an Ever organization), Ever Platform
        // links none of its organizations: that is the conflict then, not another Ever organization
        return wholeLinkLive(connection)
          ? refuse(
              HttpStatus.CONFLICT,
              'installation_linked',
              'This installation is linked to an Ever organization as a whole, so its organizations cannot be linked one by one. Ask its operator',
            )
          : refuse(
              HttpStatus.CONFLICT,
              'linked_elsewhere',
              'On Ever Platform this organization is already linked to another Ever organization: remove that link in app.ever.co first',
            );
      case 429:
        return refuse(HttpStatus.TOO_MANY_REQUESTS, 'rate_limited', 'Too many wrong link codes from this installation: try again later');
      default:
        if (problem.code === 'product_mismatch') {
          return refuse(HttpStatus.UNPROCESSABLE_ENTITY, 'product_mismatch', 'This link code was made for another product than Ever Traduora');
        }
        // A refused code is always `code_invalid` (one answer for every reason); another 422 refused the request itself,
        // which carries nothing but the code and the organization's id
        return problem.status === 422 && problem.code !== 'code_invalid' && problem.code !== 'code_expired'
          ? refuse(
              HttpStatus.UNPROCESSABLE_ENTITY,
              'tenant_refused',
              'Ever Platform did not accept this organization for a link, so nothing was linked. Ask the operator of this installation',
            )
          : refuse(
              HttpStatus.UNPROCESSABLE_ENTITY,
              'code_invalid',
              'Ever Platform did not accept this link code: it may be mistyped, used already or expired. Create a new one in app.ever.co',
            );
    }
  }
}

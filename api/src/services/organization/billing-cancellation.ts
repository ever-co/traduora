import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { DataSource, EntityManager, In, LessThan } from 'typeorm';
import { config } from '../../config';
import { BillingCancellationStatus, OrganizationBillingCancellation } from '../../entity/organization-billing-cancellation.entity';
import { Organization } from '../../entity/organization.entity';

/**
 * What an organization's deletion asks of billing (DESIGN §3.9, step 1): end the organization's subscription. Billing
 * (P4) provides it under `BILLING_CANCELLATION`; an installation without billing has none, and nothing is cancelled
 * ({@link NO_BILLING_CANCELLATION}).
 *
 * The deletion never calls it inside its transaction, nor before it: the transaction deletes the data and queues the
 * cancellation in the same commit (`queueBillingCancellation`, an outbox row), so a deletion that is refused or rolled
 * back cancels nothing. After the commit the cancellation is tried, with retries (`settleBillingCancellations`); one
 * that keeps failing stays `failed` for the operators, who try it again from the console. So `cancelForDeletion`:
 * - gets the organization as it is then, a `deleted` tombstone that still holds billing's own columns;
 * - must be idempotent: it may run again for an organization whose subscription has ended already;
 * - does nothing for an organization that never had a subscription;
 * - throws to say it failed (the message is kept, shortened, for the operators: no key or token in it).
 */
export interface BillingCancellation {
  cancelForDeletion(organization: Organization): Promise<void>;
}

/** The provider token P4's billing module registers its `BillingCancellation` under. */
export const BILLING_CANCELLATION = 'traduora:billing:cancellation';

/** No billing on this installation: nothing to cancel. */
export const NO_BILLING_CANCELLATION: BillingCancellation = Object.freeze({
  cancelForDeletion: () => Promise.resolve(),
});

/**
 * The billing module's cancellation when it is loaded (looked up across modules, as the access guard finds the operator
 * check), else {@link NO_BILLING_CANCELLATION}.
 */
export function billingCancellation(moduleRef: ModuleRef | undefined): BillingCancellation {
  if (!moduleRef) {
    return NO_BILLING_CANCELLATION;
  }
  try {
    return moduleRef.get<BillingCancellation>(BILLING_CANCELLATION, { strict: false }) ?? NO_BILLING_CANCELLATION;
  } catch {
    return NO_BILLING_CANCELLATION;
  }
}

/**
 * Queues the cancellation of the organization's subscription, in the transaction that deletes it: committed together,
 * or not at all. A row left from an earlier attempt goes back to `pending`.
 */
export async function queueBillingCancellation(tx: EntityManager, organizationId: string): Promise<void> {
  const existing = await tx.findOne(OrganizationBillingCancellation, { where: { organizationId } });
  if (existing) {
    await tx.update(OrganizationBillingCancellation, { organizationId }, { status: BillingCancellationStatus.Pending });
  } else {
    await tx.insert(OrganizationBillingCancellation, { organizationId, status: BillingCancellationStatus.Pending, attempts: 0, lastError: null });
  }
}

/** How often, and after which waits (ms), a cancellation is tried after the commit before it is left to the operators. */
export const SETTLE_DELAYS_MS: ReadonlyArray<number> = [0, 250, 1000];

const ERROR_MAX = 500;

const logger = new Logger('BillingCancellation');

function describe(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return text.length > ERROR_MAX ? `${text.slice(0, ERROR_MAX - 1)}…` : text;
}

const wait = (ms: number) => (ms > 0 ? new Promise(resolve => setTimeout(resolve, ms)) : Promise.resolve());

/**
 * Tries the queued (or failed) cancellations of these organizations, after the deletion committed: each up to
 * `delays.length` times; `done` on success, else `failed` with the last error. Never throws: the deletion happened, and
 * a failure is the operators' to handle. A database error here (reading the rows, writing the outcome) is logged and
 * leaves the row open (`pending` or `failed`) for the operators' retry; that organization is then missing from the
 * answer. Answers the status each organization ended with.
 *
 * `recovery` (the background consumer, see {@link settleStalePendingCancellations}): only rows that are still `pending`
 * and, before the first attempt, still unchanged since `staleBefore`; each attempt checks the row again first, so a row
 * another settlement made `failed` meanwhile (the operators' to retry) or is working on gets no attempt from here.
 */
export async function settleBillingCancellations(
  moduleRef: ModuleRef | undefined,
  manager: EntityManager,
  organizationIds: ReadonlyArray<string>,
  delays: ReadonlyArray<number> = SETTLE_DELAYS_MS,
  recovery?: { staleBefore: Date },
): Promise<Map<string, BillingCancellationStatus>> {
  const settled = new Map<string, BillingCancellationStatus>();
  const ids = [...new Set(organizationIds)];
  if (ids.length === 0) {
    return settled;
  }
  const billing = billingCancellation(moduleRef);
  let open: OrganizationBillingCancellation[];
  try {
    open = await manager.find(OrganizationBillingCancellation, {
      where: { organizationId: In(ids), status: In(recovery ? [BillingCancellationStatus.Pending] : OPEN_STATUSES) },
    });
  } catch (error) {
    logger.error(`billing_cancellation state=unread organizations=${ids.join(',')} error=${describe(error)}`);
    return settled;
  }
  for (const row of open) {
    try {
      settled.set(row.organizationId, await settleOne(billing, manager, row, delays, recovery));
    } catch (error) {
      logger.error(`billing_cancellation state=unrecorded organization=${row.organizationId} error=${describe(error)}`);
    }
  }
  return settled;
}

/** The statuses of a cancellation still to settle */
const OPEN_STATUSES = [BillingCancellationStatus.Pending, BillingCancellationStatus.Failed];

async function settleOne(
  billing: BillingCancellation,
  manager: EntityManager,
  row: OrganizationBillingCancellation,
  delays: ReadonlyArray<number>,
  recovery?: { staleBefore: Date },
): Promise<BillingCancellationStatus> {
  const { organizationId } = row;
  let first = true;
  /**
   * For the background consumer: `null` while the row is still its to try (still `pending`, and before the first attempt
   * unchanged since it was found stale), else the status to stop at. An attempt of another settlement changes the row
   * (its count), a failed one is the operators', a done one is over.
   */
  const takenElsewhere = async (): Promise<BillingCancellationStatus | null> => {
    const current = await manager.findOne(OrganizationBillingCancellation, { where: { organizationId } });
    const touched = first && !!current?.date?.modified && new Date(current.date.modified).getTime() >= recovery.staleBefore.getTime();
    first = false;
    if (!current || current.status !== BillingCancellationStatus.Pending) {
      return current?.status ?? BillingCancellationStatus.Pending;
    }
    return touched ? BillingCancellationStatus.Pending : null;
  };
  const organization = await manager.findOne(Organization, { where: { id: organizationId } });
  // Written only while the row is still open: a slower settlement of the same row (an operator's retry beside the
  // deletion's own) never turns a done cancellation back into a failed one
  const stillOpen = { organizationId, status: In(OPEN_STATUSES) };
  let lastError: string | null = organization ? null : 'the organization is gone';
  for (const delay of organization ? delays : []) {
    await wait(delay);
    if (recovery) {
      const stop = await takenElsewhere();
      if (stop) {
        // Failed (for the operators), settled, or being worked on by another settlement: nothing from here
        return stop;
      }
    }
    // Counted in the database, so two settlements at once each count their own attempts
    await manager.increment(OrganizationBillingCancellation, { organizationId }, 'attempts', 1);
    try {
      await billing.cancelForDeletion(organization);
    } catch (error) {
      lastError = describe(error);
      continue;
    }
    await manager.update(OrganizationBillingCancellation, stillOpen, { status: BillingCancellationStatus.Done, lastError: null });
    return BillingCancellationStatus.Done;
  }
  logger.warn(`billing_cancellation state=failed organization=${organizationId}`);
  await manager.update(OrganizationBillingCancellation, stillOpen, { status: BillingCancellationStatus.Failed, lastError });
  // Done meanwhile by another settlement: that outcome stands
  const now = await manager.findOne(OrganizationBillingCancellation, { where: { organizationId }, select: ['organizationId', 'status'] });
  return now?.status ?? BillingCancellationStatus.Failed;
}

/** A pending cancellation older than this has no request settling it any more (the process ended after the commit) */
export const STALE_PENDING_MS = 5 * 60 * 1000;
/** How often the API looks for them, and how many it settles at a time */
export const RECOVERY_INTERVAL_MS = 15 * 60 * 1000;
const RECOVERY_BATCH = 50;

/**
 * Settles the cancellations still `pending` after {@link STALE_PENDING_MS}: their deletion committed, but the process
 * that was to settle them ended first (a restart, a crash), so nothing else would. A `failed` one stays for the
 * operators. Safe beside a request that settles the same row (the cancellation is idempotent, and the outcome is written
 * only while the row is still open). Answers how many it tried.
 */
export async function settleStalePendingCancellations(
  moduleRef: ModuleRef | undefined,
  manager: EntityManager,
  now: Date = new Date(),
  delays: ReadonlyArray<number> = SETTLE_DELAYS_MS,
): Promise<number> {
  const cutoff = new Date(now.getTime() - STALE_PENDING_MS);
  const stale = await manager.find(OrganizationBillingCancellation, {
    where: { status: BillingCancellationStatus.Pending, date: { modified: LessThan(cutoff) } },
    order: { date: { modified: 'ASC' } },
    take: RECOVERY_BATCH,
  });
  if (stale.length) {
    logger.warn(`billing_cancellation state=recovering count=${stale.length}`);
    await settleBillingCancellations(
      moduleRef,
      manager,
      stale.map(row => row.organizationId),
      delays,
      { staleBefore: cutoff },
    );
  }
  return stale.length;
}

/**
 * The consumer of the cancellation outbox when no request is (SaaS mode): once a minute after the API started, then
 * every {@link RECOVERY_INTERVAL_MS}, it settles the pending cancellations a request left behind. Its timers never keep
 * the process alive, and stop with the application.
 */
@Injectable()
export class BillingCancellationRecovery implements OnApplicationBootstrap, OnApplicationShutdown {
  private timers: NodeJS.Timeout[] = [];
  private running = false;

  constructor(
    private readonly moduleRef: ModuleRef,
    private readonly dataSource: DataSource,
  ) {}

  onApplicationBootstrap(): void {
    if (!config.saasEnabled) {
      return;
    }
    this.timers.push(setTimeout(() => void this.run(), 60_000).unref(), setInterval(() => void this.run(), RECOVERY_INTERVAL_MS).unref());
  }

  onApplicationShutdown(): void {
    this.timers.forEach(timer => clearTimeout(timer));
    this.timers = [];
  }

  /** One pass; a pass still running is not doubled, and a failure waits for the next one. */
  async run(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      await settleStalePendingCancellations(this.moduleRef, this.dataSource.manager);
    } catch (error) {
      logger.error(`billing_cancellation state=recovery_failed error=${describe(error)}`);
    } finally {
      this.running = false;
    }
  }
}

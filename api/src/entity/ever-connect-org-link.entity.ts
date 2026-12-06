import { Column, Entity, PrimaryColumn } from 'typeorm';
import { epochMsTransformer } from './ever-platform-columns';

/**
 * The link of one Traduora organization to an Ever Platform organization, made by the organization's owner or an admin
 * with a link code from app.ever.co (`TR_EVER_CONNECT_ORG_LINKS_ENABLED=true`). One row per organization, kept once
 * made: `unlinked` when there is no link. Holds ids only: never the code, a name or an e-mail. The platform issues no
 * credential per link (every call is signed with the installation's connection key), so nothing here is secret; the
 * row is bound to the connection that made it by its Registry id, as a provisioning answer is.
 */
@Entity('ever_connect_org_link')
export class EverConnectOrgLink {
  /** The Traduora organization (the `product_tenant_id` Ever Platform knows it by); `uuid` as `organization.id` is. */
  @PrimaryColumn({ type: 'uuid', name: 'organization_id' })
  organizationId: string;

  /** `unlinked`, `linking` (a redemption holds the row), `active`, `suspended` or `orphaned`. */
  @Column({ type: 'varchar', length: 16, name: 'state' })
  state: string;

  /** The random token of the redemption holding the row (`linking`): only that redemption may complete it. */
  @Column({ type: 'varchar', length: 64, name: 'claim_token', nullable: true })
  claimToken: string | null;

  /** The tenant link Ever Platform answered. */
  @Column({ type: 'varchar', length: 64, name: 'tenant_link_id', nullable: true })
  tenantLinkId: string | null;

  /** The Ever Platform organization the link belongs to. */
  @Column({ type: 'varchar', length: 64, name: 'ever_org_id', nullable: true })
  everOrgId: string | null;

  /** Its handle (`ever.co/<handle>`), when Ever Platform answered one. */
  @Column({ type: 'varchar', length: 64, name: 'ever_org_handle', nullable: true })
  everOrgHandle: string | null;

  /** The Registry id of the connection the link was made under: a link of an earlier connection is not a link. */
  @Column({ type: 'varchar', length: 64, name: 'registry_instance_id', nullable: true })
  registryInstanceId: string | null;

  /** Who made the link (`user:<id>`, never an e-mail). */
  @Column({ type: 'varchar', length: 64, name: 'linked_by', nullable: true })
  linkedBy: string | null;

  @Column({ type: 'bigint', name: 'linked_at', nullable: true, transformer: epochMsTransformer })
  linkedAt: number | null;

  @Column({ type: 'bigint', name: 'updated_at', transformer: epochMsTransformer })
  updatedAt: number;
}

/** The fields of a row with no link (after an unlink, a refused redemption, a disconnect or a revocation). */
export function unlinkedOrgLink(now: number): Partial<EverConnectOrgLink> {
  return {
    state: 'unlinked',
    claimToken: null,
    tenantLinkId: null,
    everOrgId: null,
    everOrgHandle: null,
    registryInstanceId: null,
    linkedBy: null,
    linkedAt: null,
    updatedAt: now,
  };
}

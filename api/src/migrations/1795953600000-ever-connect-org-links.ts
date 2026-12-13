import { MigrationInterface, QueryRunner } from 'typeorm';
import { createTables, dropTables, TableSpec } from '../utils/ever-platform-tables';

/** The table, written once: `createTables` renders it for postgres, mysql and better-sqlite3. */
const TABLES: TableSpec[] = [
  {
    name: 'ever_connect_org_link',
    columns: [
      { name: 'organization_id', type: 'uuid' },
      { name: 'state', type: 'varchar', length: 16 },
      { name: 'claim_token', type: 'varchar', length: 64, nullable: true },
      { name: 'tenant_link_id', type: 'varchar', length: 64, nullable: true },
      { name: 'ever_org_id', type: 'varchar', length: 64, nullable: true },
      { name: 'ever_org_handle', type: 'varchar', length: 64, nullable: true },
      { name: 'registry_instance_id', type: 'varchar', length: 64, nullable: true },
      { name: 'linked_by', type: 'varchar', length: 64, nullable: true },
      { name: 'linked_at', type: 'bigint', nullable: true },
      { name: 'updated_at', type: 'bigint' },
    ],
    primary: ['organization_id'],
    // One Traduora organization per tenant link (several rows have none)
    uniques: [{ name: 'UQ_ever_connect_org_link_tenant_link', columns: ['tenant_link_id'] }],
    // An organization that is deleted takes its row with it
    foreignKeys: [{ name: 'FK_ever_connect_org_link_organization', column: 'organization_id', table: 'organization', onDelete: 'CASCADE' }],
  },
];

/**
 * The links of organizations to Ever Platform organizations, made with a link code through the optional Ever Platform
 * connection (`TR_EVER_CONNECT_ORG_LINKS_ENABLED`). Creates a new table only; no existing table or row changes. Times are
 * epoch milliseconds.
 */
export class everConnectOrgLinks1795953600000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await createTables(queryRunner, TABLES);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await dropTables(queryRunner, TABLES);
  }
}

import { RequestMethod } from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { readFileSync } from 'fs';
import { join } from 'path';
import { ACCESS_METADATA, AccessMetadata } from '../access/access.decorator';
import { EverAdminGuard } from '../ever-instance/ever-admin.guard';
import { EverConnectOrgLinksController, orgLinksEnabled } from './ever-connect-org-links.controller';
import { EverConnectPersonController, EverSignedInUserGuard } from './ever-connect-person.controller';
import { EverConnectProvisionController } from './ever-connect-provision.controller';
import { EverConnectController } from './ever-connect.controller';

interface RouteEntry {
  method: string;
  path: string;
  access: 'public' | 'operator' | 'self' | 'organization';
}

const manifest: { routes: RouteEntry[] } = JSON.parse(readFileSync(join(__dirname, 'ever-connect.routes.json'), 'utf8'));

/** The routes the controllers declare, read from their Nest metadata. */
function declaredRoutes(): RouteEntry[] {
  return [
    ...routesOf(EverConnectController),
    ...routesOf(EverConnectPersonController),
    ...routesOf(EverConnectProvisionController),
    ...routesOf(EverConnectOrgLinksController),
  ];
}

function routesOf(controller: { prototype: object }): RouteEntry[] {
  const base = Reflect.getMetadata(PATH_METADATA, controller) as string;
  const prototype = controller.prototype;
  return Object.getOwnPropertyNames(prototype)
    .filter(name => name !== 'constructor' && Reflect.getMetadata(PATH_METADATA, prototype[name]) !== undefined)
    .map(name => {
      const handler = prototype[name];
      const guards: unknown[] = Reflect.getMetadata(GUARDS_METADATA, handler) || [];
      const rule = (Reflect.getMetadata(ACCESS_METADATA, handler) as AccessMetadata | undefined)?.rule ?? '';
      const route: RouteEntry = {
        method: RequestMethod[Reflect.getMetadata(METHOD_METADATA, handler) as number],
        path: `/${base}/${Reflect.getMetadata(PATH_METADATA, handler)}`,
        access: guards.includes(EverAdminGuard)
          ? 'operator'
          : guards.includes(EverSignedInUserGuard)
            ? 'self'
            : rule.startsWith('organization:')
              ? 'organization'
              : 'public',
      };
      return route;
    });
}

describe('ever-connect.routes.json', () => {
  const byPath = (a: RouteEntry, b: RouteEntry) => (a.path + a.method < b.path + b.method ? -1 : 1);

  it('lists every route of the controller, with who may call it', () => {
    expect([...manifest.routes].sort(byPath)).toEqual(declaredRoutes().sort(byPath));
  });

  it('leaves only the health check and the hand-off of a provisioning intent public', () => {
    // The two provisioning routes answer 404 unless TR_EVER_CONNECT_PROVISION_ENABLED=true; the intent and the sealed
    // confirmation they take are the proof (the confirmation itself needs the signed-in person)
    expect(
      manifest.routes
        .filter(route => route.access === 'public')
        .map(route => route.path)
        .sort(),
    ).toEqual(['/api/v1/ever-connect/health', '/api/v1/ever-connect/provision/intent', '/api/v1/ever-connect/provision/intents/:jti/reject']);
  });

  it("keeps an organization's link to its owner and admins, behind TR_EVER_CONNECT_ORG_LINKS_ENABLED", () => {
    for (const name of ['view', 'link', 'unlink']) {
      const access = Reflect.getMetadata(ACCESS_METADATA, EverConnectOrgLinksController.prototype[name]) as AccessMetadata;
      expect(access.rule).toBe('organization:EditOrganization');
      // Switched off, the access guard answers 404 before it looks at the caller
      expect(access.options.enabled).toBe(orgLinksEnabled);
    }
  });
});

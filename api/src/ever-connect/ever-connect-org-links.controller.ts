import {
  Body,
  CanActivate,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Injectable,
  NotFoundException,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { ApiOAuth2, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Access } from '../access/access.decorator';
import { EverConnectOrgLinksService } from './ever-connect-org-links.service';
import { EverConnectOrgLinkRequest } from './ever-connect.dto';

/** The organization links exist only with `TR_EVER_CONNECT_ORG_LINKS_ENABLED=true`: 404 otherwise, for everyone. */
@Injectable()
export class EverConnectOrgLinksEnabledGuard implements CanActivate {
  constructor(private readonly orgLinks: EverConnectOrgLinksService) {}

  canActivate(): boolean {
    this.orgLinks.ensureEnabled();
    return true;
  }
}

/**
 * For the access guard, which runs first: switched off, the route answers 404 even to a signed-out caller. Without the
 * service (never, as the controller is declared with it) it answers 404 too, not an error.
 */
export const orgLinksEnabled = (moduleRef: ModuleRef) => {
  const orgLinks = moduleRef.get(EverConnectOrgLinksService, { strict: false });
  if (!orgLinks) {
    throw new NotFoundException();
  }
  orgLinks.ensureEnabled();
};

/** Who acts, as the audit trail names them: the user id, never an e-mail. */
const actor = (req: { user?: { id?: string } }) => (req.user && req.user.id ? `user:${req.user.id}` : 'unknown');

/** A few link codes a minute per address: Ever Platform also counts the wrong ones per installation. */
const LINK_THROTTLE = { default: { limit: 10, ttl: 60000 } };

/**
 * An organization's link to an Ever Platform organization
 * (`/api/v1/organizations/:organizationId/ever-connect/link`): read it, make it with a link code from app.ever.co, remove
 * it. The owner and the admins of the organization only (`EditOrganization`: a member or anyone outside the organization
 * gets 404, a caller who is not a signed-in user 401). Present only with the connection module loaded, and answering only
 * with `TR_EVER_CONNECT_ORG_LINKS_ENABLED=true`.
 * No answer ever carries a code, a key or a document.
 */
@Controller('api/v1/organizations/:organizationId/ever-connect')
@ApiTags('Ever Platform')
@UseGuards(EverConnectOrgLinksEnabledGuard)
export class EverConnectOrgLinksController {
  constructor(private readonly orgLinks: EverConnectOrgLinksService) {}

  @Access('organization:EditOrganization', { enabled: orgLinksEnabled })
  @Get('link')
  @ApiOAuth2([])
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: "The organization's link to an Ever Platform organization (owner, admin)" })
  @ApiResponse({ status: HttpStatus.OK, description: 'Success' })
  async view(@Param('organizationId') organizationId: string) {
    return { data: await this.orgLinks.view(organizationId) };
  }

  @Access('organization:EditOrganization', { enabled: orgLinksEnabled })
  @Post('link')
  @HttpCode(HttpStatus.OK)
  @Throttle(LINK_THROTTLE)
  @ApiOAuth2([])
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Link the organization with a link code from app.ever.co (owner, admin)' })
  @ApiResponse({ status: HttpStatus.OK, description: 'Linked' })
  @ApiResponse({ status: HttpStatus.BAD_REQUEST, description: '`code_invalid`: not a link code' })
  @ApiResponse({
    status: HttpStatus.CONFLICT,
    description:
      '`not_connected`, `connection_pending_approval`, `already_linked`, `link_in_progress`, `linked_elsewhere`, `link_codes_unavailable`, ' +
      '`org_links_unsupported` (Ever Platform links this installation only as a whole), `installation_linked` (the installation is ' +
      'linked as a whole, so none of its organizations one by one), `org_links_refused` (Ever Platform links no organization of this ' +
      'installation one by one), `link_removed` (Ever Platform removed the link while it was being made)',
  })
  @ApiResponse({
    status: HttpStatus.UNPROCESSABLE_ENTITY,
    description: 'Ever Platform refused the code (`code_invalid`, `product_mismatch`) or the organization (`tenant_refused`)',
  })
  @ApiResponse({ status: HttpStatus.TOO_MANY_REQUESTS, description: '`rate_limited`' })
  @ApiResponse({ status: HttpStatus.BAD_GATEWAY, description: '`platform_unavailable`: no link was stored here' })
  async link(@Req() req, @Param('organizationId') organizationId: string, @Body() body: EverConnectOrgLinkRequest) {
    return { data: await this.orgLinks.link(organizationId, body?.code, actor(req)) };
  }

  @Access('organization:EditOrganization', { enabled: orgLinksEnabled })
  @Delete('link')
  @HttpCode(HttpStatus.OK)
  @ApiOAuth2([])
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: "Remove the organization's link; Ever Platform is told first (owner, admin)" })
  @ApiResponse({ status: HttpStatus.OK, description: 'Removed' })
  @ApiResponse({
    status: HttpStatus.CONFLICT,
    description: '`not_linked`, `connection_unusable`, `no_destination`, or Ever Platform refused the removal (the link stays)',
  })
  @ApiResponse({ status: HttpStatus.BAD_GATEWAY, description: '`platform_unavailable`: the link stays' })
  async unlink(@Req() req, @Param('organizationId') organizationId: string) {
    return { data: await this.orgLinks.unlink(organizationId, actor(req)) };
  }
}

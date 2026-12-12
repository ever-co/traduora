import { DatePipe } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Component, Input, OnChanges, SimpleChanges, ChangeDetectionStrategy } from '@angular/core';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { finalize } from 'rxjs/operators';
import { Organization } from '../../models/organization';
import { OrganizationEverConnect, OrganizationEverConnectService, OrganizationEverLink } from '../../services/organization-ever-connect.service';

/** Whether the input is a link code (`EVL-XXXX-XXXX-XXXX`), with any case, spaces or missing dashes, as the API reads it. */
export function isLinkCode(value: string | null | undefined): boolean {
  return /^EVL[0-9A-HJKMNP-TV-Z]{12}$/.test((value || '').toUpperCase().replace(/[\s-]/g, ''));
}

/** What an error code of the organization link routes means to the owner or admin. */
const ERRORS: Record<string, string> = {
  code_invalid:
    'This link code was not accepted: it may be mistyped, used already or expired (a code works for 15 minutes). Create a new one in app.ever.co.',
  product_mismatch: 'This link code was made for another product. Create one for Ever Traduora in app.ever.co.',
  not_connected: 'This installation is not connected to Ever Platform. Its operator connects it first.',
  connection_pending_approval: 'This installation waits for approval in app.ever.co. Connect the organization once it is approved.',
  connection_unusable: 'The connection key of this installation cannot be read. Its operator connects it again.',
  already_linked: 'This organization is connected already. Disconnect it first.',
  link_in_progress: 'This organization is being connected. Reload the page in a moment.',
  linked_elsewhere: 'On Ever Platform, this organization is connected to another Ever organization. Remove that link in app.ever.co first.',
  link_codes_unavailable: 'Ever Platform does not take link codes at the address this installation uses.',
  org_links_unsupported:
    'Ever Platform links this installation only as a whole, not one organization at a time, so Traduora stored no link. If app.ever.co ' +
    'shows a new link of the whole installation, remove it there, and ask the operator of this installation.',
  installation_linked:
    'This installation is connected to an Ever organization as a whole, so Ever Platform does not connect its organizations one by one. ' +
    'Ask the operator of this installation to have that link removed, or moved to one organization, on Ever Platform. Your link ' +
    'code still works until it expires.',
  org_links_refused:
    'Ever Platform does not connect the organizations of this installation one by one (for example, an installation run by Ever, or ' +
    'one with projects Ever Platform set up). Nothing was connected. Ask the operator of this installation.',
  tenant_refused: 'Ever Platform did not accept this organization for a link, so nothing was connected. Ask the operator of this installation.',
  link_removed:
    'Ever Platform removed the link this code made while it was being made, for example in app.ever.co, so it was not kept. Make a ' +
    'new link code to connect again.',
  rate_limited: 'Too many attempts. Wait a minute, then try again.',
  platform_unavailable: 'Ever Platform could not be reached, or did not answer. Nothing was stored here; try again later.',
  not_linked: 'This organization is not connected.',
  no_destination: 'The Ever Platform address of this server cannot be used, so the link stays. The operator of this installation fixes it.',
};

/** The answers that mean something else for a removal: when it fails, the link stays. */
const UNLINK_ERRORS: Record<string, string> = {
  platform_unavailable:
    'Ever Platform could not be reached, or did not answer, so the link stays: it is removed here only once Ever Platform has removed ' +
    'it. Try again later.',
};

const GENERIC_ERROR = 'That did not work. Please try again.';

/** The message of a failed link or unlink: by the API's code, else by its status. */
export function orgLinkErrorMessage(error: unknown, action: 'link' | 'unlink'): string {
  if (!(error instanceof HttpErrorResponse)) {
    return GENERIC_ERROR;
  }
  const code = error.error && error.error.error ? error.error.error.code : undefined;
  if (action === 'unlink' && typeof code === 'string' && Object.prototype.hasOwnProperty.call(UNLINK_ERRORS, code)) {
    return UNLINK_ERRORS[code];
  }
  if (typeof code === 'string' && Object.prototype.hasOwnProperty.call(ERRORS, code)) {
    return ERRORS[code];
  }
  if (error.status === 429) {
    return ERRORS.rate_limited;
  }
  if (error.status === 404) {
    return 'Connecting organizations to Ever Platform is not available on this installation.';
  }
  if (action === 'unlink' && error.status === 409) {
    // Ever Platform refused the removal with a code of its own
    return 'Ever Platform did not remove the link, so it stays. Remove it in app.ever.co.';
  }
  return GENERIC_ERROR;
}

/**
 * Organization settings → Connect to Ever Platform (owner, admin): connect the organization to an organization on
 * Ever Platform with a link code from app.ever.co, see the link, and disconnect it. Hidden where organizations cannot
 * link: without the Ever Platform connection module, or without `TR_EVER_CONNECT_ORG_LINKS_ENABLED=true` (the API
 * answers 404 then).
 */
@Component({
  selector: 'app-organization-ever-connect',
  imports: [DatePipe, ReactiveFormsModule],
  templateUrl: './organization-ever-connect.component.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrls: ['./organization-ever-connect.component.css'],
})
export class OrganizationEverConnectComponent implements OnChanges {
  @Input() organization: Organization | undefined;

  /** `null` until it is read, and where organizations cannot link (the section stays hidden). */
  state: OrganizationEverConnect | null = null;
  loadFailed = false;
  busy = false;
  confirmUnlink = false;
  errorMessage: string | null = null;

  readonly form = this.fb.nonNullable.group({
    code: ['', Validators.compose([Validators.required, control => (isLinkCode(control.value) ? null : { linkCode: true })])],
  });

  /** Answers for another organization, or read before the last change, are dropped. */
  private generation = 0;
  /** The link or unlink in progress: only it ends `busy` (one for another organization does not). */
  private operation = 0;

  constructor(
    private readonly orgLinks: OrganizationEverConnectService,
    private readonly fb: FormBuilder,
  ) {}

  ngOnChanges(changes: SimpleChanges): void {
    const change = changes['organization'];
    if (!change || (change.previousValue && change.currentValue && change.previousValue.id === change.currentValue.id)) {
      return;
    }
    // Another organization (the page is reused for it, or none): nothing of the previous one carries over, and its answers
    // still on their way are dropped
    this.generation++;
    this.operation++;
    this.busy = false;
    this.state = null;
    this.loadFailed = false;
    this.confirmUnlink = false;
    this.errorMessage = null;
    this.form.reset({ code: '' });
    this.refresh();
  }

  /** "ever.co/acme", or the id of an Ever organization that has no handle. */
  everOrganization(link: OrganizationEverLink): string {
    return link.everOrgHandle ? `ever.co/${link.everOrgHandle}` : link.everOrgId || 'an Ever organization';
  }

  /** Why the organization cannot be connected now. */
  get unavailableText(): string {
    return this.state && this.state.connectionStatus === 'pending_approval'
      ? 'This installation waits for approval in app.ever.co. Once it is approved, connect the organization here.'
      : 'This installation is not connected to Ever Platform. Its operator connects it first (Ever Platform, Connection).';
  }

  refresh(): void {
    const organizationId = this.organization && this.organization.id;
    if (!organizationId) {
      return;
    }
    const generation = ++this.generation;
    this.loadFailed = false;
    this.orgLinks.view(organizationId).subscribe({
      next: state => {
        if (generation === this.generation) {
          this.state = state;
        }
      },
      error: () => {
        if (generation === this.generation) {
          this.loadFailed = true;
        }
      },
    });
  }

  link(): void {
    const organizationId = this.organization && this.organization.id;
    if (!organizationId || !this.form.valid || this.busy) {
      return;
    }
    const generation = ++this.generation;
    const operation = ++this.operation;
    this.busy = true;
    this.errorMessage = null;
    this.orgLinks
      .link(organizationId, this.form.getRawValue().code.trim())
      .pipe(finalize(() => this.done(operation)))
      .subscribe({
        next: state => {
          if (generation === this.generation) {
            this.state = state;
            this.form.reset({ code: '' });
          }
        },
        error: error => {
          if (generation !== this.generation) {
            return;
          }
          this.errorMessage = orgLinkErrorMessage(error, 'link');
          if (error instanceof HttpErrorResponse && error.status === 409) {
            // The organization or the installation is not as the page shows it: read it again
            this.refresh();
          }
        },
      });
  }

  private done(operation: number): void {
    if (operation === this.operation) {
      this.busy = false;
    }
  }

  unlink(): void {
    const organizationId = this.organization && this.organization.id;
    if (!organizationId || this.busy) {
      return;
    }
    const generation = ++this.generation;
    const operation = ++this.operation;
    this.busy = true;
    this.errorMessage = null;
    this.orgLinks
      .unlink(organizationId)
      .pipe(finalize(() => this.done(operation)))
      .subscribe({
        next: state => {
          if (generation === this.generation) {
            this.state = state;
            this.confirmUnlink = false;
          }
        },
        error: error => {
          if (generation !== this.generation) {
            return;
          }
          this.confirmUnlink = false;
          this.errorMessage = orgLinkErrorMessage(error, 'unlink');
          if (error instanceof HttpErrorResponse && error.status === 409) {
            this.refresh();
          }
        },
      });
  }
}

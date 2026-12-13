import { DatePipe, DecimalPipe, NgClass } from '@angular/common';
import { ChangeDetectionStrategy, Component, DestroyRef, OnInit } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Params, Router, RouterLink } from '@angular/router';
import { NgbPagination } from '@ng-bootstrap/ng-bootstrap';
import { Observable, of, Subject } from 'rxjs';
import { catchError, debounceTime, filter, map, switchMap } from 'rxjs/operators';
import { PLAN_NAMES } from '../../../organizations/models/organization';
import { organizationErrorMessage } from '../../../organizations/models/organization-errors';
import {
  billingUnsettled,
  listQueryParams,
  listStateFromParams,
  OPERATOR_PAGE_SIZE,
  OperatorBillingFilter,
  OperatorListState,
  OperatorOrganization,
  OperatorOrganizationsQuery,
  OperatorPage,
  OperatorStatusFilter,
  STATUS_FILTERS,
} from '../../models/operator';
import { OperatorService } from '../../services/operator.service';

type Loaded = { page: OperatorPage<OperatorOrganization> } | { error: unknown };

const figures = new Intl.NumberFormat('en-US');

/** The search and filters of a list state, without its page */
const queryKey = (state: Pick<OperatorListState, 'q' | 'status' | 'billing'>): string => JSON.stringify([state.q, state.status, state.billing]);

/** Whether two list states show the same rows. */
const sameListState = (a: OperatorListState, b: OperatorListState): boolean =>
  a.q === b.q && a.status === b.status && a.billing === b.billing && a.page === b.page;

/**
 * /operator/organizations: every organization of the installation, newest first, searched by name, address, id or the
 * owner's email and filtered by status and by an unsettled billing cancellation. The search, the filters and the page
 * are kept in the address and carried to each organization, so the way back lands on the same page.
 */
@Component({
  selector: 'app-operator-organizations',
  imports: [NgClass, DatePipe, DecimalPipe, RouterLink, NgbPagination],
  templateUrl: './operator-organizations.component.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrls: ['../../operator-common.css'],
})
export class OperatorOrganizationsComponent implements OnInit {
  readonly statusFilters = STATUS_FILTERS;
  readonly planNames = PLAN_NAMES;
  readonly pageSize = OPERATOR_PAGE_SIZE;
  readonly billingUnsettled = billingUnsettled;

  q = '';
  status: OperatorStatusFilter = '';
  billing: OperatorBillingFilter = '';
  page = 1;
  /** `undefined` until an answer for the current query. */
  rows: OperatorOrganization[] | undefined;
  total = 0;
  loading = false;
  errorMessage: string | undefined;
  /** The list's state as query parameters, for its address and for the links to each organization. */
  queryParams: Params = {};

  private readonly typed$ = new Subject<{ text: string; epoch: number }>();
  /** Bumped when the address brings another state: typing still waiting for its pause is then dropped */
  private typingEpoch = 0;
  /** The search and filters of the rows shown: rows of another query are not shown under this one's links */
  private shownQuery: string | undefined;
  private readonly load$ = new Subject<OperatorOrganizationsQuery>();
  /** The list state last shown, as the address holds it: an address this page wrote itself loads nothing again. */
  private applied: OperatorListState | undefined;

  constructor(
    private readonly operator: OperatorService,
    private readonly route: ActivatedRoute,
    private readonly router: Router,
    private readonly destroyRef: DestroyRef,
  ) {}

  get countLine(): string {
    if (this.rows === undefined) {
      return '';
    }
    const noun = this.total === 1 ? 'organization' : 'organizations';
    return `${figures.format(this.total)} ${noun}${this.filtered ? ' found' : ''}`;
  }

  get filtered(): boolean {
    return !!(this.q || this.status || this.billing);
  }

  get emptyLine(): string {
    if (this.billing && !this.q && !this.status) {
      return 'Every billing cancellation is settled';
    }
    return this.filtered ? 'No organization matches' : 'No organizations yet';
  }

  ngOnInit(): void {
    this.typed$
      .pipe(
        debounceTime(300),
        filter(typed => typed.epoch === this.typingEpoch),
        map(typed => typed.text.trim()),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(q => {
        if (q !== this.q) {
          this.q = q;
          this.page = 1;
          this.reload();
        }
      });

    // A newer query drops the answer to an older one
    this.load$
      .pipe(
        switchMap((query): Observable<Loaded> =>
          this.operator.organizations(query).pipe(
            map(page => ({ page })),
            catchError(error => of({ error })),
          ),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(result => {
        this.loading = false;
        if ('error' in result) {
          // Never the rows of an earlier query under this one's search and filters
          this.rows = undefined;
          this.total = 0;
          this.errorMessage = organizationErrorMessage(result.error);
          return;
        }
        const last = Math.max(1, Math.ceil(result.page.meta.total / this.pageSize));
        if (result.page.data.length === 0 && this.page > last) {
          // A page that no longer exists (fewer organizations match since): its last page instead
          this.page = last;
          this.reload();
          return;
        }
        this.rows = result.page.data;
        this.total = result.page.meta.total;
        this.shownQuery = queryKey(this);
      });

    // The address is the list's state: the first one, and every later one, such as the Organizations tab's bare
    // address or the browser's back, since the page is reused while only its query changes
    this.route.queryParamMap
      .pipe(
        map(params => listStateFromParams(params)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(state => {
        if (this.applied && sameListState(state, this.applied)) {
          return;
        }
        // What was typed before is overtaken by the address
        this.typingEpoch += 1;
        this.q = state.q;
        this.status = state.status;
        this.billing = state.billing;
        this.page = state.page;
        this.apply();
        this.load();
      });
  }

  typed(text: string): void {
    this.typed$.next({ text, epoch: this.typingEpoch });
  }

  setStatus(status: OperatorStatusFilter): void {
    if (status !== this.status) {
      this.status = status;
      this.page = 1;
      this.reload();
    }
  }

  setBilling(billing: OperatorBillingFilter): void {
    if (billing !== this.billing) {
      this.billing = billing;
      this.page = 1;
      this.reload();
    }
  }

  goTo(page: number): void {
    if (page !== this.page) {
      this.page = page;
      this.reload();
    }
  }

  retry(): void {
    this.load();
  }

  trackById(_: number, row: OperatorOrganization): string {
    return row.id;
  }

  private reload(): void {
    this.apply();
    this.router.navigate([], { relativeTo: this.route, queryParams: this.queryParams, replaceUrl: true });
    this.load();
  }

  /** Takes the search, filters and page as the list's state, for its address and its links. */
  private apply(): void {
    this.applied = { q: this.q, status: this.status, billing: this.billing, page: this.page };
    this.queryParams = listQueryParams(this.applied);
  }

  private load(): void {
    this.loading = true;
    this.errorMessage = undefined;
    if (this.shownQuery !== queryKey(this)) {
      // Another search or filter: the rows of the previous one go (another page of the same keeps them until it comes)
      this.rows = undefined;
      this.total = 0;
    }
    this.load$.next({ q: this.q, status: this.status, billing: this.billing, page: this.page, limit: this.pageSize });
  }
}

import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Injectable } from '@angular/core';
import { Observable, of, throwError } from 'rxjs';
import { catchError, map } from 'rxjs/operators';
import { environment } from '../../../environments/environment';
import { Payload } from '../../shared/models/http';

/** An organization's link to an Ever Platform organization. */
export interface OrganizationEverLink {
  /** `linking` (a link is being made), `active`, `suspended` or `orphaned`. */
  state: string;
  everOrgId: string | null;
  /** The handle of the Ever organization (`ever.co/<handle>`), when Ever Platform has one. */
  everOrgHandle: string | null;
  /** When it was made (epoch milliseconds). */
  linkedAt: number | null;
}

/** What `GET /organizations/:id/ever-connect/link` answers (owner, admin). */
export interface OrganizationEverConnect {
  /** Whether the installation is connected to Ever Platform and approved: only then can the organization link. */
  connected: boolean;
  /** `active`, `pending_approval`, `not_connected`, `disconnected` or `revoked`. */
  connectionStatus: string;
  link: OrganizationEverLink | null;
}

const parse = (body: Payload<OrganizationEverConnect> | null): OrganizationEverConnect | null => {
  const data = body && body.data;
  return data && typeof data === 'object' && typeof data.connected === 'boolean' ? data : null;
};

/**
 * The link of an organization to an Ever Platform organization, made with a link code from app.ever.co. The routes exist
 * only with the Ever Platform connection module loaded and `TR_EVER_CONNECT_ORG_LINKS_ENABLED=true`.
 */
@Injectable({ providedIn: 'root' })
export class OrganizationEverConnectService {
  private readonly endpoint = environment.apiEndpoint;

  constructor(private readonly http: HttpClient) {}

  private url(organizationId: string): string {
    return `${this.endpoint}/organizations/${encodeURIComponent(organizationId)}/ever-connect/link`;
  }

  /**
   * The organization's link, or `null` when organizations cannot link on this installation: the API answers 404 then,
   * and an API that serves the web app answers an unknown path with the app's own page (200, not JSON).
   */
  view(organizationId: string): Observable<OrganizationEverConnect | null> {
    return this.http.get<Payload<OrganizationEverConnect>>(this.url(organizationId)).pipe(
      map(parse),
      catchError(error =>
        error instanceof HttpErrorResponse && (error.status === 404 || error.status === 200) ? of(null) : throwError(() => error),
      ),
    );
  }

  /** Links the organization with a link code (`EVL-XXXX-XXXX-XXXX`). */
  link(organizationId: string, code: string): Observable<OrganizationEverConnect> {
    return this.http.post<Payload<OrganizationEverConnect>>(this.url(organizationId), { code }).pipe(map(res => res.data));
  }

  /** Removes the organization's link; Ever Platform is told first. */
  unlink(organizationId: string): Observable<OrganizationEverConnect> {
    return this.http.delete<Payload<OrganizationEverConnect>>(this.url(organizationId)).pipe(map(res => res.data));
  }
}

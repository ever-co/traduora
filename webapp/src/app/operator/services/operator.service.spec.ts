import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { firstValueFrom } from 'rxjs';
import { environment } from '../../../environments/environment';
import { OperatorService } from './operator.service';

describe('OperatorService', () => {
  const endpoint = environment.apiEndpoint;
  let service: OperatorService;
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideHttpClient(), provideHttpClientTesting()] });
    service = TestBed.inject(OperatorService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('reads an operator from the status route in SaaS mode', async () => {
    const answer = firstValueFrom(service.isOperator());
    http.expectOne(`${endpoint}/auth/providers`).flush({ data: [], saas: true });
    http.expectOne(`${endpoint}/operator/status`).flush({ data: { operator: true } });
    expect(await answer).toBe(true);
  });

  it('reads a 404 from the status route as "not an operator", not as an error', async () => {
    const answer = firstValueFrom(service.isOperator());
    http.expectOne(`${endpoint}/auth/providers`).flush({ data: [], saas: true });
    http.expectOne(`${endpoint}/operator/status`).flush({ error: { code: 'NotFound' } }, { status: 404, statusText: 'Not Found' });
    expect(await answer).toBe(false);
  });

  it('reads any other body as "not an operator"', async () => {
    const answer = firstValueFrom(service.isOperator());
    http.expectOne(`${endpoint}/auth/providers`).flush({ data: [], saas: true });
    http.expectOne(`${endpoint}/operator/status`).flush('<!doctype html>');
    expect(await answer).toBe(false);
  });

  it('tells a failed check apart from a "no": only a 404 or another answer means no', async () => {
    for (const [status, expected] of [
      [404, 'not_operator'],
      [500, 'unknown'],
      [0, 'unknown'],
    ] as const) {
      const answer = firstValueFrom(service.status());
      // The installation's settings are read once per page load
      http.match(`${endpoint}/auth/providers`).forEach(providers => providers.flush({ data: [], saas: true }));
      const req = http.expectOne(`${endpoint}/operator/status`);
      if (status === 0) {
        req.error(new ProgressEvent('error'));
      } else {
        req.flush({ error: { code: 'x' } }, { status, statusText: 'x' });
      }
      expect(await answer)
        .withContext(`status ${status}`)
        .toBe(expected);
    }
    // isOperator() still answers no to a failed check
    const answer = firstValueFrom(service.isOperator());
    http.expectOne(`${endpoint}/operator/status`).flush({ error: { code: 'Internal' } }, { status: 500, statusText: 'Server Error' });
    expect(await answer).toBe(false);
  });

  it('reads settings that could not be read as unknown, and reads them again on the next check', async () => {
    const failed = firstValueFrom(service.status());
    http.expectOne(`${endpoint}/auth/providers`).flush({ error: 'down' }, { status: 502, statusText: 'Bad Gateway' });
    http.expectNone(`${endpoint}/operator/status`);
    expect(await failed).toBe('unknown');
    // Asked again (the app bar does when its menu opens): the settings are read again, then the operator status
    const again = firstValueFrom(service.status());
    http.expectOne(`${endpoint}/auth/providers`).flush({ data: [], saas: true });
    http.expectOne(`${endpoint}/operator/status`).flush({ data: { operator: true } });
    expect(await again).toBe('operator');
  });

  it('asks nothing of the operator routes on a self-hosted install', async () => {
    const answer = firstValueFrom(service.isOperator());
    http.expectOne(`${endpoint}/auth/providers`).flush({ data: [], saas: false });
    http.expectNone(`${endpoint}/operator/status`);
    expect(await answer).toBe(false);
  });

  it('sends only the set filters of the list, the text trimmed', () => {
    service.organizations({ q: '  acme ', status: '', page: 2, limit: 25 }).subscribe();
    const req = http.expectOne(request => request.url === `${endpoint}/operator/organizations`);
    expect(req.request.params.get('q')).toBe('acme');
    expect(req.request.params.has('status')).toBe(false);
    expect(req.request.params.get('page')).toBe('2');
    expect(req.request.params.get('limit')).toBe('25');
    req.flush({ data: [], meta: { total: 0, page: 2, limit: 25 } });
  });

  it('suspends and restores with the trimmed reason', () => {
    service.suspend('o1', '  Chargeback under review  ').subscribe();
    const suspend = http.expectOne(`${endpoint}/operator/organizations/o1/suspend`);
    expect(suspend.request.method).toBe('POST');
    expect(suspend.request.body).toEqual({ reason: 'Chargeback under review' });
    suspend.flush({ data: {} });

    service.restore('o1', 'Paid').subscribe();
    const restore = http.expectOne(`${endpoint}/operator/organizations/o1/restore`);
    expect(restore.request.body).toEqual({ reason: 'Paid' });
    restore.flush({ data: {} });
  });

  it('keeps the audit log to one organization when asked', () => {
    service.audit({ organizationId: 'o1', page: 1, limit: 25 }).subscribe();
    const req = http.expectOne(request => request.url === `${endpoint}/operator/audit`);
    expect(req.request.params.get('organizationId')).toBe('o1');
    req.flush({ data: [], meta: { total: 0, page: 1, limit: 25 } });
  });
});

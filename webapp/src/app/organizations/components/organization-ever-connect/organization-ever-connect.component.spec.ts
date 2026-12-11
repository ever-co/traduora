import { formatDate } from '@angular/common';
import { HttpErrorResponse, provideHttpClient, withXhr } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting, TestRequest } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { environment } from '../../../../environments/environment';
import { Organization } from '../../models/organization';
import { OrganizationEverConnect } from '../../services/organization-ever-connect.service';
import { isLinkCode, OrganizationEverConnectComponent, orgLinkErrorMessage } from './organization-ever-connect.component';

describe('OrganizationEverConnectComponent', () => {
  const url = (id: string) => `${environment.apiEndpoint}/organizations/${id}/ever-connect/link`;
  const acme: Organization = {
    id: 'o1',
    name: 'Acme Translations',
    slug: 'acme',
    status: 'active',
    planCode: 'starter',
    isDefault: false,
    adminsSeeAllProjects: true,
    role: 'owner',
  };
  const unlinked: OrganizationEverConnect = { connected: true, connectionStatus: 'active', link: null };
  const linked: OrganizationEverConnect = {
    connected: true,
    connectionStatus: 'active',
    link: { state: 'active', everOrgId: '01JMQCK0RG000000000000000B', everOrgHandle: 'acme', linkedAt: Date.UTC(2026, 11, 6, 9, 30) },
  };
  let http: HttpTestingController;

  const render = (respond: (req: TestRequest) => void, organization: Organization = acme): ComponentFixture<OrganizationEverConnectComponent> => {
    const fixture = TestBed.createComponent(OrganizationEverConnectComponent);
    fixture.componentRef.setInput('organization', organization);
    fixture.detectChanges();
    respond(http.expectOne(url(organization.id)));
    fixture.detectChanges();
    return fixture;
  };

  const text = (fixture: ComponentFixture<OrganizationEverConnectComponent>) => (fixture.nativeElement.textContent as string).replace(/\s+/g, ' ');
  const testId = (fixture: ComponentFixture<OrganizationEverConnectComponent>, id: string) =>
    fixture.debugElement.query(By.css(`[data-test="${id}"]`));
  const problem = (req: TestRequest, status: number, code: string) =>
    req.flush({ error: { code, message: 'refused' } }, { status, statusText: 'Refused' });

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [OrganizationEverConnectComponent],
      providers: [provideHttpClient(withXhr()), provideHttpClientTesting()],
    });
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('reads link codes as the API does', () => {
    expect(isLinkCode('EVL-TEST-0000-0001')).toBe(true);
    expect(isLinkCode(' evl test 0000 0001 ')).toBe(true);
    expect(isLinkCode('EVC-TEST-0000-0001')).toBe(false);
    expect(isLinkCode('EVL-TEST-0000-000I')).toBe(false);
    expect(isLinkCode('')).toBe(false);
    expect(isLinkCode(null)).toBe(false);
  });

  it('shows nothing where organizations cannot link', () => {
    // Switched off, or the API without the connection module: no route (404)
    let fixture = render(req => problem(req, 404, 'NotFound'));
    expect(text(fixture).trim()).toBe('');
    // The API that serves the web app answers an unknown path with the app's own page (200, not JSON)
    fixture = render(req => req.flush('<!doctype html><html><body><app-root></app-root></body></html>'));
    expect(text(fixture).trim()).toBe('');
  });

  it('says why the organization cannot be connected while the installation is not', () => {
    let fixture = render(req => req.flush({ data: { connected: false, connectionStatus: 'not_connected', link: null } }));
    expect(testId(fixture, 'ever-connect-unavailable').nativeElement.textContent).toContain('Its operator connects it first');
    expect(testId(fixture, 'ever-connect-form')).toBeNull();
    fixture = render(req => req.flush({ data: { connected: false, connectionStatus: 'pending_approval', link: null } }));
    expect(testId(fixture, 'ever-connect-unavailable').nativeElement.textContent).toContain('waits for approval');
  });

  it('says since when the organization is connected, and leaves the date out when there is none', () => {
    const sentence = (fixture: ComponentFixture<OrganizationEverConnectComponent>) =>
      testId(fixture, 'ever-connect-linked').nativeElement.textContent.replace(/\s+/g, ' ').trim();
    // The page shows the date in the browser's time zone
    const since = formatDate(linked.link.linkedAt, 'mediumDate', 'en-US');
    expect(sentence(render(req => req.flush({ data: linked })))).toBe(
      `Acme Translations is connected to the Ever organization ever.co/acme since ${since}. Ever Platform shows Ever Traduora as in use there.`,
    );
    const undated: OrganizationEverConnect = { ...linked, link: { ...linked.link, linkedAt: null } };
    expect(sentence(render(req => req.flush({ data: undated })))).toBe(
      'Acme Translations is connected to the Ever organization ever.co/acme. Ever Platform shows Ever Traduora as in use there.',
    );
  });

  it('connects the organization with a link code', () => {
    const fixture = render(req => req.flush({ data: unlinked }));
    expect(text(fixture)).toContain('Connect to Ever Platform');
    const component = fixture.componentInstance;
    component.form.controls.code.setValue('EVC-TEST-0000-0001');
    expect(component.form.valid).toBe(false);
    component.link();
    http.expectNone(url(acme.id));

    component.form.controls.code.setValue(' evl-test-0000-0001 ');
    component.link();
    const post = http.expectOne(url(acme.id));
    expect(post.request.method).toBe('POST');
    expect(post.request.body).toEqual({ code: 'evl-test-0000-0001' });
    post.flush({ data: linked });
    fixture.detectChanges();
    expect(testId(fixture, 'ever-connect-linked').nativeElement.textContent).toContain('ever.co/acme');
    expect(component.form.controls.code.value).toBe('');
  });

  it("answers the API's refusals with their meaning and reads the state again after a conflict", () => {
    const fixture = render(req => req.flush({ data: unlinked }));
    const component = fixture.componentInstance;
    component.form.controls.code.setValue('EVL-TEST-0000-0001');
    component.link();
    problem(http.expectOne(url(acme.id)), 422, 'code_invalid');
    fixture.detectChanges();
    expect(testId(fixture, 'ever-connect-error').nativeElement.textContent).toContain('a code works for 15 minutes');

    component.link();
    problem(
      http.expectOne(req => req.method === 'POST'),
      409,
      'org_links_unsupported',
    );
    // A conflict: the page reads the state again
    http.expectOne(req => req.method === 'GET').flush({ data: unlinked });
    fixture.detectChanges();
    expect(testId(fixture, 'ever-connect-error').nativeElement.textContent).toContain('only as a whole');
  });

  it('disconnects after a confirmation, and keeps the link when Ever Platform cannot be reached', () => {
    const fixture = render(req => req.flush({ data: linked }));
    const component = fixture.componentInstance;
    component.confirmUnlink = true;
    fixture.detectChanges();
    expect(text(fixture)).toContain('Disconnect Acme Translations from ever.co/acme?');

    component.unlink();
    const failed = http.expectOne(url(acme.id));
    expect(failed.request.method).toBe('DELETE');
    problem(failed, 502, 'platform_unavailable');
    fixture.detectChanges();
    expect(testId(fixture, 'ever-connect-linked')).not.toBeNull();
    expect(testId(fixture, 'ever-connect-error').nativeElement.textContent).toContain('could not be reached');
    expect(testId(fixture, 'ever-connect-error').nativeElement.textContent).toContain('so the link stays');
    expect(testId(fixture, 'ever-connect-error').nativeElement.textContent).not.toContain('Nothing was stored');

    component.unlink();
    http.expectOne(url(acme.id)).flush({ data: unlinked });
    fixture.detectChanges();
    expect(testId(fixture, 'ever-connect-linked')).toBeNull();
    expect(testId(fixture, 'ever-connect-form')).not.toBeNull();
  });

  it('reads the link of another organization when the page is reused for it', () => {
    const fixture = render(req => req.flush({ data: linked }));
    fixture.componentRef.setInput('organization', { ...acme, id: 'o2', name: 'Globex' });
    fixture.detectChanges();
    // Nothing of the previous organization is shown meanwhile
    expect(text(fixture).trim()).toBe('');
    http.expectOne(url('o2')).flush({ data: unlinked });
    fixture.detectChanges();
    expect(text(fixture)).toContain('Connect Globex to your organization on Ever Platform');
    // The same organization again (the store answered a new object) is not read again
    fixture.componentRef.setInput('organization', { ...acme, id: 'o2', name: 'Globex' });
    fixture.detectChanges();
    http.expectNone(url('o2'));
  });

  it('does not keep the next organization waiting for an answer about the previous one', () => {
    const fixture = render(req => req.flush({ data: unlinked }));
    const component = fixture.componentInstance;
    component.form.controls.code.setValue('EVL-TEST-0000-0001');
    component.link();
    const pending = http.expectOne(req => req.method === 'POST');
    fixture.componentRef.setInput('organization', { ...acme, id: 'o2', name: 'Globex' });
    fixture.detectChanges();
    expect(component.busy).toBe(false);
    http.expectOne(url('o2')).flush({ data: unlinked });
    // The answer about the previous organization changes nothing here
    pending.flush({ data: linked });
    fixture.detectChanges();
    expect(testId(fixture, 'ever-connect-linked')).toBeNull();
    expect(testId(fixture, 'ever-connect-form')).not.toBeNull();
    expect(component.busy).toBe(false);
  });

  it('names why Ever Platform does not link this organization by itself', () => {
    const refusal = (status: number, code: string) => new HttpErrorResponse({ status, error: { error: { code } } });
    expect(orgLinkErrorMessage(refusal(409, 'installation_linked'), 'link')).toContain('connected to an Ever organization as a whole');
    expect(orgLinkErrorMessage(refusal(409, 'org_links_refused'), 'link')).toContain('does not connect the organizations of this installation');
    expect(orgLinkErrorMessage(refusal(422, 'tenant_refused'), 'link')).toContain('did not accept this organization');
    expect(orgLinkErrorMessage(refusal(409, 'link_removed'), 'link')).toContain('removed the link this code made while it was being made');
    expect(orgLinkErrorMessage(refusal(409, 'link_removed'), 'link')).not.toContain('nothing is connected');
  });

  it('names the refusal of a removal by Ever Platform', () => {
    const conflict = new HttpErrorResponse({ status: 409, error: { error: { code: 'forbidden' } } });
    expect(orgLinkErrorMessage(conflict, 'unlink')).toContain('did not remove the link');
    const unreachable = new HttpErrorResponse({ status: 502, error: { error: { code: 'platform_unavailable' } } });
    expect(orgLinkErrorMessage(unreachable, 'unlink')).toContain('so the link stays');
    expect(orgLinkErrorMessage(unreachable, 'link')).toContain('Nothing was stored here');
    expect(orgLinkErrorMessage(new HttpErrorResponse({ status: 429 }), 'link')).toContain('Too many attempts');
    expect(orgLinkErrorMessage(new Error('boom'), 'link')).toBe('That did not work. Please try again.');
  });
});

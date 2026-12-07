import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { Store } from '@ngxs/store';
import { BehaviorSubject, of } from 'rxjs';
import { Organization } from '../../models/organization';
import { OrganizationsService } from '../../services/organizations.service';
import { OrganizationSettingsComponent } from './organization-settings.component';

describe('OrganizationSettingsComponent', () => {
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
  /** The organization an upgraded install puts everyone into, with its reserved address */
  const defaultOrganization: Organization = { ...acme, id: 'o0', name: 'My organization', slug: 'default', isDefault: true };

  /** The settings of `organization`, as its page shows them */
  const render = (organization: Organization) => {
    TestBed.configureTestingModule({
      imports: [OrganizationSettingsComponent],
      providers: [
        {
          provide: Store,
          useValue: { select: () => new BehaviorSubject(organization), dispatch: () => of(undefined), selectSnapshot: () => undefined },
        },
        { provide: OrganizationsService, useValue: { members: () => of([]) } },
        { provide: Router, useValue: { navigate: () => Promise.resolve(true) } },
      ],
    });
    TestBed.overrideComponent(OrganizationSettingsComponent, { set: { template: '', imports: [] } });
    const fixture = TestBed.createComponent(OrganizationSettingsComponent);
    fixture.detectChanges();
    return fixture.componentInstance;
  };

  it('lets the default organization keep its reserved address and save a new name', () => {
    const settings = render(defaultOrganization);
    settings.form.controls.name.setValue('Our team');
    expect(settings.form.controls.slug.value).toBe('default');
    expect(settings.form.valid).toBe(true);
  });

  it('refuses a reserved address chosen as a new one', () => {
    const settings = render(acme);
    settings.form.controls.slug.setValue('default');
    expect(settings.form.controls.slug.errors).toEqual({ slug: true });
  });

  it('accepts a new allowed address', () => {
    const settings = render(acme);
    settings.form.controls.slug.setValue('acme-team');
    expect(settings.form.valid).toBe(true);
  });
});

import { NO_ERRORS_SCHEMA } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { FormsModule } from '@angular/forms';
import { Store } from '@ngxs/store';
import { Subject, throwError } from 'rxjs';
import { SelectLocaleComponent } from '../../../shared/components/select-locale/select-locale.component';
import { Payload } from '../../../shared/models/http';
import { IMPORT_FORMATS, ImportResult } from '../../models/import';
import { Locale } from '../../models/locale';
import { Project } from '../../models/project';
import { ImportService } from '../../services/import.service';
import { ImportLocaleComponent } from './import-locale.component';

describe('ImportLocaleComponent', () => {
  const locales: Locale[] = [
    { code: 'de_DE', language: 'German', region: 'Germany' },
    { code: 'en_US', language: 'English', region: 'United States' },
  ];

  // The name assistive tech reads: aria-label wins over a linked <label>.
  const accessibleName = (input: HTMLInputElement): string =>
    input.getAttribute('aria-label') || Array.from(input.labels || [], label => label.textContent.trim()).join(' ');

  // The destination locale picker shows once a file has been chosen.
  const render = (): HTMLElement => {
    TestBed.configureTestingModule({
      imports: [FormsModule],
      declarations: [ImportLocaleComponent, SelectLocaleComponent],
      providers: [
        { provide: ImportService, useValue: {} },
        { provide: Store, useValue: {} },
      ],
      schemas: [NO_ERRORS_SCHEMA],
    });
    const fixture = TestBed.createComponent(ImportLocaleComponent);
    fixture.componentInstance.knownLocales = locales;
    fixture.componentInstance.files = [new File(['{}'], 'de.json')];
    fixture.detectChanges();
    return fixture.nativeElement;
  };

  it('points the destination locale label at its search input', () => {
    const element = render();
    const label = (Array.from(element.querySelectorAll('label')) as HTMLLabelElement[]).find(
      l => l.textContent.trim() === 'Select the destination locale',
    );
    const input: HTMLInputElement = element.querySelector('app-select-locale input');

    expect(label).withContext('no "Select the destination locale" label').toBeDefined();
    expect(input.id).toBeTruthy();
    expect(label.htmlFor).toBe(input.id);
  });

  it('names the destination locale search by its visible label', () => {
    const input: HTMLInputElement = render().querySelector('app-select-locale input');

    expect(accessibleName(input)).toBe('Select the destination locale');
  });

  it('names the destination locale option list', () => {
    const list: HTMLElement = render().querySelector('app-select-locale [role="group"]');

    expect(list.getAttribute('aria-label')).toBe('Destination locale');
  });
});

describe('ImportLocaleComponent import errors', () => {
  const create = (importService: Partial<ImportService>) => {
    TestBed.configureTestingModule({
      imports: [FormsModule],
      declarations: [ImportLocaleComponent, SelectLocaleComponent],
      providers: [
        { provide: ImportService, useValue: importService },
        { provide: Store, useValue: {} },
      ],
      schemas: [NO_ERRORS_SCHEMA],
    });
    spyOn(console, 'error');
    const fixture = TestBed.createComponent(ImportLocaleComponent);
    const component = fixture.componentInstance;
    component.project = { id: 'p1' } as Project;
    component.knownLocales = [{ code: 'de_DE', language: 'German', region: 'Germany' }];
    component.files = [new File(['{}'], 'de.json')];
    fixture.detectChanges();
    return { fixture, component };
  };

  it('shows the error of a failed import as an alert, so screen readers announce it', async () => {
    // The API refuses the file as too large.
    const { fixture, component } = create({ import: () => throwError(() => ({ status: 413 })) });
    expect(fixture.nativeElement.querySelector('[role="alert"]')).toBeNull();

    await component.import();
    fixture.detectChanges();

    const alert: HTMLElement = fixture.nativeElement.querySelector('[role="alert"]');
    expect(alert).withContext('the error is not in a role="alert" element').not.toBeNull();
    expect(alert.textContent).toContain('The file that you are trying to import is too large');
    expect(alert.querySelector('i.material-icons').getAttribute('aria-hidden')).toBe('true');
  });

  it('announces a retry that fails with the same error again, as a new alert', async () => {
    let request: Subject<never>;
    const { fixture, component } = create({ import: () => (request = new Subject<never>()) });
    const failing = component.import();
    request.error({ status: 413 });
    await failing;
    fixture.detectChanges();
    const first: HTMLElement = fixture.nativeElement.querySelector('[role="alert"]');
    expect(first).not.toBeNull();

    const retry = component.import();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[role="alert"]'))
      .withContext('the alert of the first failure is still shown while the retry runs')
      .toBeNull();

    request.error({ status: 413 });
    await retry;
    fixture.detectChanges();
    const second: HTMLElement = fixture.nativeElement.querySelector('[role="alert"]');
    expect(second).not.toBeNull();
    expect(second).not.toBe(first);
    expect(second.textContent).toBe(first.textContent);
  });
});

describe('ImportLocaleComponent moving to another project', () => {
  const german: Locale = { code: 'de_DE', language: 'German', region: 'Germany' };
  const summary: ImportResult = { terms: { added: 3, skipped: 0 }, translations: { upserted: 3 } };

  const website = { id: 'p1', name: 'Website' } as Project;

  // The page of project p0, with a file, its format and a destination locale chosen
  const create = (importService: Partial<ImportService> = {}) => {
    const dispatched: unknown[] = [];
    TestBed.configureTestingModule({
      imports: [FormsModule],
      declarations: [ImportLocaleComponent, SelectLocaleComponent],
      providers: [
        { provide: ImportService, useValue: importService },
        { provide: Store, useValue: { dispatch: (action: unknown) => dispatched.push(action) } },
      ],
      schemas: [NO_ERRORS_SCHEMA],
    });
    const fixture = TestBed.createComponent(ImportLocaleComponent);
    fixture.componentRef.setInput('project', { id: 'p0', name: 'Mobile app' } as Project);
    const component = fixture.componentInstance;
    component.knownLocales = [german];
    chooseFile(component);
    fixture.detectChanges();
    return { fixture, component, dispatched };
  };

  const chooseFile = (component: ImportLocaleComponent) => {
    component.files = [new File(['{}'], 'de.json')];
    component.selectedFormat = IMPORT_FORMATS[3];
    component.selectedLocale = german;
  };

  // An import service whose answers come in the order the test sends them
  const pendingImports = () => {
    const requests: Subject<Payload<ImportResult>>[] = [];
    const importService = {
      import: () => {
        const request = new Subject<Payload<ImportResult>>();
        requests.push(request);
        return request;
      },
    };
    return { importService, requests };
  };

  const answer = (request: Subject<Payload<ImportResult>>) => {
    request.next({ data: summary });
    request.complete();
  };

  it('clears the file, format and locale chosen in the project left', () => {
    const { fixture, component } = create();

    fixture.componentRef.setInput('project', { id: 'p1', name: 'Website' } as Project);
    fixture.detectChanges();

    expect(component.files).toEqual([]);
    expect(component.selectedFormat).toBeUndefined();
    expect(component.selectedLocale).toBeUndefined();
    expect(component.canImport()).toBeFalsy();
  });

  it('clears the summary of an import done in the project left', () => {
    const { fixture, component } = create();
    component.result = summary;
    fixture.detectChanges();

    fixture.componentRef.setInput('project', { id: 'p1', name: 'Website' } as Project);
    fixture.detectChanges();

    expect(component.result).toBeUndefined();
  });

  it('keeps the choices when the project shown is stored again', () => {
    const { fixture, component } = create();

    fixture.componentRef.setInput('project', { id: 'p0', name: 'Mobile app (renamed)' } as Project);
    fixture.detectChanges();

    expect(component.files.length).toBe(1);
    expect(component.selectedLocale).toBe(german);
    expect(component.canImport()).toBeTruthy();
  });

  it('shows nothing of an import into the project left that ends after the move', async () => {
    const { importService, requests } = pendingImports();
    const { fixture, component, dispatched } = create(importService);
    const earlier = component.import();

    fixture.componentRef.setInput('project', website);
    fixture.detectChanges();
    answer(requests[0]);
    await earlier;

    expect(component.result).toBeUndefined();
    expect(dispatched).toEqual([]);
  });

  it('shows no error of an import into the project left that fails after the move', async () => {
    spyOn(console, 'error');
    const { importService, requests } = pendingImports();
    const { fixture, component } = create(importService);
    const earlier = component.import();

    fixture.componentRef.setInput('project', website);
    fixture.detectChanges();
    requests[0].error({ status: 413 });
    await earlier;

    expect(component.errorMessage).toBeUndefined();
  });

  it('keeps an import into the project moved to running while the earlier one ends', async () => {
    const { importService, requests } = pendingImports();
    const { fixture, component } = create(importService);
    const earlier = component.import();
    fixture.componentRef.setInput('project', website);
    fixture.detectChanges();
    chooseFile(component);
    const later = component.import();

    answer(requests[0]);
    await earlier;

    expect(component.loading).toBe(true);
    expect(component.canImport()).toBeFalsy();
    answer(requests[1]);
    await later;
    expect(component.result).toBe(summary);
    expect(component.loading).toBe(false);
  });

  it('lists skipped terms with their reasons in the import summary', () => {
    const { fixture, component } = create();
    component.result = {
      terms: {
        added: 1,
        skipped: 2,
        skippedDetails: [
          { term: 'greeting.hello', reason: 'already_exists' },
          { term: 'greeting.bye', reason: 'duplicate_in_file' },
        ],
      },
      translations: { upserted: 3 },
    };
    fixture.detectChanges();

    const region: HTMLElement = fixture.nativeElement.querySelector('[role="region"]');
    const heading = fixture.nativeElement.querySelector(`#${region.getAttribute('aria-labelledby')}`);
    expect(heading.textContent.trim()).toBe('Skipped terms');
    expect(region.tabIndex).toBe(0);
    region.focus();
    expect(document.activeElement).toBe(region);

    const rows = Array.from(region.querySelectorAll('li'));
    expect(rows.map(row => [row.querySelector('.text-monospace').textContent.trim(), row.querySelector('.badge').textContent.trim()])).toEqual([
      ['greeting.hello', 'Already exists'],
      ['greeting.bye', 'Duplicate in file'],
    ]);
  });
});

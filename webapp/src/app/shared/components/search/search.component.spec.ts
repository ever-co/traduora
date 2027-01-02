import { Component } from '@angular/core';
import { ComponentFixture, TestBed, fakeAsync, tick } from '@angular/core/testing';
import { NgbPaginationModule } from '@ng-bootstrap/ng-bootstrap';
import { BehaviorSubject, of } from 'rxjs';
import { SearchComponent } from './search.component';

// A page that lists items through the search component and keys them by name, like the terms and translations lists
@Component({
  standalone: false,
  template: `
    <app-search [items]="items$" [key]="key" [trackBy]="trackByName">
      <ng-template #searchResultsItem let-item="result">
        <p class="result">{{ item.name }}</p>
      </ng-template>
    </app-search>
  `,
})
class ListPageComponent {
  items$ = new BehaviorSubject([{ name: 'greeting' }, { name: 'farewell' }]);
  key = (item: { name: string }) => item.name;
  trackByName = (_index: number, item: { name: string }) => item.name;
}

describe('SearchComponent in a page', () => {
  it("keeps each row when the list is reloaded with new objects for the same items (the page's trackBy)", fakeAsync(() => {
    TestBed.configureTestingModule({ imports: [NgbPaginationModule], declarations: [SearchComponent, ListPageComponent] });
    const fixture = TestBed.createComponent(ListPageComponent);
    const rows = (): HTMLElement[] => Array.from(fixture.nativeElement.querySelectorAll('p.result'));
    fixture.detectChanges();
    tick(50);
    fixture.detectChanges();
    const before = rows();
    expect(before.map(row => row.textContent.trim())).toEqual(['greeting', 'farewell']);

    // A reload after a save gives new objects: a row being edited must stay the same element
    fixture.componentInstance.items$.next([{ name: 'greeting' }, { name: 'farewell' }]);
    fixture.detectChanges();

    expect(rows().length).toBe(2);
    expect(rows()[0]).toBe(before[0]);
    expect(rows()[1]).toBe(before[1]);
    fixture.destroy();
  }));
});

describe('SearchComponent', () => {
  let fixture: ComponentFixture<SearchComponent>;

  // The text a screen reader reads: subtrees marked aria-hidden are left out.
  const spokenText = (node: Node): string => {
    if (node instanceof Element && node.getAttribute('aria-hidden') === 'true') {
      return '';
    }
    return node.nodeType === Node.TEXT_NODE ? node.textContent : Array.from(node.childNodes, spokenText).join('');
  };

  const render = (placeholder?: string) => {
    TestBed.configureTestingModule({ imports: [NgbPaginationModule], declarations: [SearchComponent] });
    fixture = TestBed.createComponent(SearchComponent);
    const component = fixture.componentInstance;
    component.items = of([{ name: 'greeting' }, { name: 'farewell' }]);
    component.key = item => item.name;
    component.trackBy = (_index, item) => item.name;
    if (placeholder !== undefined) {
      component.placeholder = placeholder;
    }
    fixture.detectChanges();
    // The search box debounces its results
    tick(50);
    fixture.detectChanges();
  };

  const field = (): HTMLInputElement => fixture.nativeElement.querySelector('input');
  const liveRegion = (): HTMLElement => fixture.nativeElement.querySelector('[aria-live]');

  const search = (text: string) => {
    field().value = text;
    field().dispatchEvent(new Event('input'));
    fixture.detectChanges();
    tick(50);
    fixture.detectChanges();
  };

  it('names the search field after its placeholder', fakeAsync(() => {
    render();
    expect(field().getAttribute('aria-label')).toBe('Search...');
    fixture.destroy();

    TestBed.resetTestingModule();
    render('Search terms');
    expect(field().getAttribute('placeholder')).toBe('Search terms');
    expect(field().getAttribute('aria-label')).toBe('Search terms');
    fixture.destroy();
  }));

  it('hides the search icon from assistive tech', fakeAsync(() => {
    render();
    const icon: HTMLElement = fixture.nativeElement.querySelector('.input-group-text i.material-icons');

    expect(icon.textContent.trim()).toBe('search');
    expect(icon.getAttribute('aria-hidden')).toBe('true');
    fixture.destroy();
  }));

  it('has the live region in the page, empty, before anything is searched', fakeAsync(() => {
    render();
    const region = liveRegion();

    expect(region).not.toBeNull();
    expect(region.getAttribute('aria-live')).toBe('polite');
    expect(region.getAttribute('aria-atomic')).toBe('true');
    expect(region.textContent.trim()).toBe('');
    fixture.destroy();
  }));

  it('adds the no-results notice into the live region that was already there, without its icon text', fakeAsync(() => {
    render();
    const region = liveRegion();

    search('nothing-matches');

    expect(liveRegion()).toBe(region);
    expect(region.querySelector('i.material-icons').getAttribute('aria-hidden')).toBe('true');
    expect(spokenText(region).trim()).toBe('Your search yielded no results...');
    fixture.destroy();
  }));

  it('empties the live region again when the search matches, and keeps it in the page', fakeAsync(() => {
    render();
    const region = liveRegion();

    search('nothing-matches');
    search('greet');

    expect(liveRegion()).toBe(region);
    expect(region.textContent.trim()).toBe('');
    fixture.destroy();
  }));

  it('updates pageSize and resets to page 1 when the page size selector changes', fakeAsync(() => {
    render();
    const component = fixture.componentInstance;
    component.page = 3;

    const select: HTMLSelectElement = fixture.nativeElement.querySelector('select[aria-label="Results per page"]');
    expect(select).not.toBeNull();
    expect(Array.from(select.options, opt => opt.value)).toEqual(['10', '25', '50', '100']);

    select.value = '25';
    select.dispatchEvent(new Event('change'));
    fixture.detectChanges();

    expect(component.pageSize).toBe(25);
    expect(component.page).toBe(1);
    fixture.destroy();
  }));

  it('ignores invalid page size values', fakeAsync(() => {
    render();
    const component = fixture.componentInstance;
    component.page = 2;

    component.onPageSizeChange('0');
    expect(component.pageSize).toBe(10);
    expect(component.page).toBe(2);

    component.onPageSizeChange('not-a-number');
    expect(component.pageSize).toBe(10);
    expect(component.page).toBe(2);

    component.onPageSizeChange('12.5');
    expect(component.pageSize).toBe(10);
    expect(component.page).toBe(2);
    fixture.destroy();
  }));
});

import { Component, ContentChild, Input, TemplateRef, ChangeDetectionStrategy } from '@angular/core';
import { BehaviorSubject, Observable } from 'rxjs';
import { debounceTime, distinctUntilChanged, mergeMap, map } from 'rxjs/operators';

@Component({
  standalone: false,
  selector: 'app-search',
  templateUrl: './search.component.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrls: ['./search.component.css'],
})
export class SearchComponent {
  @Input()
  items: Observable<any[]>;

  @Input()
  key: (item: any) => string;

  @Input()
  trackBy: (index: number, item: any) => any = (_index, item) => item;

  @Input()
  pageSize = 10;

  @Input()
  pageSizeOptions = [10, 25, 50, 100];

  @Input()
  placeholder = 'Search...';

  @ContentChild('searchResultsHeader')
  searchResultsHeader: TemplateRef<any>;

  @ContentChild('searchResultsItem')
  searchResultsItem: TemplateRef<any>;

  page = 0;

  searchText = new BehaviorSubject('');
  searchResults$: Observable<any[]> = this.searchText.pipe(
    debounceTime(50),
    distinctUntilChanged(),
    map(search => search.trim().toLowerCase().split(' ')),
    mergeMap(searchTerms =>
      this.items.pipe(
        map(items => {
          if (searchTerms.length === 0) {
            return items;
          }
          return items.filter(item => {
            const value = this.key(item).toLowerCase();
            for (const term of searchTerms) {
              if (value.indexOf(term) === -1) {
                return false;
              }
            }
            return true;
          });
        }),
      ),
    ),
  );

  searchResultsSize$ = this.searchResults$.pipe(map(results => (results ? results.length : 0)));

  onPageSizeChange(value: string | number): void {
    const nextSize = Number(value);
    if (!Number.isInteger(nextSize) || nextSize <= 0) {
      return;
    }
    this.pageSize = nextSize;
    this.page = 1;
  }

  /**
   * The key of a result in the `@for` of the template. `@for` keeps the track function it gets when the view is created,
   * before the inputs are set: given `trackBy` itself it would key on the default (the object), and every reload of the
   * list would rebuild every row, dropping edits in progress. This method reads the `trackBy` input on each call.
   */
  trackResult(index: number, result: unknown): unknown {
    return this.trackBy(index, result);
  }
}

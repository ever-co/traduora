import { ActivatedRouteSnapshot, convertToParamMap } from '@angular/router';
import { Store } from '@ngxs/store';
import { BehaviorSubject, of, throwError } from 'rxjs';
import { Project } from '../../projects/models/project';
import { SetCurrentProject } from '../../projects/stores/projects.state';
import { CanGuard } from './can.guard';

/** A store with `loaded` as the current project, whose project load makes `answer` current (or fails) */
function fakeStore(loaded: Project | undefined, answer: Project | undefined, fails = false) {
  const current$ = new BehaviorSubject<Project | undefined>(loaded);
  const dispatched: unknown[] = [];
  const store = {
    selectSnapshot: () => current$.value,
    select: () => current$.asObservable(),
    dispatch: (action: unknown) => {
      dispatched.push(action);
      if (fails) {
        return throwError(() => ({ status: 404 }));
      }
      current$.next(answer);
      return of(undefined);
    },
  };
  return { guard: new CanGuard(store as unknown as Store), dispatched };
}

/** The import page's route: a child of `:projectId` that does not inherit its parameters */
const importRoute = (projectId: string, roles: string[]) =>
  ({
    data: { roles },
    paramMap: convertToParamMap({}),
    parent: { paramMap: convertToParamMap({ projectId }) },
  }) as unknown as ActivatedRouteSnapshot;

/** What the guard answers at once, or undefined when it has not answered */
function answerOf(guard: CanGuard, route: ActivatedRouteSnapshot): boolean | undefined {
  let answer: boolean | undefined;
  guard.canActivate(route).subscribe(value => (answer = value));
  return answer;
}

const project = (id: string, role: string) => ({ id, name: id, role }) as Project;
const editors = ['admin', 'editor'];

describe('CanGuard', () => {
  it('opens a page on a direct visit, loading its project first', () => {
    const { guard, dispatched } = fakeStore(undefined, project('p1', 'editor'));
    expect(answerOf(guard, importRoute('p1', editors))).toBe(true);
    expect(dispatched).toEqual([new SetCurrentProject('p1')]);
  });

  it('refuses a role the page does not allow', () => {
    const { guard } = fakeStore(undefined, project('p1', 'viewer'));
    expect(answerOf(guard, importRoute('p1', editors))).toBe(false);
  });

  it('refuses when the project cannot be loaded', () => {
    const { guard } = fakeStore(undefined, undefined, true);
    expect(answerOf(guard, importRoute('p1', editors))).toBe(false);
  });

  it('loads the requested project when another one is current', () => {
    const { guard, dispatched } = fakeStore(project('p0', 'admin'), project('p1', 'viewer'));
    expect(answerOf(guard, importRoute('p1', editors))).toBe(false);
    expect(dispatched).toEqual([new SetCurrentProject('p1')]);
  });

  it('uses the project already loaded, without loading it again', () => {
    const { guard, dispatched } = fakeStore(project('p1', 'admin'), undefined);
    expect(answerOf(guard, importRoute('p1', editors))).toBe(true);
    expect(dispatched).toEqual([]);
  });
});

import { ActivatedRouteSnapshot, convertToParamMap } from '@angular/router';
import { Navigate } from '@ngxs/router-plugin';
import { Store } from '@ngxs/store';
import { BehaviorSubject, Observable, of, throwError } from 'rxjs';
import { Project } from '../../projects/models/project';
import { ProjectsService } from '../../projects/services/projects.service';
import { SetCurrentProject } from '../../projects/stores/projects.state';
import { CanGuard } from './can.guard';

/**
 * A guard over a store whose current project is `shown`, and an API that answers `answer` for the project (or fails
 * with `failure`). A project load makes the answered project the current one.
 */
function guardOver(shown: Project | undefined, answer: Project | undefined, failure?: { status: number }) {
  const current$ = new BehaviorSubject<Project | undefined>(shown);
  const dispatched: unknown[] = [];
  const store = {
    selectSnapshot: () => current$.value,
    select: () => current$.asObservable(),
    dispatch: (action: unknown) => {
      dispatched.push(action);
      if (action instanceof SetCurrentProject) {
        current$.next(answer);
      }
      return of(undefined);
    },
  };
  const projects = {
    findOne: (): Observable<Project> => {
      if (failure) {
        return throwError(() => failure);
      }
      return of(answer);
    },
  };
  const guard = new CanGuard(store as unknown as Store, projects as unknown as ProjectsService);
  return { guard, dispatched, current$ };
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
  it('opens a page on a direct visit, loading for the page the project whose role it checked', () => {
    const checked = project('p1', 'editor');
    const { guard, dispatched } = guardOver(undefined, checked);
    expect(answerOf(guard, importRoute('p1', editors))).toBe(true);
    expect(dispatched).toEqual([new SetCurrentProject('p1', checked)]);
  });

  it('refuses a role the page does not allow, without loading the project', () => {
    const { guard, dispatched } = guardOver(undefined, project('p1', 'viewer'));
    expect(answerOf(guard, importRoute('p1', editors))).toBe(false);
    expect(dispatched).toEqual([]);
  });

  it('refuses when the project cannot be read', () => {
    const { guard, dispatched } = guardOver(undefined, undefined, { status: 500 });
    expect(answerOf(guard, importRoute('p1', editors))).toBe(false);
    expect(dispatched).toEqual([]);
  });

  it('sends a missing project to 404', () => {
    const { guard, dispatched } = guardOver(undefined, undefined, { status: 404 });
    expect(answerOf(guard, importRoute('p1', editors))).toBe(false);
    expect(dispatched).toEqual([new Navigate(['404'])]);
  });

  it('leaves the project on screen as it is when a move to another project is refused', () => {
    const shown = project('p0', 'admin');
    const { guard, dispatched, current$ } = guardOver(shown, project('p1', 'viewer'));
    expect(answerOf(guard, importRoute('p1', editors))).toBe(false);
    expect(dispatched).toEqual([]);
    expect(current$.value).toBe(shown);
  });

  it('loads the other project, as checked, when the move is allowed', () => {
    const checked = project('p1', 'editor');
    const { guard, dispatched } = guardOver(project('p0', 'admin'), checked);
    expect(answerOf(guard, importRoute('p1', editors))).toBe(true);
    expect(dispatched).toEqual([new SetCurrentProject('p1', checked)]);
  });

  it('uses the project already loaded, without reading or loading it again', () => {
    const { guard, dispatched } = guardOver(project('p1', 'admin'), undefined, { status: 500 });
    expect(answerOf(guard, importRoute('p1', editors))).toBe(true);
    expect(dispatched).toEqual([]);
  });
});

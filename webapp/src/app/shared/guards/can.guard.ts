import { Injectable } from '@angular/core';
import { ActivatedRouteSnapshot } from '@angular/router';
import { Store } from '@ngxs/store';
import { Observable, of } from 'rxjs';
import { catchError, filter, map, take } from 'rxjs/operators';
import { Project } from '../../projects/models/project';
import { ProjectsState, SetCurrentProject } from '../../projects/stores/projects.state';

/**
 * Lets a project page open for the roles in its route `data.roles`, by the role the person acts with in that project
 * (the effective one the API answers with the project, see `currentProjectRole`), once that project is loaded.
 */
@Injectable({
  providedIn: 'root',
})
export class CanGuard {
  constructor(private store: Store) {}

  canActivate(next: ActivatedRouteSnapshot): Observable<boolean> {
    const roles = (next.data['roles'] || []) as Array<string>;
    const projectId = next.paramMap.get('projectId') ?? next.parent?.paramMap.get('projectId');
    const loaded = this.store.selectSnapshot(ProjectsState.currentProject);
    const otherProject = !!projectId && loaded?.id !== projectId;
    if (otherProject) {
      return this.loadAndCheck(projectId, roles);
    }
    return this.store.select(ProjectsState.currentProject).pipe(
      filter(project => !!project && (!projectId || project.id === projectId)),
      take(1),
      map(project => hasRole(project, roles)),
    );
  }

  /**
   * A direct visit (or a move from another project): the project page that loads the project is created only once this
   * guard answers, so the guard loads it itself. A load that fails answers no; the load sends a missing project to 404.
   */
  private loadAndCheck(projectId: string, roles: Array<string>): Observable<boolean> {
    return this.store.dispatch(new SetCurrentProject(projectId)).pipe(
      map(() => {
        const project = this.store.selectSnapshot(ProjectsState.currentProject);
        const isRequested = project?.id === projectId;
        return isRequested && hasRole(project, roles);
      }),
      catchError(() => of(false)),
    );
  }
}

function hasRole(project: Project, roles: Array<string>): boolean {
  return !!project.role && roles.includes(project.role);
}

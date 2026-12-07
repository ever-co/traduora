import { Injectable } from '@angular/core';
import { ActivatedRouteSnapshot } from '@angular/router';
import { Navigate } from '@ngxs/router-plugin';
import { Store } from '@ngxs/store';
import { Observable, of } from 'rxjs';
import { catchError, filter, map, switchMap, take } from 'rxjs/operators';
import { Project } from '../../projects/models/project';
import { ProjectsService } from '../../projects/services/projects.service';
import { ProjectsState, SetCurrentProject } from '../../projects/stores/projects.state';

/**
 * Lets a project page open for the roles in its route `data.roles`, by the role the person acts with in that project
 * (the effective one the API answers with the project, see `currentProjectRole`), once that project is loaded.
 */
@Injectable({
  providedIn: 'root',
})
export class CanGuard {
  constructor(
    private store: Store,
    private projects: ProjectsService,
  ) {}

  canActivate(next: ActivatedRouteSnapshot): Observable<boolean> {
    const roles = (next.data['roles'] || []) as Array<string>;
    const projectId = next.paramMap.get('projectId') ?? next.parent?.paramMap.get('projectId');
    const loaded = this.store.selectSnapshot(ProjectsState.currentProject);
    const otherProject = !!projectId && loaded?.id !== projectId;
    if (otherProject) {
      return this.checkThenLoad(projectId, roles);
    }
    return this.store.select(ProjectsState.currentProject).pipe(
      filter(project => !!project && (!projectId || project.id === projectId)),
      take(1),
      map(project => hasRole(project, roles)),
    );
  }

  /**
   * A direct visit, or a move from another project: the project page that loads the project is created only once this
   * guard answers. The role is read first, so a refused visit leaves the project on screen as it is; an allowed one
   * loads the project for the page. A missing project goes to 404, as the page's own load sends it.
   */
  private checkThenLoad(projectId: string, roles: Array<string>): Observable<boolean> {
    return this.projects.findOne(projectId).pipe(
      switchMap(project => {
        if (!hasRole(project, roles)) {
          return of(false);
        }
        return this.loadChecked(project);
      }),
      catchError(error => {
        if (error?.status === 404) {
          this.store.dispatch(new Navigate(['404']));
        }
        return of(false);
      }),
    );
  }

  /**
   * The plan is read here too, before the project reaches the store: a navigation cancelled while a read runs stops
   * this guard, and so leaves the project on screen as it is
   */
  private loadChecked(project: Project): Observable<boolean> {
    return this.projects.findPlan(project.id).pipe(
      switchMap(plan => this.store.dispatch(new SetCurrentProject(project.id, { ...project, plan }))),
      map(() => true),
    );
  }
}

function hasRole(project: Project, roles: Array<string>): boolean {
  return !!project.role && roles.includes(project.role);
}

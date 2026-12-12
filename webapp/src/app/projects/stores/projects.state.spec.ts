import { TestBed } from '@angular/core/testing';
import { NgxsModule, Store } from '@ngxs/store';
import { Observable, of, Subject } from 'rxjs';
import { Plan } from '../models/plan';
import { Project } from '../models/project';
import { ProjectStats } from '../models/project-stats';
import { ProjectStatsService } from '../services/project-stats.service';
import { ProjectsService } from '../services/projects.service';
import { ProjectsState, SetCurrentProject } from './projects.state';

describe('ProjectsState loading the current project', () => {
  const plan = { code: 'open-source', name: 'Open source', maxStrings: '1000' } as Plan;
  let store: Store;
  let reads: string[];
  let projectRead: () => Observable<Project>;

  beforeEach(() => {
    reads = [];
    projectRead = () => of({ id: 'p1', name: 'p1', role: 'viewer' } as Project);
    TestBed.configureTestingModule({
      imports: [NgxsModule.forRoot([ProjectsState])],
      providers: [
        {
          provide: ProjectsService,
          useValue: {
            findOne: (id: string) => {
              reads.push(`project ${id}`);
              return projectRead();
            },
            findPlan: (id: string) => {
              reads.push(`plan ${id}`);
              return of(plan);
            },
          },
        },
        { provide: ProjectStatsService, useValue: { getStats: () => of({} as ProjectStats) } },
      ],
    });
    store = TestBed.inject(Store);
  });

  const currentProject = () => store.selectSnapshot(ProjectsState.currentProject);

  it('stores the project and plan a guard read, at once, without reading them again', () => {
    store.dispatch(new SetCurrentProject('p1', { id: 'p1', name: 'p1', role: 'editor', plan } as Project));
    expect(reads).toEqual([]);
    expect(currentProject().role).toBe('editor');
    expect(currentProject().plan).toBe(plan);
  });

  it('keeps the project a guard stored when a load started before it ends', () => {
    const earlierRead = new Subject<Project>();
    projectRead = () => earlierRead;
    store.dispatch(new SetCurrentProject('p0')).subscribe({ error: () => undefined });
    store.dispatch(new SetCurrentProject('p1', { id: 'p1', name: 'p1', role: 'editor', plan } as Project));
    earlierRead.next({ id: 'p0', name: 'p0', role: 'admin' } as Project);
    earlierRead.complete();
    expect(currentProject().id).toBe('p1');
  });

  it('reads the project and its plan when no guard read them', () => {
    store.dispatch(new SetCurrentProject('p1'));
    expect(reads).toEqual(['project p1', 'plan p1']);
    expect(currentProject().role).toBe('viewer');
    expect(currentProject().plan).toBe(plan);
  });
});

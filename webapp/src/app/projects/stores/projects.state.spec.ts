import { TestBed } from '@angular/core/testing';
import { NgxsModule, Store } from '@ngxs/store';
import { of } from 'rxjs';
import { Plan } from '../models/plan';
import { Project } from '../models/project';
import { ProjectStats } from '../models/project-stats';
import { ProjectStatsService } from '../services/project-stats.service';
import { ProjectsService } from '../services/projects.service';
import { ProjectsState, SetCurrentProject } from './projects.state';

describe('ProjectsState loading the current project', () => {
  const plan = { code: 'open-source' } as Plan;
  let store: Store;
  let reads: string[];
  let readAnswer: Project;

  beforeEach(() => {
    reads = [];
    readAnswer = { id: 'p1', name: 'p1', role: 'viewer' } as Project;
    TestBed.configureTestingModule({
      imports: [NgxsModule.forRoot([ProjectsState])],
      providers: [
        {
          provide: ProjectsService,
          useValue: {
            findOne: (id: string) => {
              reads.push(id);
              return of({ ...readAnswer });
            },
            findPlan: () => of(plan),
          },
        },
        { provide: ProjectStatsService, useValue: { getStats: () => of({} as ProjectStats) } },
      ],
    });
    store = TestBed.inject(Store);
  });

  const currentProject = () => store.selectSnapshot(ProjectsState.currentProject);

  it('stores the project a guard checked, with the role it checked, without reading it again', () => {
    store.dispatch(new SetCurrentProject('p1', { id: 'p1', name: 'p1', role: 'editor' } as Project));
    expect(reads).toEqual([]);
    expect(currentProject().role).toBe('editor');
    expect(currentProject().plan).toBe(plan);
  });

  it('reads the project when no guard checked it', () => {
    store.dispatch(new SetCurrentProject('p1'));
    expect(reads).toEqual(['p1']);
    expect(currentProject().role).toBe('viewer');
    expect(currentProject().plan).toBe(plan);
  });
});

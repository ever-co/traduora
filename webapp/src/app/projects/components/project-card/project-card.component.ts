import { Component, Input, ChangeDetectionStrategy } from '@angular/core';
import { Project } from '../../models/project';

@Component({
  standalone: false,
  selector: 'app-project-card',
  templateUrl: './project-card.component.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrls: ['./project-card.component.css'],
})
export class ProjectCardComponent {
  @Input()
  project: Project;
}

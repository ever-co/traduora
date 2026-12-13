import { animate, state, style, transition, trigger } from '@angular/animations';
import { Component, Input, ChangeDetectionStrategy } from '@angular/core';

@Component({
  standalone: false,
  selector: 'app-loading-indicator',
  templateUrl: './loading-indicator.component.html',
  styleUrls: ['./loading-indicator.component.css'],
  changeDetection: ChangeDetectionStrategy.Eager,
  animations: [
    trigger('enterLeave', [
      state('true', style({ opacity: '1' })),
      state('false', style({ opacity: '0' })),
      transition('false <=> true', animate(100)),
    ]),
  ],
})
export class LoadingIndicatorComponent {
  @Input()
  enabled = true;
}

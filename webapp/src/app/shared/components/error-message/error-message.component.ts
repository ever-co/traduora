import { Component, Input, ChangeDetectionStrategy } from '@angular/core';

@Component({
  standalone: false,
  selector: 'app-error-message',
  templateUrl: './error-message.component.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrls: ['./error-message.component.css'],
})
export class ErrorMessageComponent {
  @Input()
  message: string;
}

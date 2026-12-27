import { Component, ChangeDetectionStrategy } from '@angular/core';
import { Select, Store } from '@ngxs/store';
import { BehaviorSubject, Observable } from 'rxjs';
import { map, switchMap, tap } from 'rxjs/operators';
import { User } from '../../../auth/models/user';
import { AuthState, Logout } from '../../../auth/stores/auth.state';
import { EverPlatformService } from '../../../ever-platform/services/ever-platform.service';
import { OperatorService, OperatorStatus } from '../../../operator/services/operator.service';

@Component({
  standalone: false,
  selector: 'app-bar',
  templateUrl: './app-bar.component.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrls: ['./app-bar.component.css'],
})
export class AppBarComponent {
  @Select(AuthState.user)
  user$: Observable<User>;

  /** The Ever Platform page is listed only for the operator of the installation, when an Ever Platform module is loaded. */
  everPlatform$: Observable<boolean>;

  /** The operator console is listed only for the installation's operators, in SaaS mode. */
  operator$: Observable<boolean>;

  /** What the last operator check said; a failed one is asked again when the menu opens */
  private operatorStatus: OperatorStatus | undefined;
  private readonly checkOperator$ = new BehaviorSubject<void>(undefined);

  constructor(
    private store: Store,
    everPlatform: EverPlatformService,
    operator: OperatorService,
  ) {
    this.everPlatform$ = everPlatform.pages().pipe(map(pages => !!pages));
    this.operator$ = this.checkOperator$.pipe(
      switchMap(() => operator.status()),
      tap(status => (this.operatorStatus = status)),
      map(status => status === 'operator'),
    );
  }

  /** The menu opened: an operator check that failed (not a "no") is asked again, so the entry comes back */
  menuOpened(open: boolean): void {
    if (open && this.operatorStatus === 'unknown') {
      this.checkOperator$.next();
    }
  }

  logout() {
    this.store.dispatch(new Logout());
  }
}

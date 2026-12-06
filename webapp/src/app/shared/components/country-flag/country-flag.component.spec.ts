import { CountryFlagComponent } from './country-flag.component';

describe('CountryFlagComponent', () => {
  let component: CountryFlagComponent;

  beforeEach(() => {
    component = new CountryFlagComponent();
  });

  it('uses Iran as the default country for Persian', () => {
    expect(component.localeIconCode('fa')).toBe('ir');
  });

  it('reads the country from a regional Persian locale', () => {
    expect(component.localeIconCode('fa_IR')).toBe('ir');
  });
});

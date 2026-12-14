import { FormControl } from '@angular/forms';
import { listStateFromParams, MAX_PAGE, pageFromParam, reasonLength, reasonValidator } from './operator';

describe('operator model', () => {
  it('counts a reason as the API does: trimmed, in characters', () => {
    expect(reasonLength('  abc  ')).toBe(3);
    // Two emoji are two characters (four UTF-16 units): too short for the API, so too short here
    expect(reasonLength('👍👍')).toBe(2);
    expect(reasonValidator(new FormControl('👍👍'))).toEqual({ reasonShort: true });
    expect(reasonValidator(new FormControl('👍👍a'))).toBeNull();
    expect(reasonValidator(new FormControl(' ' + 'a'.repeat(500)))).toBeNull();
    expect(reasonValidator(new FormControl('a'.repeat(501)))).toEqual({ reasonLong: true });
  });

  it('keeps a search of the address to 100 characters, never cutting one in half', () => {
    const q = 'a'.repeat(99) + '👍' + 'b';
    const state = listStateFromParams({ get: name => (name === 'q' ? q : null) });
    expect(state.q).toBe('a'.repeat(99) + '👍');
    // Encodable as a query parameter, which a lone surrogate is not
    expect(() => encodeURIComponent(state.q)).not.toThrow();
  });

  it('keeps pages within what the API answers', () => {
    expect(pageFromParam('2')).toBe(2);
    expect(pageFromParam('1000000')).toBe(MAX_PAGE);
    for (const value of [null, '', '0', '-3', '1.5', 'x']) {
      expect(pageFromParam(value)).withContext(String(value)).toBe(1);
    }
    expect(listStateFromParams({ get: name => (name === 'page' ? '1000000' : null) }).page).toBe(MAX_PAGE);
  });
});

/**
 * The two new manager screens must survive having no backend.
 *
 * A browser preview (and a signed-out user, and a failed IPC call) all end in
 * the same place: the screen says what is missing instead of inventing a
 * number. A fake till total is worse than no total.
 */
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import DayBook from './DayBook';
import StockCount from './StockCount';

const notify = () => undefined;

describe('the day book and the stock count without a backend', () => {
  it('tells the user to sign in rather than inventing takings', () => {
    render(<DayBook sessionToken="" lang="en" notify={notify} />);
    expect(screen.getByText(/sign in to see the day book/i)).toBeTruthy();
  });

  it('says the same in Arabic', () => {
    render(<DayBook sessionToken="" lang="ar" notify={notify} />);
    expect(screen.getByText(/سجّل الدخول لعرض دفتر اليوم/)).toBeTruthy();
  });

  it('asks for a sign-in on the stock count too', () => {
    render(<StockCount sessionToken="" lang="en" notify={notify} />);
    expect(screen.getByText(/sign in/i)).toBeTruthy();
  });
});

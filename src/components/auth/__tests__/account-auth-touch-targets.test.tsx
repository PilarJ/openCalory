import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { AccountAuthCard } from '../account-auth-card';
import { DeviceDataLossConfirm } from '../device-data-loss-confirm';

/**
 * jsdom has no layout, so the 44 px touch target (WCAG 2.5.8 / issue #4) is asserted as a
 * class contract: every text button must opt into `pointer-coarse:min-h-11`. The real 390 px
 * bounding boxes were measured in headless Chromium (see the PR description).
 */
const TOUCH_CLASS = 'pointer-coarse:min-h-11';

function expectTouchTarget(button: HTMLElement) {
  expect(button.className, button.textContent ?? '').toContain(TOUCH_CLASS);
}

describe('auth card touch targets', () => {
  afterEach(cleanup);

  it('gives every sign-in control a 44 px coarse-pointer height', () => {
    render(<AccountAuthCard />);
    const buttons = screen.getAllByRole('button');
    expect(buttons.map((b) => b.textContent)).toEqual(['Create an account', 'Sign in']);
    buttons.forEach(expectTouchTarget);
  });

  it('keeps the 44 px height after switching to registration', () => {
    render(<AccountAuthCard />);
    fireEvent.click(screen.getByRole('button', { name: 'Create an account' }));
    const buttons = screen.getAllByRole('button');
    expect(buttons.map((b) => b.textContent)).toEqual([
      'I already have an account',
      'Create account',
    ]);
    buttons.forEach(expectTouchTarget);
  });

  it('gives the data-loss confirmation buttons a 44 px coarse-pointer height', () => {
    render(
      <DeviceDataLossConfirm
        action="Signing in"
        records={2}
        reason="Test."
        confirmLabel="Delete and sign in"
        cancelLabel="Cancel"
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    const buttons = screen.getAllByRole('button');
    expect(buttons).toHaveLength(2);
    buttons.forEach(expectTouchTarget);
  });
});

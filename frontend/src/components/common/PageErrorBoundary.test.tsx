import { expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { PageErrorBoundary } from './PageErrorBoundary';

function Broken(): never {
  throw new Error('broken page');
}

it('keeps a failing page to itself and recovers when another page opens', () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const { rerender } = render(<PageErrorBoundary resetKey="/a"><Broken /></PageErrorBoundary>);
  expect(screen.getByText('This page couldn’t be shown')).toBeInTheDocument();
  rerender(<PageErrorBoundary resetKey="/b"><p>fine</p></PageErrorBoundary>);
  expect(screen.getByText('fine')).toBeInTheDocument();
  log.mockRestore();
});

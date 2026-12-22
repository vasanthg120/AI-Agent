import { Component, type ErrorInfo, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  /** What to show instead of the part that failed; gets a retry that renders it again. */
  fallback: (retry: () => void) => ReactNode;
  children: ReactNode;
  /** When this changes (another page was opened), a failed part is rendered again. */
  resetKey?: string;
}

// Keeps a rendering error inside the part of the page that failed. Without
// one, React unmounts the whole app and leaves a blank page.
export class ErrorBoundary extends Component<ErrorBoundaryProps, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Rendering failed:', error, info.componentStack);
  }

  componentDidUpdate(previous: ErrorBoundaryProps) {
    if (this.state.failed && previous.resetKey !== this.props.resetKey) this.setState({ failed: false });
  }

  render() {
    if (this.state.failed) return this.props.fallback(() => this.setState({ failed: false }));
    return this.props.children;
  }
}

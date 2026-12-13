import { Component, type ErrorInfo, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  /** What to show instead of the part that failed; gets a retry that renders it again. */
  fallback: (retry: () => void) => ReactNode;
  children: ReactNode;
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

  render() {
    if (this.state.failed) return this.props.fallback(() => this.setState({ failed: false }));
    return this.props.children;
  }
}

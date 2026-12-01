import { Component, type ErrorInfo, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
  componentStack: string;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = {
      hasError: false,
      error: null,
      componentStack: '',
    };
  }

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return {
      hasError: true,
      error,
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    this.setState({
      error,
      componentStack: info.componentStack || '',
    });
    console.error('NOVA UI ErrorBoundary caught an error:', error, info);
  }

  private handleReload = () => {
    if (typeof window !== 'undefined') {
      window.location.reload();
    }
  };

  private handleResetSession = () => {
    try {
      localStorage.removeItem('nova_ai_user_id_v1');
      localStorage.removeItem('nova_ai_session_token_v1');
    } catch {
      // ignore storage errors
    }
    this.handleReload();
  };

  render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const message =
      this.state.error?.message || 'An unexpected rendering error occurred.';
    const stack =
      this.state.error?.stack || this.state.componentStack || '';

    return (
      <div
        role="alert"
        className="min-h-[100dvh] w-full bg-[#05070a] text-white flex items-center justify-center p-5 overflow-auto"
      >
        <div className="w-full max-w-xl rounded-3xl border border-rose-400/35 bg-[#0d131b] p-6 shadow-[0_24px_80px_rgba(0,0,0,0.65)]">
          <div className="inline-flex items-center gap-2 rounded-full border border-rose-400/30 bg-rose-500/15 px-3 py-1 text-xs font-semibold text-rose-200 mb-4">
            Runtime Recovery
          </div>
          <h1 className="text-xl sm:text-2xl font-semibold text-white mb-2">
            NOVA encountered a display error
          </h1>
          <p className="text-sm text-slate-300 mb-4 leading-relaxed">
            Instead of showing a blank screen, the exact error details are shown below:
          </p>

          <div className="rounded-2xl border border-rose-400/25 bg-black/50 p-4 mb-4">
            <p className="text-sm font-mono text-rose-200 break-words select-text">
              {message}
            </p>
          </div>

          {stack && (
            <details className="mb-5 rounded-2xl border border-white/10 bg-black/35 p-3">
              <summary className="cursor-pointer text-xs font-medium text-slate-300 select-none">
                Technical stack trace
              </summary>
              <pre className="mt-2 max-h-48 overflow-auto text-[11px] leading-relaxed font-mono text-slate-400 whitespace-pre-wrap break-words select-text">
                {stack}
              </pre>
            </details>
          )}

          <div className="flex flex-wrap gap-3">
            <button
              type="button"
              onClick={this.handleReload}
              className="px-4 py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-sm font-semibold transition-colors cursor-pointer"
            >
              Reload App
            </button>
            <button
              type="button"
              onClick={this.handleResetSession}
              className="px-4 py-2.5 rounded-xl bg-white/10 hover:bg-white/15 border border-white/15 text-white text-sm font-medium transition-colors cursor-pointer"
            >
              Reset Local Session & Reload
            </button>
          </div>
        </div>
      </div>
    );
  }
}

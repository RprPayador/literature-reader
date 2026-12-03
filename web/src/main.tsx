import React from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import { App } from './App.js';

interface ErrorBoundaryState {
  error: Error | null;
}

class ViewerErrorBoundary extends React.Component<{ children: React.ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error('[PDF Reader] Render crash:', error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      return (
        <div
          style={{
            padding: 20,
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
            color: 'var(--text-primary)',
            background: 'var(--bg-primary)',
            height: '100vh',
          }}
        >
          <div style={{ fontWeight: 700, color: 'var(--text-danger)' }}>PDF Reader 渲染遇到异常</div>
          <pre
            style={{
              fontSize: 12,
              background: 'var(--bg-secondary)',
              padding: 10,
              borderRadius: 6,
              overflow: 'auto',
              margin: 0,
            }}
          >
            {this.state.error.message}
          </pre>
          <div>
            <button
              className="icon-btn primary"
              onClick={() => this.setState({ error: null })}
            >
              重试恢复界面
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <ViewerErrorBoundary>
        <App />
      </ViewerErrorBoundary>
    </React.StrictMode>,
  );
}

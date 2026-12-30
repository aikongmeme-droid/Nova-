import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import './index.css';
import { initNovaWebViewVoice } from './utils/novaWebViewVoice';

function renderStartupErrorScreen(errorLike: unknown): void {
  const rootEl = document.getElementById('root');
  if (!rootEl || rootEl.childElementCount > 0) return;
  const message =
    errorLike instanceof Error
      ? errorLike.message
      : typeof errorLike === 'string'
        ? errorLike
        : 'Unknown startup error';

  const container = document.createElement('div');
  container.style.cssText =
    'min-height:100dvh;width:100%;background:#05070a;color:#fff;display:flex;align-items:center;justify-content:center;padding:24px;font-family:system-ui,-apple-system,sans-serif;';

  const card = document.createElement('div');
  card.style.cssText =
    'max-width:540px;width:100%;background:#0d131b;border:1px solid rgba(251,113,133,0.35);border-radius:20px;padding:24px;';

  const title = document.createElement('h1');
  title.textContent = 'NOVA startup error';
  title.style.cssText = 'font-size:20px;font-weight:600;margin:0 0 12px 0;';

  const msg = document.createElement('pre');
  msg.textContent = message;
  msg.style.cssText =
    'background:rgba(0,0,0,0.5);border:1px solid rgba(255,255,255,0.12);border-radius:12px;padding:12px;color:#fecdd3;font-size:13px;white-space:pre-wrap;word-break:break-word;margin:0 0 16px 0;';

  const btn = document.createElement('button');
  btn.textContent = 'Reload';
  btn.style.cssText =
    'background:#10b981;color:#020617;border:none;border-radius:10px;padding:10px 16px;font-weight:600;cursor:pointer;';
  btn.onclick = () => window.location.reload();

  card.append(title, msg, btn);
  container.append(card);
  rootEl.replaceChildren(container);
}

if (typeof window !== 'undefined') {
  initNovaWebViewVoice();
  window.addEventListener('error', (event) => {
    renderStartupErrorScreen(event.error || event.message);
  });
  window.addEventListener('unhandledrejection', (event) => {
    renderStartupErrorScreen(event.reason);
  });
}

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('Root mount element (#root) was not found in index.html');
}

createRoot(rootElement).render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>
);

import { queryClient, CACHE_MAX_AGE_MS } from './lib/queryClient';
import './polyfills';
import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { Capacitor } from '@capacitor/core';

if (Capacitor.getPlatform() === 'ios') document.documentElement.classList.add('ios-app');

import { QueryClient } from '@tanstack/react-query';
import { PersistQueryClientProvider } from '@tanstack/react-query-persist-client';
import { indexedDBPersister } from './lib/queryPersister';
import { logError } from './lib/supabase';
import { ErrorBoundary } from './components/ErrorBoundary';

// Sentry.init() e PostHog.init() fazem trabalho de instrumentação (wrap de
// fetch/history/console, etc.) que não precisa acontecer antes da primeira
// pintura. Adiado pro primeiro idle — tira ~100-150ms de main thread do boot
// (ajuda TBT/INP). Erros muito precoces ainda caem nos listeners globais
// abaixo (que gravam em audit_logs).
//
// Sentry entra como legítimo interesse (estabilidade/segurança, first-party) —
// carrega sempre. PostHog é "análise": só depois do aceite no banner de cookies.
// A tag do Google Ads carrega sempre, mas em Consent Mode (tudo negado até o aceite;
// ela mesma acompanha mudanças de consentimento — ver lib/googleAds.ts).
// Se o usuário aceitar mais tarde, o subscribe abaixo dispara o init na hora.
const initTelemetry = () => {
  import('./lib/sentry').then((m) => m.initSentry());
  import('./lib/posthog').then((m) => m.initPostHog());
  import('./lib/googleAds').then((m) => m.initGoogleAds());
  import('./lib/attribution').then((m) => m.captureAttribution());
  import('./lib/cookieConsent').then((m) => {
    const unsub = m.subscribeConsent(() => {
      if (m.hasAnalyticsConsent()) {
        unsub();
        import('./lib/posthog').then((p) => p.initPostHog());
      }
    });
  });
};
if (typeof window !== 'undefined') {
  if ('requestIdleCallback' in window) {
    (window as any).requestIdleCallback(initTelemetry, { timeout: 3000 });
  } else {
    setTimeout(initTelemetry, 1500);
  }
}


// PersistQueryClientProvider (em vez de persistQueryClient solto): as telas só
// montam as consultas DEPOIS de o cache salvo no aparelho ser restaurado. Antes,
// a restauração (assíncrona) corria em paralelo com a primeira consulta, que
// achava o cache vazio — online baixava tudo de novo, offline devolvia lista
// vazia, e os dados só "apareciam" ~15s depois.
const persistOptions = {
  persister: indexedDBPersister,
  // Navegador: descarta o cache salvo antes da paginação (parava em 1000 linhas).
  // Nos apps fica como está: lá o cache é o modo offline e o Sincronizar o renova.
  buster: Capacitor.isNativePlatform() ? '' : 'todas-as-linhas-1',
  maxAge: CACHE_MAX_AGE_MS, // apps: 5 anos ("música baixada"); navegador: 7 dias
  dehydrateOptions: {
    shouldDehydrateQuery: (query: { queryKey: readonly unknown[]; state: { status: string } }) => {
      // Cache everything successfully fetched to enable full offline support in IndexedDB.
      // Exceção: telas do admin (queryKey 'admin_*') mostram dado ao vivo; guardar
      // no aparelho fazia a Ficha Completa exibir "último acesso" velho.
      if (typeof query.queryKey[0] === 'string' && query.queryKey[0].startsWith('admin_')) return false;
      return query.state.status === 'success';
    }
  }
};
// Register Global Error Listeners for Telemetry
if (typeof window !== 'undefined') {
  window.addEventListener('error', (event) => {
    // Avoid double logging if event has no error details
    const err = event.error || event.message || 'Erro de script desconhecido';
    logError(err, 'global_error_listener');
  });

  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason || 'Rejeição de Promise sem motivo especificado';
    logError(reason, 'global_unhandled_rejection');
  });

  // Falha ao precarregar um chunk após novo deploy (assets antigos sumiram):
  // recarrega uma vez para pegar o index.html novo. Guard evita loop infinito.
  window.addEventListener('vite:preloadError', (event) => {
    event.preventDefault();
    if (!sessionStorage.getItem('rm_chunk_reload')) {
      sessionStorage.setItem('rm_chunk_reload', '1');
      window.location.reload();
    }
  });

  // Registra o service worker só no site publicado (não no dev server, nem
  // dentro do app Android/iOS — lá quem cuida de offline é o Capacitor).
  // Sem um service worker, o manifest.json não bastava pro navegador oferecer
  // "Instalar app" — o site tinha a cara de PWA mas não era instalável de
  // verdade. Import dinâmico do Capacitor evita pesar o boot de quem só quer
  // o site.
  if (import.meta.env.PROD && 'serviceWorker' in navigator) {
    import('@capacitor/core').then(({ Capacitor }) => {
      if (!Capacitor.isNativePlatform()) {
        navigator.serviceWorker.register('/sw.js').catch(() => {});
      }
    });
  }
}

const ErrorFallback = () => (
  <div className="flex flex-col items-center justify-center min-h-screen gap-4 px-6 text-center bg-slate-50">
    <p className="text-lg font-black text-slate-900">Ops, algo deu errado.</p>
    <p className="text-sm text-slate-500 max-w-sm">
      Já registramos o problema. Tente recarregar a página — se persistir, fale com o suporte.
    </p>
    <button
      onClick={() => window.location.reload()}
      className="px-6 py-3 bg-emerald-600 text-white rounded-2xl font-black uppercase text-xs tracking-widest"
    >
      Recarregar
    </button>
  </div>
);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary fallback={<ErrorFallback />}>
      <PersistQueryClientProvider client={queryClient} persistOptions={persistOptions}>
        <App />
      </PersistQueryClientProvider>
    </ErrorBoundary>
  </StrictMode>,
);

import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { BACKFILL_EVENT, runGeocodeBackfill } from '../lib/geocodeBackfill';
import { STARTUP_DEFER_MS } from '../lib/startupDefer';

/** Continua a localização dos clientes importados: ao abrir o app, ao voltar a
 *  internet e logo depois de uma importação. */
export function useGeocodeBackfill(userId?: string) {
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!userId) return;
    const controller = new AbortController();
    const refresh = () => void queryClient.invalidateQueries({ queryKey: ['clients'] });

    const run = async () => {
      const summary = await runGeocodeBackfill(userId, controller.signal, refresh).catch(() => null);
      if (!summary || controller.signal.aborted) return;
      if (summary.located > 0) refresh();
      if (summary.missing > 0) {
        toast.warning(`${summary.missing} cliente(s) ficaram sem localização no mapa.`, {
          description: `${summary.located} localizado(s). Confira o endereço dos que faltam.`,
          duration: 10_000,
        });
      } else if (summary.located > 0) {
        toast.success(`${summary.located} cliente(s) localizados no mapa.`);
      }
    };

    const first = setTimeout(run, STARTUP_DEFER_MS);
    window.addEventListener(BACKFILL_EVENT, run);
    window.addEventListener('online', run);
    return () => {
      controller.abort();
      clearTimeout(first);
      window.removeEventListener(BACKFILL_EVENT, run);
      window.removeEventListener('online', run);
    };
  }, [userId, queryClient]);
}

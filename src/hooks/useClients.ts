import { useMemo } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';
import { useSettings } from '../contexts/SettingsContext';
import { computeClientAlerts, clientGroupKey, OrderLike, DismissalLike } from '../lib/clientAlerts';
import { offlineCache, CacheKeys } from '../lib/offlineCache';
import { Client, Alert } from '../types';
import { fetchAllRows } from '../lib/fetchAllRows';

export function useClients() {
  const { user } = useAuth();
  const { settings } = useSettings();
  const queryClient = useQueryClient();

  // Carteira "crua": só os dados do cliente, sem alerta calculado.
  const clientsQuery = useQuery({
    queryKey: ['clients', user?.id],
    queryFn: async () => {
      if (!user) return [] as Client[];

      // 1. Get current cached clients
      const cachedClients = queryClient.getQueryData<Client[]>(['clients', user.id]) || [];

      // Sem internet, nem tenta a rede — devolve o que já está em cache (o
      // persister do React Query já reidrata isso do IndexedDB no boot).
      // Sem esse corte, toda montagem da página (Mapa, CRM) offline disparava
      // uma chamada ao Supabase fadada a falhar antes de mostrar qualquer coisa.
      if (!offlineCache.isOnline()) return cachedClients.length ? cachedClients : (offlineCache.get<Client[]>(CacheKeys.CLIENTS) || []);

      let maxUpdatedAt = '1970-01-01T00:00:00.000Z';
      if (cachedClients.length > 0) {
        cachedClients.forEach(c => {
          if (c.updated_at && c.updated_at > maxUpdatedAt) {
            maxUpdatedAt = c.updated_at;
          }
        });
      }

      // 2. Fetch ALL current IDs to handle hard-deletions — só precisa disso
      // quando já existe cache pra "podar": num primeiro load (cache vazio)
      // não tem nada pra remover, e a query delta abaixo já traz tudo mesmo,
      // então esse round-trip inteiro é dispensável nesse caso.
      let validIds: Set<string> | null = null;
      if (cachedClients.length > 0) {
        const { data: allIdsData, error: idsError } = await fetchAllRows((from, to) =>
          supabase
            .from('clients')
            .select('id, updated_at')
            .eq('user_id', user.id)
            .order('id')
            .range(from, to)
        );

        if (idsError) throw idsError;
        validIds = new Set(allIdsData.map(r => r.id));

        // O cache salvo antes da paginação parava em 1000 clientes, e o delta
        // abaixo só traz quem mudou depois: os que ficaram de fora nunca
        // chegariam. Falta alguém mais antigo que o delta? Busca a carteira toda.
        const emCache = new Set(cachedClients.map(c => c.id));
        const faltando = allIdsData.some(r => !emCache.has(r.id) && !(r.updated_at > maxUpdatedAt));
        if (faltando) maxUpdatedAt = '1970-01-01T00:00:00.000Z';
      }

      // 3. Fetch ONLY clients modified AFTER the maxUpdatedAt (delta, para economizar banda)
      const { data: newOrUpdatedClients, error } = await fetchAllRows((from, to) =>
        supabase
          .from('clients')
          .select(`
            id, name, nome_fantasia, cnpj, city, address, status, last_contact, created_at, updated_at, lat, lng, phone, email, network_name
          `)
          .eq('user_id', user.id)
          .gt('updated_at', maxUpdatedAt)
          .order('name', { ascending: true })
          .order('id')
          .range(from, to)
      );

      if (error) throw error;

      // 4. Merge Delta with Cache and Remove Deleted
      const clientMap = new Map<string, Client>();

      cachedClients.forEach(c => {
        if (!validIds || validIds.has(c.id)) clientMap.set(c.id, c);
      });
      (newOrUpdatedClients || []).forEach((c: any) => {
        const previous = clientMap.get(c.id);
        clientMap.set(c.id, { ...previous, ...c });
      });

      return Array.from(clientMap.values());
    },
    enabled: !!user,
  });

  // Pedidos numa consulta própria: lançar um pedido não mexe na linha do
  // cliente, então pelo delta o cliente nem seria rebuscado e o alerta ficaria
  // parado no tempo. A chave começa com 'clients' de propósito, para os
  // invalidateQueries(['clients']) que já existem no app atualizarem os dois.
  const ordersQuery = useQuery({
    queryKey: ['clients', user?.id, 'orders'],
    queryFn: async () => {
      if (!user) return [] as OrderLike[];
      if (!offlineCache.isOnline()) return queryClient.getQueryData<OrderLike[]>(['clients', user.id, 'orders']) || [];
      const { data, error } = await fetchAllRows((from, to) =>
        supabase
          .from('orders')
          .select('client_id, file_name, created_at, category, file_path')
          .eq('user_id', user.id)
          .order('id')
          .range(from, to)
      );
      if (error) throw error;
      return (data || []) as OrderLike[];
    },
    enabled: !!user,
  });

  // Avisos de inatividade que o usuário marcou como "ignorar" (ex.: cliente
  // trocou de fornecedor). Some da lista até haver compra nova depois disso.
  const dismissalsQuery = useQuery({
    queryKey: ['clients', user?.id, 'alert_dismissals'],
    queryFn: async () => {
      if (!user) return [] as DismissalLike[];
      if (!offlineCache.isOnline()) return queryClient.getQueryData<DismissalLike[]>(['clients', user.id, 'alert_dismissals']) || [];
      const { data, error } = await fetchAllRows((from, to) =>
        supabase
          .from('alert_dismissals')
          .select('client_name_key, company, last_order_at')
          .eq('user_id', user.id)
          .order('id')
          .range(from, to)
      );
      if (error) throw error;
      return (data || []).map(d => ({
        clientNameKey: d.client_name_key,
        company: d.company,
        lastOrderAt: d.last_order_at,
      })) as DismissalLike[];
    },
    enabled: !!user,
  });

  const alertaDays = settings?.alerta_days ?? 30;
  const criticoDays = settings?.critico_days ?? 45;
  const inativoDays = settings?.inativo_days ?? 90;
  const categories = settings?.categories;

  // O alerta é derivado, não guardado: depende dos limites de dias e da data de
  // hoje. Calculando aqui, mexer nos dias na barra lateral atualiza a lista na
  // hora — sem ida ao servidor e sem servir um resultado velho do cache.
  const data = useMemo(() => {
    const clients = clientsQuery.data || [];
    const orders = ordersQuery.data || [];
    const dismissals = dismissalsQuery.data || [];

    const alertsByClient = computeClientAlerts(
      clients,
      orders,
      { alerta: alertaDays, critico: criticoDays, inativo: inativoDays },
      categories || [],
      Date.now(),
      dismissals
    );

    return clients
      .map(client => {
        const computed = alertsByClient.get(client.id);
        return {
          ...client,
          lastOrdersByCategory: computed?.lastOrdersByCategory || {},
          alerts: (computed?.alerts || []) as Alert[],
        } as Client;
      })
      .sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  }, [clientsQuery.data, ordersQuery.data, dismissalsQuery.data, alertaDays, criticoDays, inativoDays, categories]);

  /** "Ignora" o aviso de uma representada para o grupo (matriz + filiais, ou
   *  rede) deste cliente. Precisa ser a MESMA chave usada por computeClientAlerts
   *  (clientGroupKey) — salvar só o nome normalizado, sem o prefixo "rede:",
   *  fazia a dispensa nunca bater pra clientes com network_name, e o aviso
   *  voltava na hora mesmo depois de "ignorar". */
  const dismissAlert = async (client: Client, alert: Alert & { lastOrderAt?: string }) => {
    if (!user || !alert.lastOrderAt) return;
    const clientNameKey = clientGroupKey(client);
    const { error } = await supabase.from('alert_dismissals').upsert(
      {
        user_id: user.id,
        client_name_key: clientNameKey,
        company: alert.company,
        last_order_at: alert.lastOrderAt,
      },
      { onConflict: 'user_id,client_name_key,company' }
    );
    if (error) throw error;
    queryClient.invalidateQueries({ queryKey: ['clients', user.id, 'alert_dismissals'] });
  };

  return {
    ...clientsQuery,
    data,
    isLoading: clientsQuery.isLoading || ordersQuery.isLoading || dismissalsQuery.isLoading,
    isFetching: clientsQuery.isFetching || ordersQuery.isFetching || dismissalsQuery.isFetching,
    dismissAlert,
    refetch: async () => {
      const [clients] = await Promise.all([
        clientsQuery.refetch(),
        ordersQuery.refetch(),
        dismissalsQuery.refetch(),
      ]);
      return clients;
    },
  };
}

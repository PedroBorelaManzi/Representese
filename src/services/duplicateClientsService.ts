import { supabase } from '../lib/supabase';
import { fetchAllRows } from '../lib/fetchAllRows';
import {
  buildDuplicateGroups, groupRowsByCnpj, type DuplicateGroup, type DuplicateRow,
} from '../lib/duplicateClients';

/** Tabelas apagadas junto com o cliente (além de `orders`). */
const HISTORY_TABLES = [
  'appointments', 'visits', 'client_followup_logs', 'client_bank_details', 'client_product_settings',
] as const;

async function readLinks(userId: string, ids: string[]) {
  const orders = new Map<string, number>();
  const history = new Set<string>();

  const { data, error } = await supabase
    .from('orders').select('id, client_id').eq('user_id', userId).in('client_id', ids);
  if (error) throw error;
  (data || []).forEach((o) => orders.set(o.client_id, (orders.get(o.client_id) || 0) + 1));

  await Promise.all(HISTORY_TABLES.map(async (table) => {
    const res = await supabase.from(table).select('id, client_id').eq('user_id', userId).in('client_id', ids);
    if (res.error) throw res.error;
    (res.data || []).forEach((r) => history.add(r.client_id));
  }));

  await Promise.all(ids.map(async (id) => {
    const res = await supabase.storage.from('client_vault').list(`${userId}/${id}`, { limit: 1 });
    if (res.error) throw res.error;
    if (res.data?.length) history.add(id);
  }));

  return { orders, history };
}

export async function loadDuplicateGroups(userId: string): Promise<DuplicateGroup[]> {
  const { data, error } = await fetchAllRows<DuplicateRow>((from, to) =>
    supabase.from('clients').select('id, name, nome_fantasia, cnpj, city, address')
      .eq('user_id', userId).order('id').range(from, to));
  if (error) throw error;

  const repeated = [...groupRowsByCnpj(data || []).values()].flat();
  if (!repeated.length) return [];
  const { orders, history } = await readLinks(userId, repeated.map((c) => c.id));
  return buildDuplicateGroups(repeated, orders, history);
}

/** Confere de novo no servidor (a lista pode ter ficado aberta), guarda uma cópia
 *  em audit_logs e só então exclui. Devolve os ids realmente excluídos. */
export async function deleteDuplicateClients(userId: string, ids: string[]): Promise<string[]> {
  const fresh = await loadDuplicateGroups(userId);
  const allowed: string[] = [];
  for (const group of fresh) {
    const wanted = group.clients.filter((c) => !c.locked && ids.includes(c.id)).map((c) => c.id);
    if (wanted.length < group.clients.length) allowed.push(...wanted);
  }
  if (!allowed.length) return [];

  const copy = await supabase.from('clients').select('*').eq('user_id', userId).in('id', allowed);
  if (copy.error) throw copy.error;
  const backup = await supabase.from('audit_logs').insert((copy.data || []).map((client) => ({
    user_id: userId,
    action: 'duplicate_client_deleted',
    metadata: { client, confirmed_by: 'user' },
    created_at: new Date().toISOString(),
  })));
  if (backup.error) throw backup.error;

  const { data, error } = await supabase
    .from('clients').delete().eq('user_id', userId).in('id', allowed).select('id');
  if (error) throw error;
  return (data || []).map((c) => c.id);
}

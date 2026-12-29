/** Clientes repetidos (mesmo CNPJ em mais de um cadastro). Só é possível excluir
 *  o que não tem pedido nem histórico: no banco, excluir o cliente apaga junto
 *  pedidos, visitas e compromissos (ON DELETE CASCADE). */

export interface DuplicateRow {
  id: string;
  name: string;
  nome_fantasia: string | null;
  cnpj: string | null;
  city: string | null;
  address: string | null;
}

export interface DuplicateClient extends DuplicateRow {
  orders: number;
  /** Tem pedido ou histórico: aparece na lista, mas não pode ser marcado. */
  locked: boolean;
}

export interface DuplicateGroup {
  cnpj: string;
  clients: DuplicateClient[];
}

/** 14 dígitos, sem contar pontuação. CNPJ incompleto ou de preenchimento
 *  ("999.999.999-99", "00000000000000") não identifica empresa nenhuma. */
export function cnpjKey(cnpj: string | null | undefined): string | null {
  const digits = (cnpj || '').replace(/\D/g, '');
  return digits.length === 14 && !/^(\d)\1+$/.test(digits) ? digits : null;
}

export function groupRowsByCnpj(rows: DuplicateRow[]): Map<string, DuplicateRow[]> {
  const byCnpj = new Map<string, DuplicateRow[]>();
  for (const row of rows) {
    const key = cnpjKey(row.cnpj);
    if (key) byCnpj.set(key, [...(byCnpj.get(key) || []), row]);
  }
  for (const [key, list] of byCnpj) if (list.length < 2) byCnpj.delete(key);
  return byCnpj;
}

/** Monta os grupos em que há algo para a pessoa decidir. */
export function buildDuplicateGroups(
  rows: DuplicateRow[],
  orders: Map<string, number>,
  withHistory: Set<string>,
): DuplicateGroup[] {
  return [...groupRowsByCnpj(rows)]
    .map(([cnpj, list]) => ({
      cnpj,
      clients: list
        .map((c) => {
          const count = orders.get(c.id) || 0;
          return { ...c, orders: count, locked: count > 0 || withHistory.has(c.id) };
        })
        .sort((a, b) => Number(b.locked) - Number(a.locked)),
    }))
    .filter((g) => g.clients.some((c) => !c.locked));
}

/** Pelo menos um cadastro de cada empresa sempre fica. */
export function canSelect(group: DuplicateGroup, id: string, selected: Set<string>): boolean {
  const client = group.clients.find((c) => c.id === id);
  if (!client || client.locked) return false;
  if (selected.has(id)) return true;
  return group.clients.some((c) => c.id !== id && !selected.has(c.id));
}

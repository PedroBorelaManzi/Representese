import { describe, expect, it } from 'vitest';
import { buildDuplicateGroups, canSelect, cnpjKey, type DuplicateRow } from './duplicateClients';

const row = (id: string, cnpj: string, name = id): DuplicateRow => ({
  id, name, cnpj, nome_fantasia: null, city: null, address: null,
});

describe('clientes repetidos', () => {
  it('compara só os dígitos e ignora CNPJ de preenchimento', () => {
    expect(cnpjKey('022.373.210-00130')).toBe('02237321000130');
    expect(cnpjKey('02.237.321/0001-30')).toBe('02237321000130');
    expect(cnpjKey('999.999.999-99')).toBeNull();
    expect(cnpjKey('00000000000000')).toBeNull();
    expect(cnpjKey(null)).toBeNull();
  });

  it('trava quem tem pedido ou histórico e mostra esse primeiro', () => {
    const [g] = buildDuplicateGroups(
      [row('vazio', '022.373.210-00130'), row('comPedido', '02237321000130')],
      new Map([['comPedido', 1]]), new Set(),
    );
    expect(g.clients.map((c) => [c.id, c.locked])).toEqual([['comPedido', true], ['vazio', false]]);
    expect(canSelect(g, 'comPedido', new Set())).toBe(false);
    expect(canSelect(g, 'vazio', new Set())).toBe(true);
  });

  it('não mostra empresa em que todos têm pedido, nem cliente sem repetição', () => {
    const rows = [row('a', '02161340000120'), row('b', '021.613.400-00120'), row('c', '35702547000113')];
    expect(buildDuplicateGroups(rows, new Map([['a', 1]]), new Set(['b']))).toEqual([]);
  });

  it('nunca deixa marcar todos os cadastros da mesma empresa', () => {
    const [g] = buildDuplicateGroups(
      [row('x', '28179164000147'), row('y', '281.791.640-00147')], new Map(), new Set(),
    );
    expect(canSelect(g, 'x', new Set())).toBe(true);
    expect(canSelect(g, 'y', new Set(['x']))).toBe(false);
    expect(canSelect(g, 'x', new Set(['x']))).toBe(true);
  });
});

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const rows = new Map<string, any>();
let online = true;

vi.mock('./offlineCache', () => ({ offlineCache: { isOnline: () => online } }));
vi.mock('./cnpjLookup', () => ({ lookupCnpj: vi.fn(async () => null), geocodingExtra: vi.fn() }));
const geocodeMock = vi.fn();
vi.mock('./geminiGeocoding', () => ({ geocodeAddress: (...args: any[]) => geocodeMock(...args) }));
vi.mock('./supabase', () => ({
  supabase: {
    from: () => {
      const query: any = { id: '', patch: null };
      query.select = () => query;
      query.update = (patch: any) => ((query.patch = patch), query);
      query.eq = (column: string, value: string) => ((query.id = column === 'id' ? value : query.id), query);
      query.is = () => query;
      query.maybeSingle = async () => ({ data: rows.get(query.id) ?? null, error: null });
      query.then = (resolve: any) => {
        const row = rows.get(query.id);
        if (!row || row.lat) return resolve({ data: [], error: null });
        Object.assign(row, query.patch);
        return resolve({ data: [{ id: query.id }], error: null });
      };
      return query;
    },
  },
}));

import { enqueueGeocodeBackfill, runGeocodeBackfill } from './geocodeBackfill';

const cliente = (id: string, lat: number | null = null) =>
  rows.set(id, { id, name: id, cnpj: null, address: 'Rua A', city: 'Limoeiro', state: 'PE', lat });
const achou = { coords: { lat: -7.8, lng: -35.4 }, failed: false };
const falhou = { coords: null, failed: true };

async function run() {
  const result = runGeocodeBackfill('u1', new AbortController().signal);
  await vi.runAllTimersAsync();
  return result;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  rows.clear();
  online = true;
  const store = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
  vi.stubGlobal('window', { dispatchEvent: vi.fn() });
  vi.stubGlobal('navigator', {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('geocodeBackfill', () => {
  it('localiza os pendentes e conta quem ficou sem localização', async () => {
    cliente('a');
    cliente('b');
    geocodeMock.mockResolvedValueOnce(achou).mockResolvedValueOnce({ coords: null, failed: false });
    enqueueGeocodeBackfill('u1', ['a', 'b']);

    expect(await run()).toEqual({ located: 1, missing: 1 });
    expect(rows.get('a').lat).toBe(-7.8);
    expect(await run()).toBeNull();
  });

  it('não mexe em cliente que já tem localização ou foi excluído', async () => {
    cliente('a', -1);
    enqueueGeocodeBackfill('u1', ['a', 'excluido']);
    expect(await run()).toBeNull();
    expect(geocodeMock).not.toHaveBeenCalled();
    expect(rows.get('a').lat).toBe(-1);
  });

  it('falha temporária é tentada de novo mais tarde', async () => {
    cliente('a');
    geocodeMock.mockResolvedValueOnce(falhou).mockResolvedValueOnce(achou);
    enqueueGeocodeBackfill('u1', ['a']);
    expect(await run()).toEqual({ located: 1, missing: 0 });
  });

  it('desiste depois de várias falhas em vez de tentar para sempre', async () => {
    cliente('a');
    geocodeMock.mockResolvedValue(falhou);
    enqueueGeocodeBackfill('u1', ['a']);
    expect(await run()).toEqual({ located: 0, missing: 1 });
    expect(geocodeMock).toHaveBeenCalledTimes(5);
  });

  it('para sem internet e continua de onde parou', async () => {
    cliente('a');
    cliente('b');
    geocodeMock.mockImplementationOnce(async () => {
      online = false;
      return achou;
    });
    enqueueGeocodeBackfill('u1', ['a', 'b']);
    expect(await run()).toBeNull();
    expect(rows.get('b').lat).toBeNull();

    online = true;
    geocodeMock.mockResolvedValue(achou);
    expect(await run()).toEqual({ located: 2, missing: 0 });
  });
});

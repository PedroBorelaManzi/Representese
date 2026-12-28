import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('./supabase', () => ({
  supabase: { auth: { getSession: async () => ({ data: { session: null } }) } },
}));
vi.mock('./aiConsent', () => ({ hasAiConsent: () => false }));
vi.mock('./apiBase', () => ({ apiUrl: (path: string) => path }));

const store = new Map<string, string>();
const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
const erro = (status: number) => ({ ok: false, status, json: async () => ({}) });
const lugar = (lat: string, lon: string, city: string, uf: string) => [
  { lat, lon, display_name: `${city}, Brasil`, address: { town: city, 'ISO3166-2-lvl4': `BR-${uf}` } },
];
const limoeiro = lugar('-7.8666', '-35.4424', 'Limoeiro', 'PE');
const extra = { street: 'Rua A', city: 'Limoeiro', state: 'PE' };

let fetchMock: ReturnType<typeof vi.fn>;

async function geocodeAddress(...args: Parameters<typeof import('./geminiGeocoding')['geocodeAddress']>) {
  const mod = await import('./geminiGeocoding');
  const result = mod.geocodeAddress(...args);
  await vi.runAllTimersAsync();
  return result;
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  store.clear();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('fila do Nominatim', () => {
  it('faz no máximo uma requisição por segundo, mesmo com chamadas simultâneas', async () => {
    const horarios: number[] = [];
    fetchMock.mockImplementation(async () => {
      horarios.push(Date.now());
      return ok([]);
    });
    const { fetchNominatim } = await import('./nominatimQueue');
    const todas = Promise.all([1, 2, 3, 4].map((n) => fetchNominatim(`https://x/${n}`)));
    await vi.runAllTimersAsync();
    await todas;

    expect(horarios).toHaveLength(4);
    horarios.slice(1).forEach((h, i) => expect(h - horarios[i]).toBeGreaterThanOrEqual(1000));
  });

  it('tenta de novo depois de um 429, e uma falha não para a fila', async () => {
    fetchMock
      .mockResolvedValueOnce(erro(429))
      .mockResolvedValueOnce(erro(429))
      .mockResolvedValueOnce(erro(429))
      .mockResolvedValueOnce(ok(['achou']));
    const { fetchNominatim } = await import('./nominatimQueue');
    const primeira = fetchNominatim('https://x/1').catch((e) => e.name);
    const segunda = fetchNominatim('https://x/2');
    await vi.runAllTimersAsync();

    expect(await primeira).toBe('GeocodingUnavailableError');
    expect(await segunda).toEqual(['achou']);
  });
});

describe('cache da localização', () => {
  it('"não encontrou" vai para o cache', async () => {
    fetchMock.mockResolvedValue(ok([]));
    expect(await geocodeAddress('Rua A, Limoeiro', undefined, undefined, extra)).toEqual({ coords: null, failed: false });
    const chamadas = fetchMock.mock.calls.length;
    await geocodeAddress('Rua A, Limoeiro', undefined, undefined, extra);
    expect(fetchMock).toHaveBeenCalledTimes(chamadas);
  });

  it('falha (429) não vai para o cache e a próxima busca funciona', async () => {
    fetchMock.mockResolvedValue(erro(429));
    expect(await geocodeAddress('Rua A, Limoeiro', undefined, undefined, extra)).toEqual({ coords: null, failed: true });
    expect(store.size).toBe(0);

    fetchMock.mockResolvedValue(ok(limoeiro));
    expect(await geocodeAddress('Rua A, Limoeiro', undefined, undefined, extra)).toEqual({
      coords: { lat: -7.8666, lng: -35.4424 },
      failed: false,
    });
  });

  it('ignora o "não encontrado" gravado pela versão antiga', async () => {
    store.set('geo_cache_rua a, limoeiro', JSON.stringify({ coords: null, expiry: Date.now() + 1e9 }));
    fetchMock.mockResolvedValue(ok(limoeiro));
    expect((await geocodeAddress('Rua A, Limoeiro', undefined, undefined, extra)).coords).not.toBeNull();
  });
});

describe('validação do resultado', () => {
  it('recusa cidade de mesmo nome em outro estado', async () => {
    fetchMock.mockResolvedValue(ok(lugar('-6.95', '-35.545', 'Alagoinha', 'PB')));
    const r = await geocodeAddress('Centro, Alagoinha', undefined, undefined, { city: 'Alagoinha', state: 'PE' });
    expect(r.coords).toBeNull();
  });

  it('recusa o centro do Brasil', async () => {
    fetchMock.mockResolvedValue(ok(lugar('-10', '-55', 'Limoeiro', 'PE')));
    expect((await geocodeAddress('Rua A, Limoeiro', undefined, undefined, extra)).coords).toBeNull();
  });

  it('usa a coordenada do CEP quando a rua não é encontrada', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url.includes('/cep/v2/')
        ? ok({ city: 'Limoeiro', location: { coordinates: { latitude: '-7.87', longitude: '-35.45' } } })
        : ok([])
    );
    const r = await geocodeAddress('Rua A, Limoeiro', undefined, undefined, { ...extra, cep: '55700123' });
    expect(r.coords).toEqual({ lat: -7.87, lng: -35.45 });
  });

  it('o nome da empresa no mapa vale mais que o CEP da BrasilAPI', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes('/cep/v2/')) {
        return ok({ city: 'Limoeiro', location: { coordinates: { latitude: '-7.87', longitude: '-35.45' } } });
      }
      return ok(url.includes('q=Mercado') ? limoeiro : []);
    });
    const r = await geocodeAddress('Rua A, Limoeiro', 'Mercado X', undefined, { ...extra, cep: '55700123' });
    expect(r.coords).toEqual({ lat: -7.8666, lng: -35.4424 });
  });
});

import { hasAiConsent } from "./aiConsent";
import { supabase } from "./supabase";
import { apiUrl } from "./apiBase";
import { fetchNominatim, GeocodingUnavailableError } from "./nominatimQueue";

type Coords = { lat: number; lng: number };

type CacheEntry = {
  coords: { lat: number; lng: number } | null;
  expiry: number;
  /** Entradas "não encontrado" sem `v` são da versão que também guardava falha
   *  de rede/limite como "não existe" — são ignoradas e buscadas de novo. */
  v?: number;
};

const CACHE_VERSION = 2;

const memoryCache = new Map<string, { lat: number; lng: number } | null>();

/** Rejeita coords fora do território brasileiro — e o centro do país
 *  (-10, -55), que é o que os geocodificadores devolvem quando só entenderam
 *  "Brasil" e não acharam o endereço. */
function isWithinBrazil(lat: number, lng: number): boolean {
  if (Math.abs(lat + 10) < 0.01 && Math.abs(lng + 55) < 0.01) return false;
  return lat >= -34 && lat <= 6 && lng >= -74 && lng <= -28;
}

function getCachedCoords(key: string): { lat: number; lng: number } | null | undefined {
  const normalized = key.trim().toLowerCase();
  if (memoryCache.has(normalized)) return memoryCache.get(normalized);
  try {
    const raw = localStorage.getItem(`geo_cache_${normalized}`);
    if (raw) {
      const entry: CacheEntry = JSON.parse(raw);
      if (Date.now() < entry.expiry && (entry.coords || entry.v === CACHE_VERSION)) {
        memoryCache.set(normalized, entry.coords);
        return entry.coords;
      }
      localStorage.removeItem(`geo_cache_${normalized}`);
    }
  } catch {}
  return undefined;
}

function setCachedCoords(key: string, coords: { lat: number; lng: number } | null) {
  const normalized = key.trim().toLowerCase();
  memoryCache.set(normalized, coords);
  try {
    const entry: CacheEntry = { coords, expiry: Date.now() + 7 * 24 * 60 * 60 * 1000, v: CACHE_VERSION };
    localStorage.setItem(`geo_cache_${normalized}`, JSON.stringify(entry));
  } catch {}
}

/** Remove acentos para comparação de cidade sem precisar de locale. */
function stripAccents(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();
}

/**
 * Faz uma query no Nominatim (na fila de 1 por segundo), valida que o resultado
 * está no Brasil e, quando `expectedCity`/`expectedState` forem fornecidos,
 * rejeita resultados de outras cidades ou estados.
 * `null` = respondeu e não achou. Se o serviço falhar, lança
 * GeocodingUnavailableError.
 */
async function nominatimSearch(
  params: Record<string, string>,
  expectedCity?: string,
  expectedState?: string
): Promise<Coords | null> {
  const query = new URLSearchParams(params).toString();
  const data = await fetchNominatim(
    `https://nominatim.openstreetmap.org/search?format=json&limit=1&addressdetails=1&${query}`
  );
  if (!Array.isArray(data) || !data.length) return null;

  const item = data[0];
  const lat = parseFloat(item.lat);
  const lng = parseFloat(item.lon);
  if (!isWithinBrazil(lat, lng)) return null;

  const addr = item.address || {};
  if (expectedCity) {
    const target = stripAccents(expectedCity);
    const resultCity = stripAccents(addr.city || addr.town || addr.municipality || addr.county || "");
    const cityMatch =
      stripAccents(item.display_name || "").includes(target) ||
      (resultCity !== "" && (resultCity.includes(target) || target.includes(resultCity)));
    if (!cityMatch) return null;
  }

  // Existe Alagoinha em PE e na PB, por exemplo: só o nome da cidade não basta.
  const uf = String(addr["ISO3166-2-lvl4"] || "").replace("BR-", "");
  if (expectedState?.length === 2 && uf && uf !== expectedState.toUpperCase()) return null;

  return { lat, lng };
}

/** Coordenada do CEP pela BrasilAPI (já liberada no CSP). Muitos CEPs vêm sem
 *  coordenada: isso é "não achou". */
async function cepSearch(cep: string, expectedCity?: string): Promise<Coords | null> {
  let res: Response;
  try {
    res = await fetch(`https://brasilapi.com.br/api/cep/v2/${cep}`, { signal: AbortSignal.timeout(10_000) });
  } catch {
    throw new GeocodingUnavailableError();
  }
  if (res.status === 404 || res.status === 400) return null;
  if (!res.ok) throw new GeocodingUnavailableError();
  const data = await res.json().catch(() => null);
  if (expectedCity && stripAccents(data?.city || "") !== stripAccents(expectedCity)) return null;
  const lat = parseFloat(data?.location?.coordinates?.latitude);
  const lng = parseFloat(data?.location?.coordinates?.longitude);
  return Number.isFinite(lat) && Number.isFinite(lng) && isWithinBrazil(lat, lng) ? { lat, lng } : null;
}

export interface GeocodingExtra {
  /** Razão social da empresa (vinda da Receita Federal via BrasilAPI). */
  razaoSocial?: string;
  /** Nome fantasia (vindo da BrasilAPI). */
  nomeFantasia?: string;
  /** Logradouro sem número (ex: "Rua das Flores"). */
  street?: string;
  /** Número do endereço. */
  number?: string;
  /** Bairro. */
  neighborhood?: string;
  /** Município. */
  city?: string;
  /** UF (sigla). */
  state?: string;
  /** CEP (só dígitos, 8 caracteres). */
  cep?: string;
}

export interface GeocodeOutcome {
  coords: Coords | null;
  /** Algum serviço falhou (limite, rede) no caminho: vale tentar de novo, e o
   *  resultado não foi guardado no cache. */
  failed: boolean;
}

/** Atalho de `geocodeAddress` para quem só quer a coordenada. */
export async function getHighPrecisionCoordinates(
  address: string,
  clientName?: string,
  cnpj?: string,
  extra?: GeocodingExtra
): Promise<Coords | null> {
  return (await geocodeAddress(address, clientName, cnpj, extra)).coords;
}

/**
 * Geocodifica um endereço de empresa, do mais preciso para o menos preciso:
 *
 * 0. Cache (memória + localStorage 7 dias)
 * 1. Nominatim estruturado — logradouro + número + cidade + estado
 * 2. Nominatim por CEP — só CEP de rua: os terminados em 000 valem para a
 *    cidade inteira e dariam o centro
 * 3. Gemini com contexto rico — usa conhecimento de treinamento sobre a empresa
 * 4. OpenCage — geocodificador profissional, free até 2.500 req/dia
 * 5. Nominatim por nome da empresa + cidade
 * 6. CEP na BrasilAPI — quase sempre o centro da cidade
 * 7. Nominatim só pela cidade — mínimo aceitável
 */
export async function geocodeAddress(
  address: string,
  clientName?: string,
  cnpj?: string,
  extra?: GeocodingExtra
): Promise<GeocodeOutcome> {
  const city = extra?.city?.trim();
  const state = extra?.state?.trim();
  if (!address?.trim() && !city) return { coords: null, failed: false };

  const cacheKey = address?.trim() || `${city},${state}`;
  const cached = getCachedCoords(cacheKey);
  if (cached !== undefined) return { coords: cached, failed: false };

  let failed = false;
  const attempt = async (search: () => Promise<Coords | null>): Promise<Coords | null> => {
    try {
      return await search();
    } catch {
      failed = true;
      return null;
    }
  };

  // Nominatim fora do ar: não insiste nele de novo nesta busca (cada tentativa
  // espera e repete, e quem cadastra um cliente está olhando pra tela).
  let nominatimDown = false;
  const attemptNominatim = async (params: Record<string, string>): Promise<Coords | null> => {
    if (nominatimDown) return null;
    return attempt(() =>
      nominatimSearch(params, city, state).catch((err) => {
        nominatimDown = true;
        throw err;
      })
    );
  };

  const askBackend = async (token: string, action: string, payload: object): Promise<Coords | null> => {
    const res = await fetch(apiUrl("/api/ai"), {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ action, payload }),
    });
    if (!res.ok) throw new GeocodingUnavailableError();
    const data = await res.json();
    return typeof data?.lat === "number" && typeof data?.lng === "number" && isWithinBrazil(data.lat, data.lng)
      ? { lat: data.lat, lng: data.lng }
      : null;
  };

  const search = async (): Promise<Coords | null> => {
    let coords: Coords | null = null;
    const base = { state: state || "", country: "Brazil" };

    if (extra?.street && city) {
      const street = [extra.street, extra.number].filter(Boolean).join(" ");
      coords = await attemptNominatim({ street, city, ...base });
      if (coords) return coords;
    }

    const cep = extra?.cep;
    if (cep?.length === 8 && !cep.endsWith("000")) {
      coords = await attemptNominatim({ postalcode: cep, country: "Brazil" });
      if (coords) return coords;
    }

    const token = await supabase.auth
      .getSession()
      .then(({ data }) => data?.session?.access_token ?? null)
      .catch(() => null);

    if (token && hasAiConsent()) {
      coords = await attempt(() =>
        askBackend(token, "geocode", {
          address,
          name: clientName,
          cnpj,
          razaoSocial: extra?.razaoSocial,
          nomeFantasia: extra?.nomeFantasia,
          city: extra?.city,
          state: extra?.state,
          cep: extra?.cep,
        })
      );
      if (coords) return coords;
    }

    // Requer OPENCAGE_API_KEY nas variáveis de ambiente do Vercel
    if (token) {
      const query = [extra?.razaoSocial || clientName, extra?.street, city, state, "Brasil"]
        .filter(Boolean)
        .join(", ");
      coords = await attempt(() => askBackend(token, "opencage", { query, cep: extra?.cep, city, state }));
      if (coords) return coords;
    }

    if (city) {
      const names = new Set([extra?.razaoSocial || extra?.nomeFantasia || clientName, extra?.nomeFantasia]);
      for (const name of names) {
        if (!name) continue;
        coords = await attemptNominatim({ q: `${name} ${city} ${state || ""} Brasil` });
        if (coords) return coords;
      }

      // Só aqui no fim: a BrasilAPI costuma repetir o centro da cidade para
      // todos os CEPs dela, e antes esconderia as fontes mais precisas.
      if (cep?.length === 8) {
        coords = await attempt(() => cepSearch(cep, city));
        if (coords) return coords;
      }

      // Mínimo aceitável: pin na cidade certa, não em outra cidade ou estado
      return attemptNominatim({ city, ...base });
    }
    return null;
  };

  const coords = await search();
  if (!failed) setCachedCoords(cacheKey, coords);
  return { coords, failed };
}

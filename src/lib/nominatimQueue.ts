// Fila única para o Nominatim: a regra de uso dele é no máximo 1 requisição por
// segundo. Várias ao mesmo tempo voltam com 429, e a busca parece "não achou".

/** O serviço falhou (limite, rede, fora do ar) — diferente de "não encontrou". */
export class GeocodingUnavailableError extends Error {
  constructor() {
    super("Serviço de localização indisponível");
    this.name = "GeocodingUnavailableError";
  }
}

const INTERVAL_MS = 1100;
const RETRY_WAIT_MS = 3000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

let lastStart = 0;
let tail: Promise<unknown> = Promise.resolve();

async function request(url: string): Promise<unknown> {
  await sleep(Math.max(0, lastStart + INTERVAL_MS - Date.now()));
  lastStart = Date.now();
  try {
    // Sem limite de tempo, uma resposta que nunca chega pararia a fila toda.
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new GeocodingUnavailableError();
    return await res.json();
  } catch {
    throw new GeocodingUnavailableError();
  }
}

/** Consulta o Nominatim respeitando a fila; em falha, espera e tenta mais uma vez. */
export function fetchNominatim(url: string): Promise<unknown> {
  const result = tail.then(async () => {
    try {
      return await request(url);
    } catch {
      await sleep(RETRY_WAIT_MS);
      return request(url);
    }
  });
  tail = result.catch(() => undefined);
  return result;
}

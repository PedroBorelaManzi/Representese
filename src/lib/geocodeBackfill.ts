// Preenche, em segundo plano, a posição no mapa dos clientes importados.
// A lista de pendentes fica no aparelho: fechar o app no meio não perde nada,
// a próxima abertura continua de onde parou.
import { supabase } from "./supabase";
import { offlineCache } from "./offlineCache";
import { geocodeAddress } from "./geminiGeocoding";
import { lookupCnpj, geocodingExtra } from "./cnpjLookup";

export const BACKFILL_EVENT = "rs-geocode-backfill";
const MAX_TRIES = 5;
const RETRY_BASE_MS = 60_000;

interface PendingItem {
  id: string;
  tries: number;
  /** Não tentar antes deste horário (ms). */
  next: number;
}

interface BackfillState {
  items: PendingItem[];
  located: number;
  missing: number;
}

export interface BackfillSummary {
  located: number;
  missing: number;
}

const storageKey = (userId: string) => `geo_backfill_${userId}`;

function load(userId: string): BackfillState {
  try {
    const state = JSON.parse(localStorage.getItem(storageKey(userId)) || "null");
    if (Array.isArray(state?.items)) return state;
  } catch { /* conteúdo inválido: começa vazio */ }
  return { items: [], located: 0, missing: 0 };
}

/** Relê antes de gravar: uma importação nova pode ter entrado durante a consulta. */
function change(userId: string, update: (state: BackfillState) => void) {
  const state = load(userId);
  update(state);
  try {
    localStorage.setItem(storageKey(userId), JSON.stringify(state));
  } catch { /* armazenamento cheio: segue sem retomada */ }
}

export function enqueueGeocodeBackfill(userId: string, clientIds: string[]) {
  if (!clientIds.length) return;
  change(userId, (state) => {
    const known = new Set(state.items.map((i) => i.id));
    clientIds.forEach((id) => {
      if (!known.has(id)) state.items.push({ id, tries: 0, next: 0 });
    });
  });
  window.dispatchEvent(new Event(BACKFILL_EVENT));
}

type Result = "located" | "missing" | "retry" | "skip";

async function locateClient(userId: string, id: string, lastTry: boolean): Promise<Result> {
  const { data: client, error } = await supabase
    .from("clients")
    .select("id, name, nome_fantasia, cnpj, address, city, state, lat")
    .eq("id", id)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) return "retry";
  // Excluído, ou o representante já marcou o ponto: não mexe.
  if (!client || client.lat) return "skip";

  const found = client.cnpj ? await lookupCnpj(client.cnpj) : null;
  if (client.cnpj && !found && !lastTry) return "retry";

  const address = client.address || found?.address || "";
  const extra = found
    ? geocodingExtra(found)
    : {
        razaoSocial: client.name,
        nomeFantasia: client.nome_fantasia || undefined,
        city: client.city || undefined,
        state: client.state || undefined,
      };
  const { coords, failed } = await geocodeAddress(
    found?.address || [client.address, client.city, client.state].filter(Boolean).join(", "),
    client.name,
    client.cnpj || undefined,
    extra
  );
  // Falhou uma fonte mais precisa: espera por ela em vez de gravar o centro da cidade.
  if (failed && !lastTry) return "retry";
  if (!coords) return "missing";

  const { data: updated, error: updateError } = await supabase
    .from("clients")
    .update({
      lat: coords.lat,
      lng: coords.lng,
      ...(client.address ? {} : { address: address || null }),
      ...(client.city ? {} : { city: extra.city || null }),
      ...(client.state ? {} : { state: extra.state || null }),
    })
    .eq("id", id)
    .eq("user_id", userId)
    .is("lat", null)
    .select("id");
  if (updateError) return lastTry ? "missing" : "retry";
  return updated?.length ? "located" : "skip";
}

const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });

let running = false;

async function drain(
  userId: string,
  signal: AbortSignal,
  onProgress?: () => void
): Promise<BackfillSummary | null> {
  let sinceRefresh = 0;
  while (!signal.aborted && offlineCache.isOnline()) {
    const { items, located, missing } = load(userId);
    if (!items.length) {
      localStorage.removeItem(storageKey(userId));
      return located + missing > 0 ? { located, missing } : null;
    }

    const item = items.reduce((a, b) => (b.next < a.next ? b : a));
    if (item.next > Date.now()) {
      // Acorda a cada minuto para notar importação nova.
      await wait(Math.min(item.next - Date.now(), RETRY_BASE_MS), signal);
      continue;
    }

    const tries = item.tries + 1;
    const lastTry = tries >= MAX_TRIES;
    let result = await locateClient(userId, item.id, lastTry).catch((): Result => "retry");
    // Caiu a internet ou saiu da conta no meio: não gasta tentativa.
    if (result === "retry" && (signal.aborted || !offlineCache.isOnline())) return null;
    if (result === "retry" && lastTry) result = "missing";

    change(userId, (state) => {
      if (result === "retry") {
        state.items = state.items.map((i) =>
          i.id === item.id ? { ...i, tries, next: Date.now() + RETRY_BASE_MS * tries } : i
        );
        return;
      }
      state.items = state.items.filter((i) => i.id !== item.id);
      if (result === "located") state.located++;
      if (result === "missing") state.missing++;
    });
    if (result === "located" && ++sinceRefresh % 25 === 0) onProgress?.();
  }
  return null;
}

/**
 * Processa os pendentes até acabar. Devolve o resumo quando a lista termina, ou
 * `null` se não havia nada, se parou no meio (offline, saiu da conta) ou se já
 * está rodando aqui ou em outra aba.
 */
export async function runGeocodeBackfill(
  userId: string,
  signal: AbortSignal,
  onProgress?: () => void
): Promise<BackfillSummary | null> {
  if (running || !load(userId).items.length) return null;
  running = true;
  try {
    if (typeof navigator !== "undefined" && navigator.locks) {
      return await navigator.locks.request(BACKFILL_EVENT, { ifAvailable: true }, (lock) =>
        lock ? drain(userId, signal, onProgress) : null
      );
    }
    return await drain(userId, signal, onProgress);
  } finally {
    running = false;
  }
}

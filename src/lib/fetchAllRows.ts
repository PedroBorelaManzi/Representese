// src/lib/fetchAllRows.ts
//
// A API do Supabase devolve no máximo 1000 linhas por consulta e não avisa
// quando cortou: a tela acha que recebeu tudo. Toda leitura de lista que possa
// passar disso tem que vir por aqui.
//
// Sem nada de navegador nem import do cliente Supabase: também é usado nas
// funções de `api/`.

/** Teto de linhas por resposta da API do Supabase. */
export const PAGE_SIZE = 1000;
/** Ids por bloco num `.in(...)`: lista maior que isso estoura o tamanho da URL. */
const IN_CHUNK = 100;
/** Blocos de `.in(...)` consultados ao mesmo tempo. */
const IN_CONCURRENCY = 5;

type Page<T> = PromiseLike<{ data: T[] | null; error: any }>;
export type AllRowsResult<T> = { data: T[]; error: null } | { data: null; error: any };

export interface FetchAllRowsOptions {
  /** Teto proposital de linhas (substitui o `.limit(n)`, que acima de 1000 é ignorado). */
  maxRows?: number;
  /** Tempo máximo de espera por página. */
  timeoutMs?: number;
}

function comTimeout<T>(page: Page<T>, ms?: number): Page<T> {
  if (!ms) return page;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("tabela: timeout")), ms);
    page.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); }
    );
  });
}

/**
 * Lê todas as páginas da consulta e devolve `{ data, error }`, como o Supabase.
 * Se qualquer página falhar, devolve só o erro: nunca um resultado parcial.
 *
 * A ordenação da consulta precisa ser total, senão linhas se repetem ou somem
 * entre as páginas: termine sempre com `.order("id")` (ou outra coluna única).
 *
 *   const { data, error } = await fetchAllRows((from, to) =>
 *     supabase.from("orders").select("*").eq("user_id", id).order("id").range(from, to)
 *   );
 */
export async function fetchAllRows<T>(
  build: (from: number, to: number) => Page<T>,
  { maxRows = Infinity, timeoutMs }: FetchAllRowsOptions = {}
): Promise<AllRowsResult<T>> {
  const all: T[] = [];
  // Linha criada no meio da leitura empurra as outras e repete a da divisa
  // entre páginas, o que contaria um pedido duas vezes na soma.
  const vistos = new Set<unknown>();
  try {
    for (let from = 0; from < maxRows; from += PAGE_SIZE) {
      const to = Math.min(from + PAGE_SIZE, maxRows) - 1;
      const { data, error } = await comTimeout(build(from, to), timeoutMs);
      if (error) return { data: null, error };
      const rows = data || [];
      for (const row of rows) {
        const id = (row as any)?.id;
        if (id != null) {
          if (vistos.has(id)) continue;
          vistos.add(id);
        }
        all.push(row);
      }
      if (rows.length < PAGE_SIZE) break;
    }
  } catch (error) {
    return { data: null, error };
  }
  return { data: all, error: null };
}

/**
 * Igual a `fetchAllRows`, para `.in(coluna, valores)` com lista grande: quebra
 * em blocos e pagina cada um. Um bloco com erro faz a leitura toda falhar.
 */
export async function fetchAllRowsIn<T, V>(
  values: V[],
  build: (chunk: V[], from: number, to: number) => Page<T>
): Promise<AllRowsResult<T>> {
  const unicos = Array.from(new Set(values));
  const all: T[] = [];
  for (let i = 0; i < unicos.length; i += IN_CHUNK * IN_CONCURRENCY) {
    const blocos: V[][] = [];
    for (let j = i; j < Math.min(i + IN_CHUNK * IN_CONCURRENCY, unicos.length); j += IN_CHUNK) {
      blocos.push(unicos.slice(j, j + IN_CHUNK));
    }
    const partes = await Promise.all(blocos.map((b) => fetchAllRows<T>((from, to) => build(b, from, to))));
    for (const p of partes) {
      if (p.error || !p.data) return { data: null, error: p.error };
      for (const row of p.data) all.push(row);
    }
  }
  return { data: all, error: null };
}

/* Cancelamento garantido no Asaas antes de excluir a conta.
   Lógica pura (recebe o fetch de fora) pra poder ser testada sem rede.

   Regra: só devolve ok:true quando há CERTEZA de que nada mais vai ser cobrado.
   Qualquer dúvida (erro, tempo esgotado, resposta estranha) vira ok:false e quem
   chama não pode apagar nada.

   Primeiro faz todas as leituras, só depois cancela: assim uma falha do Asaas
   costuma aparecer antes de qualquer mudança. Cobrança paga/confirmada nunca é
   tocada e nada é estornado. */

export const ASAAS_API_URL = 'https://www.asaas.com/api/v3'

export interface AsaasOpts {
  apiKey: string | null | undefined
  fetchFn?: typeof fetch
  /** Tempo limite de cada tentativa. */
  timeoutMs?: number
  /** Esperas entre as tentativas (nº de tentativas = esperas + 1). */
  esperasMs?: number[]
  /** Tempo limite somando todas as chamadas. */
  limiteTotalMs?: number
}

export interface Pessoa {
  userId: string
  email: string | null
  /** user_settings.asaas_subscription_id */
  assinaturaSalva: string | null
  /** O banco indica plano pago pelo Asaas, mesmo sem o id salvo. */
  indicioDeAssinatura: boolean
}

export type MotivoFalha = 'sem_chave' | 'asaas_indisponivel' | 'asaas_recusou' | 'dono_nao_confirmado'

export interface ResultadoCancelamento {
  ok: boolean
  motivo?: MotivoFalha
  detalhe?: string
  assinaturasCanceladas: string[]
  cobrancasRemovidas: string[]
}

class FalhaAsaas extends Error {
  constructor(public motivo: MotivoFalha, detalhe: string) { super(detalhe) }
}

interface Resposta { status: number; ok: boolean; data: any }

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
export const ehUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v)

const PLANO_DO_APP = /^plano (exclusivo|profissional|master)\b/i
const EM_ABERTO = ['PENDING', 'OVERDUE']
const POR_PAGINA = 100
const MAX_PAGINAS = 50

const dormir = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** De quem é o registro: process-checkout grava o userId, a regularização grava REG_<userId>. */
function dono(ref: unknown, userId: string): 'propria' | 'outra_pessoa' | 'sem_dono' {
  const id = typeof ref === 'string' ? ref.replace(/^REG_/, '') : ''
  if (id.toLowerCase() === userId.toLowerCase()) return 'propria'
  return ehUuid(id) ? 'outra_pessoa' : 'sem_dono'
}

export async function cancelarTudoNoAsaas(pessoa: Pessoa, opts: AsaasOpts): Promise<ResultadoCancelamento> {
  const assinaturasCanceladas: string[] = []
  const cobrancasRemovidas: string[] = []
  const { userId, email, assinaturaSalva } = pessoa

  if (!opts.apiKey) {
    const temAssinatura = !!assinaturaSalva || pessoa.indicioDeAssinatura
    return temAssinatura
      ? { ok: false, motivo: 'sem_chave', detalhe: 'ASAAS_API_KEY ausente', assinaturasCanceladas, cobrancasRemovidas }
      : { ok: true, assinaturasCanceladas, cobrancasRemovidas }
  }

  const apiKey = opts.apiKey
  const fetchFn = opts.fetchFn ?? fetch
  const timeoutMs = opts.timeoutMs ?? 8000
  const esperas = opts.esperasMs ?? [500, 1500]
  const prazo = Date.now() + (opts.limiteTotalMs ?? 60000)

  /** Repete em erro de rede, tempo esgotado, 429 e 5xx. Os demais status voltam pra quem chamou. */
  async function chamar(path: string, method: 'GET' | 'DELETE' = 'GET'): Promise<Resposta> {
    let ultimo = ''
    for (let i = 0; i <= esperas.length; i++) {
      if (i > 0) await dormir(esperas[i - 1])
      const resta = prazo - Date.now()
      if (resta <= 0) { ultimo = `${ultimo} (limite total de tempo)`; break }
      try {
        const resp = await fetchFn(`${ASAAS_API_URL}${path}`, {
          method,
          headers: { 'access_token': apiKey },
          signal: AbortSignal.timeout(Math.min(timeoutMs, resta)),
        })
        const texto = await resp.text()
        if (resp.status === 429 || resp.status >= 500) { ultimo = `HTTP ${resp.status}`; continue }
        let data: any = null
        try { data = JSON.parse(texto) } catch { /* sem corpo JSON */ }
        return { status: resp.status, ok: resp.ok, data }
      } catch (e) {
        ultimo = e instanceof Error ? e.name : 'erro de rede'
      }
    }
    throw new FalhaAsaas('asaas_indisponivel', `${method} ${path.split('?')[0]}: ${ultimo}`)
  }

  const recusou = (acao: string, r: Resposta) =>
    new FalhaAsaas('asaas_recusou', `${acao}: HTTP ${r.status} ${r.data?.errors?.[0]?.code ?? ''}`.trim())

  /** Um registro; null = não existe mais (404 ou marcado como removido). */
  async function buscar(tipo: 'subscriptions' | 'payments' | 'customers', id: string): Promise<any | null> {
    const r = await chamar(`/${tipo}/${encodeURIComponent(id)}`)
    if (r.status === 404) return null
    if (!r.ok || r.data?.id !== id) throw recusou(`GET ${tipo}`, r)
    return r.data.deleted === true ? null : r.data
  }

  async function listar(tipo: 'subscriptions' | 'payments' | 'customers', filtro: Record<string, string>): Promise<any[]> {
    const itens: any[] = []
    for (let pagina = 0; pagina < MAX_PAGINAS; pagina++) {
      const qs = new URLSearchParams({ ...filtro, limit: String(POR_PAGINA), offset: String(pagina * POR_PAGINA) })
      const r = await chamar(`/${tipo}?${qs}`)
      if (!r.ok || !Array.isArray(r.data?.data)) throw recusou(`LIST ${tipo}`, r)
      itens.push(...r.data.data)
      if (r.data.hasMore !== true) return itens.filter((x) => x?.id && x.deleted !== true)
    }
    throw new FalhaAsaas('asaas_recusou', `LIST ${tipo}: páginas demais`)
  }

  /** Remove e só volta sem erro com confirmação; qualquer resposta duvidosa é conferida com GET. */
  async function remover(tipo: 'subscriptions' | 'payments', id: string): Promise<boolean> {
    const r = await chamar(`/${tipo}/${encodeURIComponent(id)}`, 'DELETE')
    if (r.ok && r.data?.deleted === true) return true
    const atual = await buscar(tipo, id)
    if (!atual) return true
    // Paga entre a leitura e a remoção: não é mais cobrança em aberto e fica como está.
    if (tipo === 'payments' && atual.status && !EM_ABERTO.includes(atual.status)) return false
    throw recusou(`DELETE ${tipo}`, r)
  }

  try {
    // ── 1. Leituras: tudo que é desta pessoa ────────────────────────────────
    const assinaturas = new Map<string, any>()

    // As listas são reconferidas aqui: se o filtro do Asaas falhar, nada de terceiros entra.
    for (const s of await listar('subscriptions', { externalReference: userId })) {
      if (dono(s.externalReference, userId) === 'propria') assinaturas.set(s.id, s)
    }

    if (assinaturaSalva && !assinaturas.has(assinaturaSalva)) {
      const s = await buscar('subscriptions', assinaturaSalva)
      const de = s && dono(s.externalReference, userId)
      if (de === 'propria') {
        assinaturas.set(s.id, s)
      } else if (de === 'sem_dono') {
        const cliente = s.customer ? await buscar('customers', s.customer) : null
        if (!email || cliente?.email?.toLowerCase() !== email.toLowerCase()) {
          throw new FalhaAsaas('dono_nao_confirmado', `assinatura ${s.id} sem referência e com outro e-mail`)
        }
        assinaturas.set(s.id, s)
      } else if (de === 'outra_pessoa') {
        console.warn(`Assinatura salva ${s.id} é de outra conta: não será cancelada.`)
      }
    }

    // Assinaturas do app sem referência, achadas pelo cadastro com o mesmo e-mail.
    if (email) {
      for (const c of await listar('customers', { email })) {
        if (c.email?.toLowerCase() !== email.toLowerCase()) continue
        for (const s of await listar('subscriptions', { customer: c.id })) {
          if (s.customer !== c.id || assinaturas.has(s.id)) continue
          const de = dono(s.externalReference, userId)
          if (de === 'propria' || (de === 'sem_dono' && PLANO_DO_APP.test(s.description ?? ''))) assinaturas.set(s.id, s)
        }
      }
    }

    // Só EXPIRED e INACTIVE comprovadamente não geram cobrança nova.
    const paraCancelar = [...assinaturas.values()].filter((s) => s.status !== 'EXPIRED' && s.status !== 'INACTIVE')
    const canceladas = new Set(paraCancelar.map((s) => s.id))

    const cobrancas = new Set<string>()
    for (const status of EM_ABERTO) {
      for (const externalReference of [userId, `REG_${userId}`]) {
        for (const p of await listar('payments', { externalReference, status })) {
          // As em aberto de uma assinatura saem junto com ela (documentação do Asaas).
          if (dono(p.externalReference, userId) === 'propria' && EM_ABERTO.includes(p.status) && !canceladas.has(p.subscription)) cobrancas.add(p.id)
        }
      }
      for (const id of assinaturas.keys()) {
        if (canceladas.has(id)) continue
        for (const p of await listar('payments', { subscription: id, status })) {
          if (p.subscription === id && EM_ABERTO.includes(p.status)) cobrancas.add(p.id)
        }
      }
    }

    // ── 2. Cancelamentos ────────────────────────────────────────────────────
    for (const id of canceladas) {
      await remover('subscriptions', id)
      assinaturasCanceladas.push(id)
    }
    for (const id of cobrancas) {
      if (await remover('payments', id)) cobrancasRemovidas.push(id)
    }
    return { ok: true, assinaturasCanceladas, cobrancasRemovidas }
  } catch (e) {
    return {
      ok: false,
      motivo: e instanceof FalhaAsaas ? e.motivo : 'asaas_indisponivel',
      detalhe: e instanceof Error ? e.message : String(e),
      assinaturasCanceladas,
      cobrancasRemovidas,
    }
  }
}

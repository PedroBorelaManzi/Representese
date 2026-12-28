/* Lógica pura do error-alert (testada em error-alert.test.ts). Sem Deno, sem rede. */
import { identificarCausa, type Causa, type Gravidade } from './causes.ts'

export const HORA_MS = 60 * 60 * 1000
export const LIMITE_ERROS = 1 // erros (que não sejam cancelamento) que disparam
export const REAVISO_MS = 24 * HORA_MS
/** O app envia os registros em lotes de até 30 s: olhar só até 2 min atrás evita
 *  perder um erro que ainda estava a caminho na virada da hora. */
export const ATRASO_MS = 2 * 60 * 1000
export const JANELA_MAXIMA_MS = 24 * HORA_MS
const ESQUECER_MS = 7 * 24 * HORA_MS
const MAX_MEMORIA = 200
export const LIMITE_ALERTA_PCT = 80

/* ───────── Limpeza de texto ───────── */

const HOST_PROPRIO = /^(localhost|([\w-]+\.)*representese\.com)$/i

/** Remove dados pessoais e segredos. Endereços perdem query string e, se forem
 *  de fora, ficam "desarmados" para o leitor de e-mail não criar link. */
export function limpar(texto: unknown, max = 2000): string {
  let t = typeof texto === 'string' ? texto : texto == null ? '' : JSON.stringify(texto) ?? ''
  t = t.slice(0, 4000)
  t = t.replace(/\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s"'<>)]+/gi, (url) => {
    const m = /^[a-z0-9+.-]+:\/\/(?:[^/?#@]*@)?([^/:?#]+)(?::\d+)?([^?#]*)/i.exec(url)
    if (!m) return '[endereço]'
    if (!HOST_PROPRIO.test(m[1])) return `[endereço ${m[1].replace(/\./g, '[.]')}]`
    const linhaColuna = /:\d+:\d+$/.exec(url)?.[0] || ''
    return limparCaminho(m[2].replace(/:\d+:\d+$/, '')) + linhaColuna
  })
  t = t
    .replace(/\bwww\.[^\s"'<>)]+/gi, '[endereço]')
    .replace(/\beyJ[\w-]{5,}(\.[\w-]*){0,2}/g, '[token]')
    .replace(/\b(bearer|apikey|token|senha|password|secret)(["']?\s*[:= ]\s*["']?)(?=\S*\d)[^\s"',;]{6,}/gi, '$1$2[segredo]')
    .replace(/\?[\w.-]+=[^\s"'<>]*/g, '')
    .replace(/[\w.+-]{1,64}@[\w-]{1,63}(\.[\w-]{1,63})+/g, '[e-mail]')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '[id]')
    .replace(/\b\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}\b/g, '[cnpj]')
    .replace(/\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/g, '[cpf ou telefone]')
    .replace(/(\+?\b55[\s-]?)?(\(\d{2}\)|\b\d{2})[\s-]?9?\d{4}[\s-]?\d{4}\b/g, '[telefone]')
    .replace(/\b(?=[\w-]*\d)(?=[\w-]*[a-z])[\w-]{32,}\b/gi, '[código]')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
  return t.trim().slice(0, max)
}

/** Versão ainda mais restrita, para mandar à IA: nomes de arquivo e textos
 *  entre aspas (que podem ser nome de cliente) também saem. */
export function limparParaIA(texto: string, max = 300): string {
  return limpar(texto)
    .replace(/\([^()]*\)=\([^()]*\)/g, '(campo)=(valor)')
    .replace(/(["'`“])([^"'`“”\n]{1,200})(["'`”])/g, (tudo: string, _a: string, dentro: string, _f: string, pos: number, inteiro: string) => {
      const antes = inteiro.slice(Math.max(0, pos - 20), pos)
      const nomeTecnico = /(reading|setting|property|column|relation|table|function|constraint|policy|type|evaluating|module)\s*:?\s*$/i.test(antes)
      return nomeTecnico && /^[\w.$ -]{1,60}$/.test(dentro) ? tudo : '"[texto]"'
    })
    .replace(/[^:;,"'\n]+\.(pdf|xlsx?|csv|xml|docx?|png|jpe?g|webp|heic|txt)\b/gi, ' [arquivo]')
    .slice(0, max)
}

/** Chave de comparação: a mesma falha com ids, números ou arquivos de versões
 *  diferentes conta como um erro só. */
export function normalizar(mensagem: string): string {
  return limpar(mensagem)
    .toLowerCase()
    .replace(/^(uncaught\s+)?(\(in promise\)\s*)?((type|reference|range|syntax)?error:\s*)*/, '')
    .replace(/-[\w-]{8}\.(js|css)\b/g, '-*.$1')
    .replace(/\b(?![45]\d\d\b)\d+\b/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200)
}

/** Hash curto (cyrb53): a memória do antisspam não guarda texto de erro. */
export function impressao(texto: string): string {
  let a = 0xdeadbeef, b = 0x41c6ce57
  for (let i = 0; i < texto.length; i++) {
    const c = texto.charCodeAt(i)
    a = Math.imul(a ^ c, 2654435761)
    b = Math.imul(b ^ c, 1597334677)
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909)
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909)
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36)
}

/* ───────── Tela e aparelho ───────── */

const TELAS: Record<string, string> = {
  '/': 'Página inicial', '/landing': 'Página inicial', '/login': 'Login', '/register': 'Cadastro',
  '/recovery': 'Recuperar senha', '/checkout': 'Pagamento', '/planos': 'Planos',
  '/dashboard': 'Início do painel', '/dashboard/map': 'Mapa', '/dashboard/links': 'Links',
  '/dashboard/clientes': 'Clientes', '/dashboard/clientes/:id': 'Ficha do cliente',
  '/dashboard/clientes/:id/editar': 'Editar cliente', '/dashboard/empresas': 'Empresas',
  '/dashboard/entregas': 'Entregas', '/dashboard/produtos': 'Produtos', '/dashboard/agenda': 'Agenda',
  '/dashboard/pedidos': 'Pedidos', '/dashboard/comissoes': 'Comissões', '/dashboard/ranking': 'Ranking',
  '/dashboard/assistente': 'Assistente IA', '/dashboard/arquivos': 'Arquivos',
  '/dashboard/relatorios': 'Relatórios', '/enviar/:id': 'Envio de pedido por link',
}

/** Tira ids e o token do link público de pedido. */
function limparCaminho(caminho: string): string {
  return caminho
    .replace(/^\/enviar\/[^/]+/, '/enviar/:id')
    .replace(/^(\/dashboard\/clientes)\/[^/]+/, '$1/:id')
    .split('/')
    .map((p) => (/^[0-9a-f-]{20,}$/i.test(p) || /^\d+$/.test(p) ? ':id' : p))
    .join('/')
}

export function nomeDaTela(url: unknown): string {
  if (typeof url !== 'string' || !url) return 'não informada'
  let caminho: string
  try { caminho = new URL(url).pathname } catch { return 'não informada' }
  caminho = limparCaminho(caminho).replace(/(.)\/+$/, '$1')
  return TELAS[caminho] || limpar(caminho, 60) || 'não informada'
}

export function nomeDoAparelho(userAgent: unknown): string {
  const ua = typeof userAgent === 'string' ? userAgent : ''
  if (!ua) return 'não informado'
  if (/iphone/i.test(ua)) return 'iPhone'
  if (/ipad/i.test(ua)) return 'iPad'
  if (/android/i.test(ua)) return 'Android'
  const nav = /edg\//i.test(ua) ? 'Edge' : /opr\//i.test(ua) ? 'Opera' : /firefox\//i.test(ua) ? 'Firefox'
    : /chrome\//i.test(ua) ? 'Chrome' : /safari\//i.test(ua) ? 'Safari' : ''
  const so = /windows/i.test(ua) ? 'Windows' : /macintosh|mac os/i.test(ua) ? 'Mac' : /linux/i.test(ua) ? 'Linux' : ''
  const detalhe = [nav, so].filter(Boolean).join(', ')
  return detalhe ? `Navegador (${detalhe})` : 'Navegador'
}

export function horario(data: string | number | Date): string {
  const d = new Date(data)
  if (Number.isNaN(d.getTime())) return 'não informado'
  return new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(d).replace(',', ' às')
}

/* ───────── Agrupamento ───────── */

export interface RegistroErro {
  user_id: string | null
  created_at: string
  metadata: unknown
}

export interface Problema {
  chave: string
  origem: 'app' | 'servidor'
  causa: Causa
  vezes: number
  /** null = não se aplica (servidor). */
  pessoas: number | null
  telas: string[]
  aparelhos: string[]
  ultimo: string
  /** Já limpo de dados pessoais; ainda precisa ser escapado no HTML. */
  mensagem: string
  tecnico: string
  sugestaoIA?: { explicacao: string; sugestao: string }
}

const PESO: Record<Gravidade, number> = { 'Grave': 0, 'Atenção': 1, 'Sem ação': 2 }

export function ordenar(p: Problema[]): Problema[] {
  return [...p].sort((a, b) => PESO[a.causa.gravidade] - PESO[b.causa.gravidade] || b.vezes - a.vezes)
}

function lerMetadata(bruto: unknown): Record<string, unknown> {
  let m = bruto
  if (typeof m === 'string') { try { m = JSON.parse(m) } catch { return { message: m } } }
  return m && typeof m === 'object' ? m as Record<string, unknown> : {}
}

export function agrupar(registros: RegistroErro[]): { problemas: Problema[]; ignorados: number } {
  const grupos = new Map<string, { p: Problema; pessoas: Set<string>; stack: string; contexto: string }>()
  let ignorados = 0
  for (const r of registros) {
    const m = lerMetadata(r.metadata)
    const bruta = (typeof m.message === 'string' ? m.message : m.message == null ? '' : JSON.stringify(m.message)).slice(0, 4000)
    const stackBruta = typeof m.stack === 'string' ? m.stack.slice(0, 4000) : ''
    const contexto = limpar(m.context, 120)
    let causa = identificarCausa(bruta, stackBruta)

    // Fila offline desistiu: o que a pessoa fez pode existir só no aparelho
    // dela. Vale mais que o "cancelado": aqui houve perda, não desistência.
    const naoSubiu = contexto.startsWith('syncQueue.deadLetter')
    if (causa.ignorar && !naoSubiu) { ignorados++; continue }
    if (naoSubiu) {
      causa = {
        id: causa.id,
        titulo: 'alteração feita offline não subiu',
        gravidade: 'Grave',
        oQueAconteceu: `Uma alteração feita pela pessoa falhou várias vezes ao ser enviada e pode existir só no aparelho dela.${causa.ignorar ? '' : ` ${causa.oQueAconteceu}`}`,
        oQueFazer: `Peça para a pessoa não desinstalar o app nem limpar os dados.${causa.ignorar ? ' Envie o texto técnico ao programador.' : ` ${causa.oQueFazer}`}`,
      }
    }

    const chave = impressao(`app|${naoSubiu ? contexto : ''}|${causa.id}|${normalizar(bruta)}`)
    let g = grupos.get(chave)
    if (!g) {
      g = {
        pessoas: new Set(), stack: limpar(stackBruta, 1500), contexto,
        p: { chave, origem: 'app', causa, vezes: 0, pessoas: 0, telas: [], aparelhos: [], ultimo: r.created_at, mensagem: limpar(bruta, 300), tecnico: '' },
      }
      grupos.set(chave, g)
    }
    g.p.vezes++
    if (r.user_id) g.pessoas.add(r.user_id)
    if (Date.parse(r.created_at) > Date.parse(g.p.ultimo)) g.p.ultimo = r.created_at
    acrescentar(g.p.telas, nomeDaTela(m.url))
    acrescentar(g.p.aparelhos, nomeDoAparelho(m.userAgent))
  }
  const problemas = [...grupos.values()].map(({ p, pessoas, stack, contexto }) => {
    p.pessoas = pessoas.size
    const linhas = stack.split('\n').map((l) => l.trim())
      .filter((l) => l && !(p.mensagem && l.includes(p.mensagem))).slice(0, 4)
    p.tecnico = [
      `Mensagem: ${p.mensagem || '(vazia)'}`,
      contexto && `Contexto: ${contexto}`,
      `Tela: ${p.telas.join(', ')} | Aparelho: ${p.aparelhos.join(', ')} | ${p.vezes}x, último ${horario(p.ultimo)}`,
      ...linhas,
    ].filter(Boolean).join('\n').slice(0, 900)
    return p
  })
  return { problemas: ordenar(problemas), ignorados }
}

function acrescentar(lista: string[], item: string) {
  if (!lista.includes(item) && lista.length < 4) lista.push(item)
}

/* ───────── Servidor (função SQL opcional) ───────── */

export interface SaudeServidor {
  cron_failures?: { job: string; count: number; last_at: string; message: string | null }[] | null
  http_failures?: { at: string; status: number | null; timed_out: boolean | null; error: string | null }[] | null
  db_size_mb?: number | null
  connections?: number | null
  max_connections?: number | null
}

export function problemasDoServidor(
  saude: SaudeServidor | null,
  opts: { agora: Date; limiteBancoMb?: number | null; ultimaExecucao?: string | null },
): Problema[] {
  if (!saude) return []
  const lista: Problema[] = []
  const novo = (id: string, causa: Causa, extra: Partial<Problema>): Problema => ({
    chave: impressao(`servidor|${id}`), origem: 'servidor', causa, vezes: 1, pessoas: null, telas: [],
    aparelhos: ['Servidor'], ultimo: opts.agora.toISOString(), mensagem: '', tecnico: '', ...extra,
  })

  for (const f of saude.cron_failures || []) {
    const nome = limpar(f.job, 60) || 'sem nome'
    const msg = limpar(f.message, 300)
    const base = identificarCausa(msg)
    const conhecida = base.id.startsWith('banco-') || base.id === 'permissao-negada'
    lista.push(novo(`cron:${nome}`, {
      id: `cron-${base.id}`, titulo: `tarefa automática "${nome}" falhou`, gravidade: 'Grave',
      oQueAconteceu: `Uma tarefa agendada do sistema não terminou. ${conhecida ? base.oQueAconteceu : 'Causa ainda não identificada.'}`,
      oQueFazer: conhecida ? base.oQueFazer : 'Abra Supabase → Integrations → Cron, veja o histórico dessa tarefa e envie o texto técnico abaixo ao programador.',
    }, { vezes: f.count, ultimo: f.last_at, mensagem: msg, tecnico: `Tarefa: ${nome}\nMensagem: ${msg || '(vazia)'}` }))
  }

  const http = new Map<string, Problema>()
  const execucaoAnterior = opts.ultimaExecucao ? Date.parse(opts.ultimaExecucao) : NaN
  for (const f of saude.http_failures || []) {
    const quando = Date.parse(f.at)
    const semResposta = !f.status
    // O pg_net desiste de esperar em poucos segundos. Se este próprio alerta
    // demorou na execução anterior, a "falha" é dele mesmo: não avisar.
    if (semResposta && quando >= execucaoAnterior && quando - execucaoAnterior < 60_000) continue
    const id = semResposta ? 'sem-resposta' : String(f.status)
    let p = http.get(id)
    if (!p) {
      p = novo(`http:${id}`, {
        id: 'chamada-interna',
        titulo: semResposta ? 'chamada interna sem resposta a tempo' : `chamada interna falhou (código ${id})`,
        gravidade: semResposta || (f.status || 0) < 500 ? 'Atenção' : 'Grave',
        oQueAconteceu: semResposta
          ? 'O banco chamou um serviço e parou de esperar a resposta. O serviço pode ter terminado o trabalho mesmo assim.'
          : 'O banco chamou um serviço (normalmente uma função do próprio sistema) e recebeu erro. O registro não diz qual foi.',
        oQueFazer: 'Abra Supabase → Edge Functions → Logs no horário abaixo e veja qual função aparece com erro.',
      }, { vezes: 0, ultimo: f.at, mensagem: limpar(f.error, 200) })
      http.set(id, p)
    }
    p.vezes++
    if (quando > Date.parse(p.ultimo)) p.ultimo = f.at
    p.tecnico = `net._http_response: ${semResposta ? 'sem resposta' : `status ${id}`}, ${p.vezes}x${p.mensagem ? `\n${p.mensagem}` : ''}`
  }
  lista.push(...http.values())

  const recurso = (id: string, nome: string, usado: number | null | undefined, limite: number | null | undefined, unidade: string, fazer: string) => {
    if (!usado || !limite || limite <= 0) return
    const pct = Math.floor((usado / limite) * 100)
    if (pct < LIMITE_ALERTA_PCT) return
    const critico = pct >= 95
    const medida = `${Math.round(usado)} de ${Math.round(limite)} ${unidade}`
    lista.push(novo(`${id}:${critico ? 'critico' : 'alto'}`, {
      id, titulo: `${nome} em ${pct}%`, gravidade: critico ? 'Grave' : 'Atenção',
      oQueAconteceu: `No momento da checagem, o uso era de ${medida}.`, oQueFazer: fazer,
    }, { mensagem: medida, tecnico: `${nome}: ${medida} (${pct}%)` }))
  }
  recurso('conexoes', 'conexões do banco', saude.connections, saude.max_connections, 'conexões',
    'Veja em Supabase → Reports → Database se fica alto o dia todo. Se sim, aumente o Compute em Project Settings (sobe memória e conexões juntas). Se foi só um pico, acompanhe.')
  recurso('tamanho', 'espaço do banco', saude.db_size_mb, opts.limiteBancoMb, 'MB',
    'Antes que encha, aumente o espaço em Supabase → Project Settings → Compute and Disk ou peça ao programador para apagar registros antigos.')
  return ordenar(lista)
}

/* ───────── Antisspam ───────── */

export interface Memoria {
  v: 1
  /** Até onde os erros já foram analisados. */
  ate: string | null
  ultimaExecucao: string | null
  erros: Record<string, { avisado: string; vezes: number; pendentes: number; visto: string }>
}

export const memoriaVazia = (): Memoria => ({ v: 1, ate: null, ultimaExecucao: null, erros: {} })

export function lerMemoria(valor: unknown): Memoria {
  const m = memoriaVazia()
  try {
    const o = typeof valor === 'string' ? JSON.parse(valor) : valor
    if (!o || o.v !== 1) return m
    const data = (x: unknown) => (typeof x === 'string' && !Number.isNaN(Date.parse(x)) ? x : null)
    for (const [k, e] of Object.entries((o.erros || {}) as Record<string, any>)) {
      if (e && data(e.avisado) && data(e.visto)) {
        m.erros[k] = { avisado: e.avisado, visto: e.visto, vezes: Number(e.vezes) || 1, pendentes: Number(e.pendentes) || 0 }
      }
    }
    m.ate = data(o.ate)
    m.ultimaExecucao = data(o.ultimaExecucao)
    return m
  } catch {
    return memoriaVazia()
  }
}

/** Continua de onde a última execução parou; sem memória, a última hora. */
export function janela(memoria: Memoria, agora: Date): { de: string; ate: string } {
  const ate = agora.getTime() - ATRASO_MS
  const anterior = memoria.ate ? Date.parse(memoria.ate) : NaN
  const de = Number.isNaN(anterior) || anterior > ate ? ate - HORA_MS : Math.max(anterior, ate - JANELA_MAXIMA_MS)
  return { de: new Date(de).toISOString(), ate: new Date(ate).toISOString() }
}

export type Motivo = { tipo: 'novo' } | { tipo: 'cresceu'; antes: number } | { tipo: 'continua'; desde: string; total: number }
export interface Aviso { problema: Problema; motivo: Motivo }

export function decidir(problemas: Problema[], memoria: Memoria, agora: Date): { avisar: Aviso[]; calados: Problema[] } {
  const avisar: Aviso[] = []
  const calados: Problema[] = []
  for (const problema of problemas) {
    if (problema.vezes < LIMITE_ERROS) continue
    const antes = memoria.erros[problema.chave]
    if (!antes) {
      avisar.push({ problema, motivo: { tipo: 'novo' } })
    } else if (problema.vezes >= antes.vezes * 3 && problema.vezes >= antes.vezes + 4) {
      avisar.push({ problema, motivo: { tipo: 'cresceu', antes: antes.vezes } })
    } else if (agora.getTime() - Date.parse(antes.avisado) >= REAVISO_MS) {
      avisar.push({ problema, motivo: { tipo: 'continua', desde: antes.avisado, total: antes.pendentes + problema.vezes } })
    } else {
      calados.push(problema)
    }
  }
  return { avisar, calados }
}

/** Chamar só depois do Resend confirmar (ou quando não havia o que avisar). */
export function atualizarMemoria(memoria: Memoria, avisar: Aviso[], calados: Problema[], agora: Date, ate: string): Memoria {
  const iso = agora.toISOString()
  const erros = { ...memoria.erros }
  for (const { problema } of avisar) erros[problema.chave] = { avisado: iso, vezes: problema.vezes, pendentes: 0, visto: iso }
  for (const p of calados) {
    const e = erros[p.chave]
    if (e) erros[p.chave] = { ...e, pendentes: e.pendentes + p.vezes, visto: iso }
  }
  const vivos = Object.entries(erros)
    .filter(([, e]) => agora.getTime() - Date.parse(e.visto) < ESQUECER_MS)
    .sort(([, a], [, b]) => Date.parse(b.visto) - Date.parse(a.visto))
    .slice(0, MAX_MEMORIA)
  return { v: 1, ate, ultimaExecucao: iso, erros: Object.fromEntries(vivos) }
}

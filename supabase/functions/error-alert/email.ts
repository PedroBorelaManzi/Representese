/* Monta o e-mail do error-alert. Todo texto variável passa por esc(). */
import { horario, type Aviso, type Motivo, type Problema, type SaudeServidor } from './logic.ts'
import type { Gravidade } from './causes.ts'

const MAX_DETALHADOS = 8
const MAX_LINHAS = 30

export function esc(v: unknown): string {
  return String(v ?? '').replace(/[&<>"'`]/g, (c) => `&#${c.charCodeAt(0)};`)
}

const CORES: Record<Gravidade, string> = {
  'Grave': 'background:#fee2e2;color:#991b1b',
  'Atenção': 'background:#fef3c7;color:#78350f',
  'Sem ação': 'background:#e2e8f0;color:#334155',
}

const maiuscula = (t: string) => t.charAt(0).toUpperCase() + t.slice(1)

function textoMotivo(m: Motivo): string {
  if (m.tipo === 'novo') return 'Primeiro aviso deste erro.'
  if (m.tipo === 'cresceu') return `Aumentou bastante: no último aviso eram ${m.antes}.`
  return `Continua acontecendo: ${m.total} vezes desde o último aviso (${horario(m.desde)}).`
}

export function montarAssunto(avisar: Aviso[]): string {
  const p = avisar[0].problema
  const ehRecurso = p.causa.id === 'conexoes' || p.causa.id === 'tamanho'
  const prefixo = ehRecurso ? 'Aviso do servidor' : p.origem === 'servidor' ? 'Erro no servidor' : 'Erro no app'
  const detalhe = p.causa.id === 'desconhecida' && p.mensagem ? `: ${p.mensagem.slice(0, 50)}` : ''
  const vezes = ehRecurso ? '' : ` (${p.vezes}x)`
  const resto = avisar.length - 1
  const mais = resto === 0 ? '' : resto === 1 ? ' e mais 1 problema' : ` e mais ${resto} problemas`
  return `${prefixo}: ${p.causa.titulo}${detalhe}${vezes}${mais}`.replace(/\s+/g, ' ')
}

function linhas(p: Problema): [string, string][] {
  const base: [string, string][] = []
  if (p.telas.length) base.push(['Tela', p.telas.join(', ')])
  base.push(['Vezes', String(p.vezes)])
  if (p.pessoas !== null) base.push(['Afetados', p.pessoas === 1 ? '1 pessoa' : `${p.pessoas} pessoas`])
  base.push(['Aparelho', p.aparelhos.join(', ')], ['Último', `${horario(p.ultimo)} (Brasília)`])
  return base
}

function cartao({ problema: p, motivo }: Aviso): string {
  const ia = p.sugestaoIA
    ? `<div style="margin:12px 0 0;padding:12px;background:#f1f5f9;border-radius:8px;font-size:14px;line-height:1.5;color:#334155"><strong>Sugestão da IA, conferir:</strong> ${esc(p.sugestaoIA.explicacao)} ${esc(p.sugestaoIA.sugestao)}</div>`
    : ''
  const tabela = linhas(p)
    .map(([k, v]) => `<tr><td style="padding:2px 14px 2px 0;color:#64748b;vertical-align:top">${esc(k)}</td><td style="padding:2px 0">${esc(v)}</td></tr>`)
    .join('')
  return `
<div style="margin:0 0 16px;padding:18px;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px">
  <span style="display:inline-block;padding:3px 10px;border-radius:999px;font-size:12px;font-weight:700;${CORES[p.causa.gravidade]}">${esc(p.causa.gravidade)}</span>
  <h2 style="margin:10px 0 6px;font-size:18px;line-height:1.3;color:#0f172a">${esc(maiuscula(p.causa.titulo))}</h2>
  <p style="margin:0 0 12px;font-size:15px;line-height:1.5;color:#334155">${esc(p.causa.oQueAconteceu)}</p>
  <div style="padding:12px;background:#ecfdf5;border-radius:8px;font-size:15px;line-height:1.5;color:#064e3b"><strong>O que fazer:</strong> ${esc(p.causa.oQueFazer)}</div>${ia}
  <table role="presentation" cellpadding="0" cellspacing="0" style="margin:14px 0 0;font-size:14px;line-height:1.5;color:#334155">${tabela}</table>
  <p style="margin:8px 0 0;font-size:13px;color:#64748b">${esc(textoMotivo(motivo))}</p>
  <p style="margin:14px 0 4px;font-size:12px;color:#64748b">Texto técnico (para colar numa IA ou enviar ao programador):</p>
  <pre style="margin:0;padding:10px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;font-family:Menlo,Consolas,monospace;font-size:12px;line-height:1.45;color:#334155;white-space:pre-wrap;word-break:break-word">${esc(p.tecnico)}</pre>
</div>`
}

export interface DadosEmail {
  avisar: Aviso[]
  calados: Problema[]
  de: string
  ate: string
  saude: SaudeServidor | null
  /** Total no banco, quando passou do que foi lido. */
  totalAcimaDoLido?: number | null
}

export function montarEmail(d: DadosEmail): { subject: string; html: string; text: string } {
  const subject = montarAssunto(d.avisar)
  const detalhados = d.avisar.slice(0, MAX_DETALHADOS)
  const resto = d.avisar.slice(MAX_DETALHADOS).map((a) => a.problema)
  const resumo = (p: Problema) =>
    `${maiuscula(p.causa.titulo)} (${p.vezes}x)${p.causa.id === 'desconhecida' ? `: ${p.mensagem.slice(0, 80)}` : ''}`
  const lista = (titulo: string, ps: Problema[]) => ({
    titulo,
    itens: [...ps.slice(0, MAX_LINHAS).map(resumo), ...(ps.length > MAX_LINHAS ? [`e mais ${ps.length - MAX_LINHAS}`] : [])],
  })
  const listas = [
    ...(resto.length ? [lista('Outros problemas', resto)] : []),
    ...(d.calados.length ? [lista('Já avisados antes e ainda acontecendo', d.calados)] : []),
  ]
  const notas = [
    d.totalAcimaDoLido ? `Houve ${d.totalAcimaDoLido} erros no período; as contagens acima usam só os mais recentes.` : '',
    d.saude ? notaSaude(d.saude) : 'Este aviso cobre só os erros que o app registrou. Os dados do servidor não estavam disponíveis nesta checagem.',
    'Um erro já avisado só volta se aumentar bastante ou se aparecer de novo depois de 24 horas.',
  ].filter(Boolean)

  const periodo = `Entre ${horario(d.de)} e ${horario(d.ate)}, horário de Brasília`
  const html = `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:0;background:#f1f5f9">
<div style="max-width:600px;margin:0 auto;padding:20px 12px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif">
<h1 style="margin:0 4px 4px;font-size:20px;line-height:1.3;color:#0f172a">${d.avisar.length === 1 ? '1 problema para você ver' : `${d.avisar.length} problemas para você ver`}</h1>
<p style="margin:0 4px 16px;font-size:14px;color:#475569">${esc(periodo)}</p>
${detalhados.map(cartao).join('')}
${listas.map((l) => `<p style="margin:16px 4px 4px;font-size:14px;font-weight:700;color:#334155">${esc(l.titulo)}</p><ul style="margin:0 4px;padding-left:18px;font-size:14px;line-height:1.5;color:#334155">${l.itens.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>`).join('')}
${notas.map((n) => `<p style="margin:10px 4px 0;font-size:12px;line-height:1.5;color:#475569">${esc(n)}</p>`).join('')}
</div></body></html>`

  const text = [
    periodo, '',
    ...detalhados.flatMap(({ problema: p, motivo }) => [
      `[${p.causa.gravidade}] ${maiuscula(p.causa.titulo)}`,
      p.causa.oQueAconteceu,
      `O que fazer: ${p.causa.oQueFazer}`,
      ...(p.sugestaoIA ? [`Sugestão da IA, conferir: ${p.sugestaoIA.explicacao} ${p.sugestaoIA.sugestao}`] : []),
      ...linhas(p).map(([k, v]) => `${k}: ${v}`),
      textoMotivo(motivo), 'Texto técnico:', p.tecnico, '',
    ]),
    ...listas.flatMap((l) => [l.titulo, ...l.itens.map((i) => `- ${i}`), '']),
    ...notas,
  ].join('\n')
  return { subject, html, text }
}

function notaSaude(s: SaudeServidor): string {
  const partes = [
    s.db_size_mb != null ? `banco com ${Math.round(s.db_size_mb)} MB` : '',
    s.connections != null && s.max_connections ? `${s.connections} de ${s.max_connections} conexões em uso` : '',
  ].filter(Boolean)
  return partes.length
    ? `Servidor no momento da checagem: ${partes.join(', ')}. O uso de memória não é medido aqui: veja Supabase → Reports → Database.`
    : ''
}

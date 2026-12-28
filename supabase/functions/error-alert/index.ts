import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { timingSafeEqual } from "https://deno.land/std@0.168.0/crypto/timing_safe_equal.ts"
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { executar, textoErro, type Banco } from './run.ts'
import type { RegistroErro } from './logic.ts'

function constantTimeEquals(a: string, b: string): boolean {
  const encoder = new TextEncoder()
  const aBytes = encoder.encode(a)
  const bBytes = encoder.encode(b)
  return aBytes.length === bBytes.length && timingSafeEqual(aBytes, bBytes)
}

/* Alerta de erros: chamado de hora em hora pelo pg_cron. Lê os
   `error_occurred` de audit_logs, explica cada um em português com a solução
   sugerida e manda e-mail ao dono a partir de 1 erro, sem repetir o que já
   avisou. Regras em logic.ts, causas conhecidas em causes.ts.
   Autenticação: token interno no header (o cron envia), sem JWT. */

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
// Endereço de quem recebe o alerta: secret ALERT_TO, definido no painel do Supabase.
const ALERT_TO = (Deno.env.get('ALERT_TO') || '').trim()
const ALERT_FROM = 'Representese <suporte@representese.com>'
const STATE_KEY = 'error_alert_state' // em internal_config; nunca tocar em cron_token
const MAX_REGISTROS = 1000 // teto do Supabase por consulta
const SAUDE_TIMEOUT_MS = 3000

function json(corpo: unknown, status = 200): Response {
  return new Response(JSON.stringify(corpo), { status, headers: { 'Content-Type': 'application/json' } })
}

// deno-lint-ignore no-explicit-any
function criarBanco(admin: any): Banco {
  return {
    async lerMemoria() {
      const { data, error } = await admin.from('internal_config').select('value').eq('key', STATE_KEY).limit(1)
      if (error) throw error
      return data?.[0]?.value ?? null
    },
    async gravarMemoria(value) {
      const { data, error } = await admin.from('internal_config').update({ value }).eq('key', STATE_KEY).select('key')
      if (error) throw error
      if (data?.length) return
      const { error: erroInsert } = await admin.from('internal_config').insert({ key: STATE_KEY, value })
      if (erroInsert) throw erroInsert
    },
    async lerErros(de, ate) {
      const { data, count, error } = await admin
        .from('audit_logs')
        .select('user_id, created_at, metadata', { count: 'exact' })
        .eq('action', 'error_occurred')
        .gte('created_at', de)
        .lt('created_at', ate)
        .order('created_at', { ascending: false })
        .limit(MAX_REGISTROS)
      if (error) throw error
      const registros = (data || []) as RegistroErro[]
      return { registros, total: count ?? registros.length }
    },
    async lerSaude(de, ate) {
      const { data, error } = await admin
        .rpc('error_alert_server_health', { p_since: de, p_until: ate })
        .abortSignal(AbortSignal.timeout(SAUDE_TIMEOUT_MS))
      if (error) throw error // inclui "função não existe": migration ainda não aplicada
      return data ?? null
    },
  }
}

serve(async (req) => {
  try {
    const admin = createClient(SUPABASE_URL!, SUPABASE_SERVICE_ROLE_KEY!)

    // Só o cron pode disparar: o token esperado vive em internal_config
    // (tabela sem acesso público) e o pg_cron envia o mesmo valor no header.
    const token = req.headers.get('x-internal-token')
    const { data: cfg } = await admin
      .from('internal_config')
      .select('value')
      .eq('key', 'cron_token')
      .single()
    if (!cfg?.value || !token || !constantTimeEquals(token, cfg.value)) {
      return json({ success: false, message: 'Não autorizado.' }, 401)
    }

    const resultado = await executar({
      agora: new Date(),
      banco: criarBanco(admin),
      fetch,
      resendKey: Deno.env.get('RESEND_API_KEY'),
      geminiKey: Deno.env.get('GEMINI_API_KEY'),
      de: ALERT_FROM,
      para: ALERT_TO,
      // Opcional: tamanho máximo do banco no plano contratado. Sem isso, o
      // tamanho aparece no e-mail, mas não gera aviso.
      limiteBancoMb: Number(Deno.env.get('ALERT_DB_LIMIT_MB')) || null,
    })
    return json(resultado, resultado.success ? 200 : 502)
  } catch (e) {
    console.error('Erro no error-alert:', textoErro(e))
    return json({ success: false, alerted: false, message: 'Falha ao verificar os erros.' }, 500)
  }
})

import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { excluirConta } from './exclusao.ts'
import { ehUuid } from './asaas.ts'

/* Exclusão de conta (LGPD — direito ao esquecimento).
   O usuário autenticado exclui a própria conta por padrão. Um admin
   (user_settings.is_admin) pode excluir a conta de OUTRO usuário passando
   { targetUserId } no corpo — usado pelo painel Gerenciar Usuários.

   Fluxo (em exclusao.ts):
   1. Cancela no Asaas TODAS as assinaturas da pessoa e remove as cobranças em
      aberto (asaas.ts). Sem certeza do cancelamento, para aqui com 502 e nada
      é apagado. Sem reembolso de período já pago (anual incluso).
   2. Registra o feedback de saída em account_deletion_feedback. A linha NÃO tem
      FK pra auth.users, então sobrevive à exclusão. Só pra auto-exclusão.
   3. Apaga os arquivos do Storage (client_vault e user_files, em userId/...)
   4. Apaga as linhas das tabelas do usuário, filhos antes dos pais
   5. Apaga o usuário do Auth
   Assinatura da App Store/Google Play não pode ser cancelada pelo servidor: a
   resposta traz `aviso` pedindo pra pessoa cancelar na loja. */

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
const ASAAS_API_KEY = Deno.env.get('ASAAS_API_KEY')

const jsonResponse = (body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(body), { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status });

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  try {
    const authHeader = req.headers.get('Authorization')
    if (!authHeader) {
      return jsonResponse({ success: false, message: 'Não autorizado.' }, 401)
    }

    const { data: { user }, error: userError } = await createClient(
      SUPABASE_URL!, Deno.env.get('SUPABASE_ANON_KEY')!,
      { global: { headers: { Authorization: authHeader } } }
    ).auth.getUser()

    if (userError || !user) {
      return jsonResponse({ success: false, message: 'Sessão inválida ou expirada.' }, 401)
    }

    const admin = createClient(SUPABASE_URL!, SUPABASE_SERVICE_ROLE_KEY!)

    // Alvo da exclusão: o próprio usuário por padrão, ou — só se quem chamou
    // for admin — outro usuário informado no corpo (painel Gerenciar Usuários).
    let userId = user.id
    let body: {
      targetUserId?: string
      reason_category?: string
      reason_text?: string
      improvement_text?: string
    } = {}
    try { body = await req.json() } catch { /* corpo vazio = auto-exclusão */ }

    let deletedBy: 'self' | 'admin' = 'self'
    if (body.targetUserId && body.targetUserId !== user.id) {
      const { data: callerSettings } = await admin
        .from('user_settings')
        .select('is_admin')
        .eq('user_id', user.id)
        .single()
      if (!callerSettings?.is_admin) {
        return jsonResponse({ success: false, message: 'Sem permissão pra excluir outra conta.' }, 403)
      }
      if (!ehUuid(body.targetUserId)) {
        return jsonResponse({ success: false, message: 'Usuário inválido.' }, 400)
      }
      userId = body.targetUserId
      deletedBy = 'admin'
    }

    const { status, ...resposta } = await excluirConta(admin, {
      userId,
      deletedBy,
      feedback: body,
      asaas: { apiKey: ASAAS_API_KEY },
    })
    return jsonResponse(resposta, status)
  } catch (error) {
    console.error('Erro geral na exclusão de conta:', error)
    return jsonResponse({ success: false, message: 'Erro interno.' }, 500)
  }
})

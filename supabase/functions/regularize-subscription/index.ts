// supabase/functions/regularize-subscription/index.ts
import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

const ASAAS_API_KEY = Deno.env.get('ASAAS_API_KEY')
const ASAAS_API_URL = 'https://www.asaas.com/api/v3'
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')
const SUPABASE_ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')

// Mesma tabela de process-checkout — ANNUAL é o valor TOTAL do ano (não o
// mensal equivalente). Antes, esta função sempre cobrava PLAN_PRICES[planId]
// (o preço mensal) na regularização, mesmo de quem estava no plano anual —
// cobraria o valor mensal pra reativar um Profissional anual.
const PLAN_PRICES: Record<string, Record<string, number>> = {
  'exclusivo': { MONTHLY: 49.9, SEMIANNUAL: 39.9, ANNUAL: 538.8 },
  'profissional': { MONTHLY: 79.9, SEMIANNUAL: 63.9, ANNUAL: 862.8 },
  'master': { MONTHLY: 99.9, SEMIANNUAL: 79.9, ANNUAL: 1078.8 },
  'default': { MONTHLY: 79.9, SEMIANNUAL: 63.9, ANNUAL: 862.8 }
}

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  try {
    // O userId vem sempre da sessão autenticada, nunca do corpo da requisição —
    // sem isso, qualquer usuário logado podia passar o ID de outra pessoa aqui
    // e gerar uma cobrança no Asaas em nome dela.
    const authHeader = req.headers.get('Authorization')
    if (!authHeader) {
      return new Response(JSON.stringify({ success: false, message: 'Nenhum token fornecido.' }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        status: 401,
      })
    }

    const { data: { user: caller }, error: callerError } = await createClient(
      SUPABASE_URL!,
      SUPABASE_ANON_KEY!,
      { global: { headers: { Authorization: authHeader } } }
    ).auth.getUser()

    if (callerError || !caller) {
      return new Response(JSON.stringify({ success: false, message: 'Sessão inválida.' }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        status: 401,
      })
    }

    const userId = caller.id

    console.log(`Regularização v1.0.5 - Iniciando para: ${userId}`)

    const supabase = createClient(SUPABASE_URL!, SUPABASE_SERVICE_ROLE_KEY!)
    const { data: { user }, error: authError } = await supabase.auth.admin.getUserById(userId)
    if (authError || !user) throw new Error('Usuário não encontrado.')

    // billing_cycle vive em user_entitlements (gravado pelo webhook e pelo
    // process-checkout a cada cobrança confirmada) — é isso que diz se essa
    // pessoa está no mensal ou no anual. Sem registro ainda, assume mensal.
    // plan_id também vive aqui: user_settings não tem essa coluna, e a leitura
    // antiga falhava em silêncio e cobrava sempre o Profissional.
    const { data: entitlement, error: entitlementError } = await supabase
      .from('user_entitlements')
      .select('plan_id, billing_cycle, subscription_status, current_period_end')
      .eq('user_id', userId)
      .maybeSingle()
    if (entitlementError) throw new Error('Não foi possível ler sua assinatura. Tente de novo em instantes.')
    if (
      entitlement?.subscription_status === 'active' &&
      entitlement.current_period_end &&
      new Date(entitlement.current_period_end).getTime() > Date.now()
    ) {
      throw new Error('Sua assinatura já está ativa. Não há nada a regularizar.')
    }
    const cycle = (entitlement?.billing_cycle as 'MONTHLY' | 'SEMIANNUAL' | 'ANNUAL' | null) || 'MONTHLY'

    const searchResp = await fetch(`${ASAAS_API_URL}/customers?email=${encodeURIComponent(user.email!)}`, {
      headers: {
        'access_token': ASAAS_API_KEY!,
        'Content-Type': 'application/json'
      }
    })

    if (!searchResp.ok) {
      const errorText = await searchResp.text()
      throw new Error(`Erro API Asaas: ${searchResp.status} - ${errorText}`)
    }

    const searchData = await searchResp.json()
    const asaasCustomerId = searchData.data?.[0]?.id

    if (!asaasCustomerId) {
      throw new Error(`E-mail ${user.email} não encontrado no Asaas.`)
    }

    const planId = entitlement?.plan_id
    if (!planId || planId === 'default' || !PLAN_PRICES[planId]) {
      throw new Error('Não encontramos o seu plano. Escolha um plano na página de planos.')
    }
    let totalToPay = PLAN_PRICES[planId][cycle]

    // Desconto de indicador (programa de indicação) já conquistado por essa
    // pessoa — mesma regra do process-checkout, aplicado aqui porque
    // regularizar também gera uma cobrança avulsa, sem assinatura recorrente
    // pra sincronizar depois.
    const { data: referralSettings } = await supabase.from('user_settings').select('referral_discount_pct').eq('user_id', userId).maybeSingle()
    const myReferralPct = referralSettings?.referral_discount_pct || 0
    if (myReferralPct > 0) {
      totalToPay = totalToPay - (totalToPay * myReferralPct / 100)
    }

    const paymentResp = await fetch(`${ASAAS_API_URL}/payments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'access_token': ASAAS_API_KEY! },
      body: JSON.stringify({
        customer: asaasCustomerId,
        billingType: 'UNDEFINED',
        value: totalToPay,
        dueDate: new Date().toISOString().split('T')[0],
        // Mesmo formato de descrição do process-checkout ("Plano X - CICLO")
        // — é assim que o handle-asaas-webhook identifica, quando esse
        // pagamento for confirmado, se deve estender o acesso por 32 dias
        // (mensal) ou 370 dias (anual). Com a descrição antiga
        // ("Regularização (Plano X)") o webhook não reconhecia o ciclo e
        // sempre assumia mensal — derrubando de novo em ~1 mês quem tinha
        // acabado de regularizar um plano anual.
        description: `Plano ${planId} - ${cycle}`,
        externalReference: `REG_${userId}`
      })
    })

    const responseText = await paymentResp.text()
    const paymentData = JSON.parse(responseText)

    if (!paymentResp.ok) {
      throw new Error(`Erro ao gerar fatura: ${paymentData.errors?.[0]?.description || 'Erro desconhecido'}`)
    }

    return new Response(JSON.stringify({ success: true, invoiceUrl: paymentData.invoiceUrl }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      status: 200
    })

  } catch (error: any) {
    return new Response(JSON.stringify({ success: false, message: error.message }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      status: 400
    })
  }
})


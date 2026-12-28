import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { timingSafeEqual } from "https://deno.land/std@0.168.0/crypto/timing_safe_equal.ts"
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { registerPendingReferral, recomputeReferrerOf, markReferralOfferRedeemed } from './referral.ts'
import { revenueCatFields } from './iapFields.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')

function constantTimeEquals(a: string, b: string): boolean {
  const encoder = new TextEncoder()
  const aBytes = encoder.encode(a)
  const bBytes = encoder.encode(b)
  return aBytes.length === bBytes.length && timingSafeEqual(aBytes, bBytes)
}

// Espelha o mapa em src/lib/iosPlansData.ts — a Edge Function não importa
// src/, então o mapa de planos e o período (mensal/anual, embutido no
// identifier da Offering do RevenueCat) precisam ser resolvidos aqui.
const PLAN_IDS = ['exclusivo', 'profissional', 'master'];

// Eventos que liberam/mantêm acesso.
const ACTIVE_EVENTS = new Set(['INITIAL_PURCHASE', 'RENEWAL', 'UNCANCELLATION', 'PRODUCT_CHANGE']);
// Eventos que derrubam o acesso.
const INACTIVE_EVENTS = new Set(['EXPIRATION']);
// Só sinalizam "vai cancelar no fim do período" — não derruba na hora.
const CANCEL_AT_PERIOD_END_EVENTS = new Set(['CANCELLATION']);
// Billing retry: mantém acesso durante o grace period, mas sinaliza problema.
const PAST_DUE_EVENTS = new Set(['BILLING_ISSUE']);

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  try {
    const supabase = createClient(SUPABASE_URL!, SUPABASE_SERVICE_ROLE_KEY!)
    const body = await req.json()
    const event = body?.event

    // O RevenueCat manda de volta, sem modificar, o valor exato configurado
    // no campo "Authorization header" do dashboard (Project Settings →
    // Webhooks) — configurar lá com o mesmo valor de REVENUECAT_WEBHOOK_TOKEN,
    // com ou sem o prefixo "Bearer " (aceitamos os dois formatos).
    const authHeader = req.headers.get('authorization') || ''
    const receivedToken = authHeader.replace(/^Bearer\s+/i, '')
    const expectedToken = Deno.env.get('REVENUECAT_WEBHOOK_TOKEN')

    const tokenOk = !!expectedToken && (
      constantTimeEquals(receivedToken, expectedToken) || constantTimeEquals(authHeader, expectedToken)
    )
    if (!tokenOk) {
      console.error('Tentativa de acesso bloqueada: Token Inválido ou Ausente')
      return new Response(JSON.stringify({ message: 'Acesso não autorizado' }), { status: 401 })
    }

    if (!event?.id) {
      return new Response(JSON.stringify({ message: 'Evento sem id' }), { status: 200 })
    }

    // Idempotência: o RevenueCat pode reenviar o mesmo evento.
    const { error: dupError } = await supabase.from('iap_webhook_events').insert({
      event_id: event.id, event_type: event.type || 'unknown'
    });
    if (dupError && dupError.code === '23505') {
      return new Response(JSON.stringify({ success: true, duplicate: true }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 200 })
    }

    // app_user_id foi setado como o id do usuário no Supabase logo no login
    // (ver Purchases.logIn em src/lib/iap.ts) — sem isso não tem como saber
    // de quem é essa compra.
    const userId: string | undefined = event.app_user_id;
    if (!userId) {
      return new Response(JSON.stringify({ message: 'Sem app_user_id' }), { status: 200 })
    }

    const eventType: string = event.type || '';
    const productId: string = event.product_id || '';

    // iOS: productId "com.representese.app.<plano>.<monthly|annual>".
    // Google Play: "<subscriptionId>:<basePlanId>", ex. "com.representese.app.master.sub:annual".
    // Em ambos o nome do plano e "annual" aparecem no texto.
    const planMatch = PLAN_IDS.find((p) => productId.includes(`.${p}.`) || productId.includes(`.${p}:`) || productId.endsWith(`.${p}`));
    const billingCycle = /annual|anual|yearly/i.test(productId) ? 'ANNUAL' : 'MONTHLY';
    // event.store: APP_STORE | PLAY_STORE (RevenueCat)
    const provider = String(event.store || '').toUpperCase() === 'PLAY_STORE' ? 'play_iap' : 'ios_iap';

    const updateData: any = {
      updated_at: new Date().toISOString(),
      subscription_provider: provider,
      iap_app_user_id: userId,
    };

    if (event.original_transaction_id) {
      updateData.iap_original_transaction_id = String(event.original_transaction_id);
    }
    // Loja, produto, preço pago, país, sandbox/produção, renovação: aparecem na Ficha Completa do admin.
    Object.assign(updateData, revenueCatFields(event));

    // Quem migrou da loja para o Asaas continua recebendo eventos da assinatura
    // ANTIGA da loja (cobrança falhou, cancelou, expirou). Se há assinatura Asaas
    // e o acesso pago vai além do fim da assinatura da loja, esses eventos não
    // podem derrubar nem encurtar o acesso.
    if (!ACTIVE_EVENTS.has(eventType)) {
      const [{ data: ent, error: entReadErr }, { data: sett, error: settReadErr }] = await Promise.all([
        supabase.from('user_entitlements').select('current_period_end').eq('user_id', userId).maybeSingle(),
        supabase.from('user_settings').select('asaas_subscription_id').eq('user_id', userId).maybeSingle(),
      ]);
      if (entReadErr || settReadErr) {
        // Sem saber se há acesso pago, melhor o RevenueCat reenviar do que bloquear alguém.
        await supabase.from('iap_webhook_events').delete().eq('event_id', event.id);
        return new Response(JSON.stringify({ error: 'Falha ao ler o acesso atual' }), { status: 500 });
      }
      const paidUntil = ent?.current_period_end ? new Date(ent.current_period_end).getTime() : 0;
      const storeEnd = Number(event.expiration_at_ms) || Date.now();
      const DAY_MS = 24 * 60 * 60 * 1000;
      if (sett?.asaas_subscription_id && paidUntil > Date.now() && paidUntil > storeEnd + DAY_MS) {
        console.log(`Evento ${eventType} da loja ignorado: acesso pago pelo Asaas até ${ent!.current_period_end}`);
        return new Response(JSON.stringify({ success: true, ignored: eventType, reason: 'asaas_active' }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 200 });
      }
    }

    if (ACTIVE_EVENTS.has(eventType)) {
      updateData.subscription_status = 'active';
      updateData.cancel_at_period_end = false;
      if (planMatch) updateData.plan_id = planMatch;
      updateData.billing_cycle = billingCycle;
      if (event.expiration_at_ms) {
        updateData.current_period_end = new Date(event.expiration_at_ms).toISOString();
      }
    } else if (PAST_DUE_EVENTS.has(eventType)) {
      updateData.subscription_status = 'past_due';
    } else if (CANCEL_AT_PERIOD_END_EVENTS.has(eventType)) {
      updateData.cancel_at_period_end = true;
      // Continua ativo até acabar o período já pago — não mexe em subscription_status.
      if (event.expiration_at_ms) {
        updateData.current_period_end = new Date(event.expiration_at_ms).toISOString();
      }
    } else if (INACTIVE_EVENTS.has(eventType)) {
      updateData.subscription_status = 'inactive';
    } else {
      // TRANSFER, TEST, SUBSCRIPTION_PAUSED, etc. — nada a fazer ainda.
      return new Response(JSON.stringify({ success: true, ignored: eventType }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 200 })
    }

    const { error: entErr } = await supabase.from('user_entitlements').upsert({
      user_id: userId,
      ...updateData
    }, { onConflict: 'user_id' })
    if (entErr) {
      // Libera o id do evento pra o reenvio do RevenueCat ser processado de novo —
      // senão a compra ficaria "já processada" sem o acesso ter sido liberado.
      await supabase.from('iap_webhook_events').delete().eq('event_id', event.id)
      console.error('Erro ao gravar user_entitlements:', entErr)
      return new Response(JSON.stringify({ error: entErr.message }), { status: 500 })
    }

    // Programa de indicação: o indicado assinou/renovou/expirou pelo app. Na 1ª compra
    // confirma o código digitado no cadastro; em qualquer evento recalcula o desconto de
    // quem indicou. Nunca pode derrubar o webhook (o acesso já foi gravado acima): erro só vai pro log.
    try {
      const deps = { supabase, asaasApiKey: Deno.env.get('ASAAS_API_KEY') };
      if (eventType === 'INITIAL_PURCHASE') {
        await registerPendingReferral(supabase, userId, provider === 'play_iap' ? 'android' : 'ios');
      }
      await recomputeReferrerOf(deps, userId);
      // Resgate do desconto de indicação na App Store (Oferta Promocional): o evento traz o offer_code.
      await markReferralOfferRedeemed(supabase, userId, event.offer_code);
    } catch (e) {
      console.error('Erro no programa de indicação:', e);
    }

    return new Response(JSON.stringify({ success: true }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 200 })

  } catch (error: any) {
    return new Response(JSON.stringify({ error: error.message }), { status: 500 })
  }
})


import { cancelarTudoNoAsaas, type AsaasOpts } from './asaas.ts'

/* Fluxo da exclusão de conta, separado do index.ts pra poder ser testado com um
   banco falso. `admin` é o client do Supabase com service role. */

export interface PedidoExclusao {
  userId: string
  deletedBy: 'self' | 'admin'
  feedback: { reason_category?: string; reason_text?: string; improvement_text?: string }
  asaas: AsaasOpts
}

export interface RespostaExclusao {
  status: number
  success: boolean
  message: string
  code?: string
  /** Algo que a pessoa ainda precisa fazer (ex.: cancelar na loja do celular). */
  aviso?: string
}

const LOJAS: Record<string, { nome: string; caminho: string }> = {
  ios_iap: { nome: 'App Store', caminho: 'Ajustes › seu nome › Assinaturas' },
  play_iap: { nome: 'Google Play', caminho: 'Google Play › Pagamentos e assinaturas › Assinaturas' },
}

/** Assinatura da Apple/Google que ainda vai renovar: só o dono consegue cancelar, na loja. */
export function avisoDaLoja(ent: any, agora = Date.now()): string | undefined {
  const porLoja: Record<string, string> = { APP_STORE: 'ios_iap', PLAY_STORE: 'play_iap' }
  const loja = LOJAS[ent?.subscription_provider] ?? LOJAS[porLoja[ent?.iap_store] ?? '']
  if (!loja || ent.cancel_at_period_end) return undefined
  const vigente = !ent.current_period_end || new Date(ent.current_period_end).getTime() > agora
  // past_due = a loja está tentando cobrar de novo, mesmo com o período vencido.
  const vaiCobrar = (ent.subscription_status === 'active' && vigente) || ent.subscription_status === 'past_due'
  if (!vaiCobrar) return undefined
  return `A assinatura feita pela ${loja.nome} não é cancelada junto com a conta. Cancele em ${loja.caminho} para não ser cobrado de novo.`
}

/** Apaga tudo em bucket/pasta, com subpastas e mais de 1000 itens por pasta. */
export async function limparBucket(admin: any, bucket: string, pasta: string): Promise<void> {
  const POR_PAGINA = 1000
  const arquivos: string[] = []
  const pastas = [pasta]
  while (pastas.length) {
    const atual = pastas.pop()!
    for (let offset = 0; ; offset += POR_PAGINA) {
      const { data, error } = await admin.storage.from(bucket)
        .list(atual, { limit: POR_PAGINA, offset, sortBy: { column: 'name', order: 'asc' } })
      if (error) throw error
      for (const item of data ?? []) (item.id === null ? pastas : arquivos).push(`${atual}/${item.name}`)
      if ((data ?? []).length < POR_PAGINA) break
    }
  }
  for (let i = 0; i < arquivos.length; i += 500) {
    const { error } = await admin.storage.from(bucket).remove(arquivos.slice(i, i + 500))
    if (error) throw error
  }
}

const naoExcluida = (code: string, message: string): RespostaExclusao => ({ status: 502, success: false, code, message })

export async function excluirConta(admin: any, pedido: PedidoExclusao): Promise<RespostaExclusao> {
  const { userId, deletedBy, feedback } = pedido

  // Sem conseguir ler estes dados não dá pra saber se existe assinatura: não segue.
  const [cfg, ent, auth] = await Promise.all([
    admin.from('user_settings').select('asaas_subscription_id, subscription_plan, subscription_status').eq('user_id', userId).maybeSingle(),
    admin.from('user_entitlements').select('subscription_status, subscription_provider, iap_store, cancel_at_period_end, current_period_end').eq('user_id', userId).maybeSingle(),
    admin.auth.admin.getUserById(userId),
  ])
  if (cfg.error || ent.error || auth.error || !auth.data?.user) {
    console.error('Exclusão interrompida, falha ao ler a conta:', cfg.error?.message, ent.error?.message, auth.error?.message)
    return naoExcluida('leitura_falhou', 'Não conseguimos conferir a conta agora, então ela não foi excluída e nenhum dado foi perdido. Tente de novo em alguns minutos ou fale com o suporte.')
  }
  const settings = cfg.data
  const targetEmail: string | null = auth.data.user.email ?? null
  const targetName = (auth.data.user.user_metadata?.full_name as string | undefined) ?? null
  const hadActiveSub = !!settings?.asaas_subscription_id ||
    ['active', 'ativa', 'ACTIVE'].includes(settings?.subscription_status ?? '')
  const aviso = avisoDaLoja(ent.data)

  // 1. Cancela no Asaas ANTES de apagar qualquer coisa. Nenhum reembolso é
  //    solicitado: período já pago (mensal ou anual) não é devolvido.
  const cancelamento = await cancelarTudoNoAsaas({
    userId,
    email: targetEmail,
    assinaturaSalva: settings?.asaas_subscription_id || null,
    indicioDeAssinatura: (ent.data?.subscription_provider ?? 'asaas') === 'asaas' &&
      ['active', 'past_due'].includes(ent.data?.subscription_status ?? ''),
  }, pedido.asaas)

  if (!cancelamento.ok) {
    console.error('Exclusão interrompida, cancelamento no Asaas sem confirmação:', JSON.stringify({ userId, ...cancelamento }))
    const parcial = cancelamento.assinaturasCanceladas.length + cancelamento.cobrancasRemovidas.length > 0
    // A conta continua: o app precisa saber que a assinatura salva já não renova.
    if (settings?.asaas_subscription_id && cancelamento.assinaturasCanceladas.includes(settings.asaas_subscription_id)) {
      const { error } = await admin.from('user_settings').update({ cancel_at_period_end: true }).eq('user_id', userId)
      if (error) console.error('Falha ao marcar cancel_at_period_end:', error.message)
    }
    return naoExcluida('cancelamento_falhou', parcial
      ? 'Só conseguimos cancelar parte das cobranças, então a conta não foi excluída e nenhum dado foi perdido. Tente de novo em alguns minutos ou fale com o suporte.'
      : 'Não conseguimos cancelar a assinatura agora, então a conta não foi excluída e nenhum dado foi perdido. Tente de novo em alguns minutos ou fale com o suporte.')
  }

  // 2. Registra o feedback de saída (só auto-exclusão; admin apagando conta
  //    alheia não tem "motivo do usuário"). Best-effort: nunca trava a exclusão.
  if (deletedBy === 'self') {
    try {
      const { error } = await admin.from('account_deletion_feedback').insert({
        deleted_user_id: userId,
        email: targetEmail,
        full_name: targetName,
        reason_category: (feedback.reason_category ?? '').slice(0, 80) || null,
        reason_text: (feedback.reason_text ?? '').slice(0, 2000) || null,
        improvement_text: (feedback.improvement_text ?? '').slice(0, 2000) || null,
        subscription_plan: settings?.subscription_plan ?? null,
        subscription_status: settings?.subscription_status ?? null,
        had_active_subscription: hadActiveSub,
        asaas_subscription_id: settings?.asaas_subscription_id ?? null,
        deleted_by: deletedBy,
      })
      if (error) console.error('Falha ao gravar feedback de exclusão (seguindo):', error.message)
    } catch (e) {
      console.error('Falha ao gravar feedback de exclusão (seguindo):', e)
    }
  }

  // 3. Apaga arquivos do Storage (paths <bucket>/userId/...)
  for (const bucket of ['client_vault', 'user_files']) {
    try {
      await limparBucket(admin, bucket, userId)
    } catch (e) {
      console.error(`Falha ao limpar storage ${bucket} (seguindo com exclusão):`, e)
    }
  }

  // 4. Apaga dados das tabelas do usuário. Nem todas têm FK pra auth.users
  //    (clients e appointments não têm), então o deleteUser sozinho deixaria sobras. Ordem: filhos antes dos pais.

  // 4a. Casos especiais que não têm user_id direto:
  try {
    // client_location_audit referencia clients(client_id); support_messages
    // referencia support_conversations(conversation_id)
    for (const [pai, filho, coluna] of [
      ['clients', 'client_location_audit', 'client_id'],
      ['support_conversations', 'support_messages', 'conversation_id'],
    ]) {
      const ids: string[] = []
      for (let de = 0; ; de += 1000) {
        const { data, error } = await admin.from(pai).select('id').eq('user_id', userId).order('id').range(de, de + 999)
        if (error) throw error
        ids.push(...(data ?? []).map((l: { id: string }) => l.id))
        if ((data ?? []).length < 1000) break
      }
      // Em lotes: centenas de ids num .in() estouram o tamanho da URL.
      for (let i = 0; i < ids.length; i += 100) {
        const { error } = await admin.from(filho).delete().in(coluna, ids.slice(i, i + 100))
        if (error) console.error(`Falha ao limpar ${filho}:`, error.message)
      }
    }
  } catch (e) {
    console.error('Falha nos deletes especiais (seguindo):', e)
  }

  // 4b. Tabelas com user_id, filhos primeiro. consent_log fica de fora
  //     de propósito: é registro legal de consentimento (LGPD) e deve ser
  //     retido como prova da base legal. subscription_payments (receita) e
  //     email_unsubscribes (não enviar mais e-mail) também ficam.
  const tables = [
    // filhos de orders
    'order_items', 'order_installments',
    'orders',
    // filhos de clients
    'appointments', 'visits', 'client_bank_details', 'client_followup_logs',
    'client_product_settings', 'clients',
    // suporte
    'support_conversations', 'support_admins',
    // diversos
    'ai_chats', 'daily_notes', 'alert_dismissals', 'audit_logs',
    'coupon_redemptions', 'user_email_tokens', 'user_google_tokens',
    'user_events', 'leaderboard', 'companies',
    'billing_identities', 'user_entitlements', 'product_catalog',
    'order_intake_links', 'posthog_person_stats', 'sentry_user_stats',
    'pending_referral_codes', 'email_nurture_log',
    // por último, o registro-raiz
    'user_settings',
  ]
  for (const table of tables) {
    const { error } = await admin.from(table).delete().eq('user_id', userId)
    if (error) console.error(`Falha ao limpar ${table}:`, error.message)
  }

  // 4c. leads é pré-cadastro, chaveado por e-mail (não por user_id)
  if (targetEmail) {
    const { error } = await admin.from('leads').delete().eq('email', targetEmail)
    if (error) console.error('Falha ao limpar leads:', error.message)
  }

  // 5. Apaga o usuário do Auth
  const { error: deleteError } = await admin.auth.admin.deleteUser(userId)
  if (deleteError) {
    console.error('Falha ao excluir usuário do Auth:', deleteError)
    return { status: 500, success: false, message: 'Não foi possível concluir a exclusão. Contate o suporte.' }
  }

  return { status: 200, success: true, message: 'Conta excluída definitivamente.', ...(aviso ? { aviso } : {}) }
}

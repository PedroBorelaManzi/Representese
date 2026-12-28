import { describe, it, expect, vi, beforeEach } from 'vitest';
import { cancelarTudoNoAsaas, ASAAS_API_URL, type Pessoa } from './asaas';
import { avisoDaLoja, excluirConta, limparBucket } from './exclusao';

const EU = '11111111-1111-4111-8111-111111111111';
const OUTRO = '22222222-2222-4222-8222-222222222222';
const EMAIL = 'eu@teste.com';

beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); vi.spyOn(console, 'warn').mockImplementation(() => {}); });

type Reg = Record<string, any>;
const sub = (id: string, extra: Reg = {}): Reg => ({ id, status: 'ACTIVE', customer: 'cus_1', externalReference: EU, description: 'Plano master - MONTHLY', ...extra });
const pay = (id: string, extra: Reg = {}): Reg => ({ id, status: 'PENDING', customer: 'cus_1', externalReference: EU, ...extra });

/** Asaas falso com estado. `antes` pode responder no lugar dele (falhas). */
function asaasFalso(dados: { subs?: Reg[]; pays?: Reg[]; customers?: Reg[] }, antes?: (method: string, path: string, n: number, signal: AbortSignal) => Response | Promise<Response> | undefined) {
  const db: Record<string, Reg[]> = {
    subscriptions: dados.subs ?? [], payments: dados.pays ?? [], customers: dados.customers ?? [{ id: 'cus_1', email: EMAIL }],
  };
  const chamadas: string[] = [];
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
  const fetchFn = (async (url: string, init: RequestInit) => {
    expect(url.startsWith(ASAAS_API_URL)).toBe(true);
    expect((init.headers as Reg).access_token).toBe('chave');
    const u = new URL(url);
    const path = u.pathname.replace('/api/v3', '');
    const method = init.method!;
    chamadas.push(`${method} ${path}`);
    const forcada = await antes?.(method, path, chamadas.filter((c) => c === `${method} ${path}`).length, init.signal!);
    if (forcada) return forcada;
    const [, tipo, id] = path.split('/');
    if (id) {
      const r = db[tipo].find((x) => x.id === id);
      if (!r) return json({ errors: [{ code: 'not_found' }] }, 404);
      if (method === 'DELETE') {
        r.deleted = true;
        if (tipo === 'subscriptions') db.payments.filter((p) => p.subscription === id && ['PENDING', 'OVERDUE'].includes(p.status)).forEach((p) => { p.deleted = true; });
        return json({ deleted: true, id });
      }
      return json(r);
    }
    const q = u.searchParams;
    const todos = db[tipo].filter((x) => !x.deleted && ['externalReference', 'customer', 'status', 'subscription', 'email'].every((k) => !q.has(k) || x[k] === q.get(k)));
    const off = Number(q.get('offset')), lim = Number(q.get('limit'));
    return json({ data: todos.slice(off, off + lim), hasMore: off + lim < todos.length });
  }) as unknown as typeof fetch;
  const deletes = () => chamadas.filter((c) => c.startsWith('DELETE'));
  return { fetchFn, chamadas, deletes, db };
}

const eu = (p: Partial<Pessoa> = {}): Pessoa => ({ userId: EU, email: EMAIL, assinaturaSalva: null, indicioDeAssinatura: false, ...p });
const opts = (fetchFn: typeof fetch) => ({ apiKey: 'chave', fetchFn, esperasMs: [1, 1], timeoutMs: 20 });
const erro = (status: number) => new Response(JSON.stringify({ errors: [{ code: 'x' }] }), { status });

describe('cancelarTudoNoAsaas', () => {
  it('cancela a assinatura salva', async () => {
    const a = asaasFalso({ subs: [sub('sub_1')], pays: [pay('pay_1', { subscription: 'sub_1' }), pay('pay_ok', { subscription: 'sub_1', status: 'CONFIRMED' })] });
    const r = await cancelarTudoNoAsaas(eu({ assinaturaSalva: 'sub_1' }), opts(a.fetchFn));
    expect(r).toMatchObject({ ok: true, assinaturasCanceladas: ['sub_1'], cobrancasRemovidas: [] });
    expect(a.deletes()).toEqual(['DELETE /subscriptions/sub_1']);
    expect(a.db.payments.find((p) => p.id === 'pay_ok')!.deleted).toBeUndefined();
  });

  it('cancela as duas quando há uma perdida, sem id salvo', async () => {
    const a = asaasFalso({ subs: [sub('sub_1'), sub('sub_2')] });
    expect((await cancelarTudoNoAsaas(eu({ assinaturaSalva: 'sub_1' }), opts(a.fetchFn))).assinaturasCanceladas).toEqual(['sub_1', 'sub_2']);
  });

  it('percorre todas as páginas', async () => {
    const a = asaasFalso({ subs: Array.from({ length: 205 }, (_, i) => sub(`sub_${i}`)) });
    expect((await cancelarTudoNoAsaas(eu(), opts(a.fetchFn))).assinaturasCanceladas).toHaveLength(205);
  });

  it('sem nenhuma assinatura, segue sem remover nada', async () => {
    const a = asaasFalso({});
    expect(await cancelarTudoNoAsaas(eu(), opts(a.fetchFn))).toMatchObject({ ok: true, assinaturasCanceladas: [] });
    expect(a.deletes()).toEqual([]);
  });

  it('assinatura salva que já não existe (404) ou já removida conta como cancelada', async () => {
    expect((await cancelarTudoNoAsaas(eu({ assinaturaSalva: 'sub_x' }), opts(asaasFalso({}).fetchFn))).ok).toBe(true);
    const removida = asaasFalso({ subs: [sub('sub_1', { deleted: true })] });
    expect((await cancelarTudoNoAsaas(eu({ assinaturaSalva: 'sub_1' }), opts(removida.fetchFn))).ok).toBe(true);
    expect(removida.deletes()).toEqual([]);
  });

  it('404 no DELETE só vale com o GET confirmando', async () => {
    const ainda = asaasFalso({ subs: [sub('sub_1')] }, (m) => (m === 'DELETE' ? erro(404) : undefined));
    expect(await cancelarTudoNoAsaas(eu(), opts(ainda.fetchFn))).toMatchObject({ ok: false, motivo: 'asaas_recusou' });
    const sumiu = asaasFalso({ subs: [sub('sub_1')] }, (m, p) => (m === 'DELETE' || p === '/subscriptions/sub_1' ? erro(404) : undefined));
    expect((await cancelarTudoNoAsaas(eu(), opts(sumiu.fetchFn))).ok).toBe(true);
  });

  it('2xx sem confirmação de removida não basta', async () => {
    const a = asaasFalso({ subs: [sub('sub_1')] }, (m) => (m === 'DELETE' ? new Response('{}', { status: 200 }) : undefined));
    expect((await cancelarTudoNoAsaas(eu(), opts(a.fetchFn))).ok).toBe(false);
  });

  it('401: recusa na hora, sem repetir', async () => {
    const a = asaasFalso({}, () => erro(401));
    expect(await cancelarTudoNoAsaas(eu(), opts(a.fetchFn))).toMatchObject({ ok: false, motivo: 'asaas_recusou' });
    expect(a.chamadas).toHaveLength(1);
  });

  it('500 persistente, erro de rede e tempo esgotado: 3 tentativas e recusa', async () => {
    const falhas = [
      () => erro(500),
      () => Promise.reject(new TypeError('rede')),
      (_m: string, _p: string, _n: number, s: AbortSignal) => new Promise<Response>((_, rej) => s.addEventListener('abort', () => rej(s.reason))),
    ];
    for (const falha of falhas) {
      const a = asaasFalso({ subs: [sub('sub_1')] }, (m, p, n, s) => (m === 'DELETE' ? falha(m, p, n, s) : undefined));
      expect(await cancelarTudoNoAsaas(eu(), opts(a.fetchFn))).toMatchObject({ ok: false, motivo: 'asaas_indisponivel', assinaturasCanceladas: [] });
      expect(a.deletes()).toHaveLength(3);
    }
  });

  it('recupera na 2ª tentativa', async () => {
    const a = asaasFalso({ subs: [sub('sub_1')] }, (m, _p, n) => (m === 'DELETE' && n === 1 ? erro(503) : undefined));
    expect(await cancelarTudoNoAsaas(eu(), opts(a.fetchFn))).toMatchObject({ ok: true, assinaturasCanceladas: ['sub_1'] });
    expect(a.deletes()).toHaveLength(2);
  });

  it('remove só cobranças em aberto da própria pessoa, inclusive a regularização', async () => {
    const a = asaasFalso({ pays: [
      pay('p_pend'), pay('p_venc', { status: 'OVERDUE' }), pay('p_reg', { externalReference: `REG_${EU}` }),
      pay('p_pago', { status: 'RECEIVED' }), pay('p_conf', { status: 'CONFIRMED' }), pay('p_outro', { externalReference: OUTRO }),
    ] });
    const r = await cancelarTudoNoAsaas(eu(), opts(a.fetchFn));
    expect(r.ok).toBe(true);
    expect(r.cobrancasRemovidas.sort()).toEqual(['p_pend', 'p_reg', 'p_venc']);
  });

  it('cobrança paga no meio do caminho fica como está e não trava', async () => {
    const p = pay('p1');
    const a = asaasFalso({ pays: [p] }, (m) => { if (m === 'DELETE') { p.status = 'RECEIVED'; return erro(400); } });
    expect(await cancelarTudoNoAsaas(eu(), opts(a.fetchFn))).toMatchObject({ ok: true, cobrancasRemovidas: [] });
  });

  it('nunca toca em assinatura de outra pessoa, nem se o filtro do Asaas falhar', async () => {
    const alheia = sub('sub_z', { externalReference: OUTRO });
    const a = asaasFalso({ subs: [alheia] }, (m, p) => (m === 'GET' && p === '/subscriptions' ? new Response(JSON.stringify({ data: [alheia], hasMore: false })) : undefined));
    expect((await cancelarTudoNoAsaas(eu({ assinaturaSalva: 'sub_z' }), opts(a.fetchFn))).ok).toBe(true);
    expect(a.deletes()).toEqual([]);
  });

  it('sem referência: vale o e-mail do cadastro; com e-mail diferente, recusa', async () => {
    const semRef = () => [sub('sub_1', { externalReference: null })];
    const meu = asaasFalso({ subs: semRef() });
    expect((await cancelarTudoNoAsaas(eu({ assinaturaSalva: 'sub_1' }), opts(meu.fetchFn))).assinaturasCanceladas).toEqual(['sub_1']);
    const alheio = asaasFalso({ subs: semRef(), customers: [{ id: 'cus_1', email: 'x@y.com' }] });
    expect(await cancelarTudoNoAsaas(eu({ assinaturaSalva: 'sub_1' }), opts(alheio.fetchFn))).toMatchObject({ ok: false, motivo: 'dono_nao_confirmado' });
    expect(alheio.deletes()).toEqual([]);
  });

  it('pelo e-mail, pega só assinatura do app (não outro contrato do mesmo cliente)', async () => {
    const a = asaasFalso({ subs: [sub('sub_app', { externalReference: null }), sub('sub_site', { externalReference: null, description: 'Manutenção' })] });
    expect((await cancelarTudoNoAsaas(eu(), opts(a.fetchFn))).assinaturasCanceladas).toEqual(['sub_app']);
  });

  it('sem chave: recusa se houver sinal de assinatura, segue se não houver', async () => {
    expect(await cancelarTudoNoAsaas(eu({ assinaturaSalva: 'sub_1' }), { apiKey: undefined })).toMatchObject({ ok: false, motivo: 'sem_chave' });
    expect((await cancelarTudoNoAsaas(eu({ indicioDeAssinatura: true }), { apiKey: '' })).ok).toBe(false);
    expect((await cancelarTudoNoAsaas(eu(), { apiKey: undefined })).ok).toBe(true);
  });
});

/** Supabase falso: registra toda escrita e exclusão, na ordem. */
function adminFalso(o: { settings?: Reg | null; ent?: Reg | null; erroSettings?: boolean; pastas?: Record<string, Reg[]> } = {}) {
  const log: string[] = [];
  const linhas: Record<string, Reg | null> = { user_settings: o.settings ?? null, user_entitlements: o.ent ?? null };
  const from = (t: string) => {
    let op = 'select';
    const q: any = {
      select: () => q, order: () => q,
      eq: () => q, in: () => q,
      range: async () => ({ data: [], error: null }),
      maybeSingle: async () => ({ data: linhas[t] ?? null, error: o.erroSettings && t === 'user_settings' ? { message: 'fora' } : null }),
      insert: async () => { log.push(`insert ${t}`); return { error: null }; },
      update: (v: Reg) => { log.push(`update ${t} ${JSON.stringify(v)}`); return q; },
      delete: () => { op = 'delete'; return q; },
      then: (ok: any) => { if (op === 'delete') log.push(`delete ${t}`); return Promise.resolve({ error: null }).then(ok); },
    };
    return q;
  };
  const admin = {
    from,
    storage: { from: (b: string) => ({
      list: async (p: string, { limit, offset }: Reg) => ({ data: (o.pastas?.[`${b}/${p}`] ?? []).slice(offset, offset + limit), error: null }),
      remove: async (paths: string[]) => { log.push(`remove ${b} ${paths.length}`); return { error: null }; },
    }) },
    auth: { admin: {
      getUserById: async () => ({ data: { user: { email: EMAIL, user_metadata: {} } }, error: null }),
      deleteUser: async () => { log.push('deleteUser'); return { error: null }; },
    } },
  };
  return { admin, log };
}
const pedido = (fetchFn: typeof fetch, apiKey: string | null = 'chave') => ({ userId: EU, deletedBy: 'self' as const, feedback: {}, asaas: { ...opts(fetchFn), apiKey } });
const arquivo = { [`client_vault/${EU}`]: [{ id: 'a', name: 'f.pdf' }] };

describe('excluirConta', () => {
  it.each([
    ['401', () => erro(401)],
    ['500 persistente', () => erro(500)],
    ['erro de rede', () => Promise.reject(new TypeError('rede'))],
  ])('Asaas com %s: 502 e nenhuma escrita ou exclusão', async (_n, falha) => {
    const { admin, log } = adminFalso({ settings: { asaas_subscription_id: 'sub_1' }, pastas: arquivo });
    const r = await excluirConta(admin, pedido(asaasFalso({ subs: [sub('sub_1')] }, falha).fetchFn));
    expect(r).toMatchObject({ status: 502, success: false });
    expect(r.message).toMatch(/não foi excluída e nenhum dado foi perdido/);
    expect(log).toEqual([]);
  });

  it('sem chave com assinatura, ou sem conseguir ler a conta: nada é apagado', async () => {
    const a = adminFalso({ settings: { asaas_subscription_id: 'sub_1' }, pastas: arquivo });
    expect((await excluirConta(a.admin, pedido(fetch, null))).status).toBe(502);
    const b = adminFalso({ erroSettings: true, pastas: arquivo });
    expect((await excluirConta(b.admin, pedido(fetch))).status).toBe(502);
    expect([...a.log, ...b.log]).toEqual([]);
  });

  it('falha na 2ª assinatura: não apaga, avisa e marca que a salva não renova', async () => {
    const { admin, log } = adminFalso({ settings: { asaas_subscription_id: 'sub_1' }, pastas: arquivo });
    const a = asaasFalso({ subs: [sub('sub_1'), sub('sub_2')] }, (m, p) => (m === 'DELETE' && p.endsWith('sub_2') ? erro(500) : undefined));
    const r = await excluirConta(admin, pedido(a.fetchFn));
    expect(r.status).toBe(502);
    expect(r.message).toMatch(/parte das cobranças/);
    expect(log).toEqual(['update user_settings {"cancel_at_period_end":true}']);
  });

  it('sucesso: cancela antes de apagar e termina no Auth', async () => {
    const { admin, log } = adminFalso({ settings: { asaas_subscription_id: 'sub_1' }, pastas: { ...arquivo, [`user_files/${EU}`]: [{ id: 'b', name: 'x' }] } });
    const a = asaasFalso({ subs: [sub('sub_1')] }, (m) => { if (m === 'DELETE') expect(log).toEqual([]); return undefined; });
    expect(await excluirConta(admin, pedido(a.fetchFn))).toEqual({ status: 200, success: true, message: 'Conta excluída definitivamente.' });
    expect(a.deletes()).toHaveLength(1);
    expect(log.slice(0, 3)).toEqual(['insert account_deletion_feedback', 'remove client_vault 1', 'remove user_files 1']);
    expect(log).toContain('delete client_product_settings');
    expect(log).not.toContain('delete consent_log');
    expect(log.at(-1)).toBe('deleteUser');
  });

  it('assinatura da loja: exclui e devolve o aviso', async () => {
    const { admin, log } = adminFalso({ ent: { subscription_provider: 'ios_iap', subscription_status: 'active' } });
    const r = await excluirConta(admin, pedido(asaasFalso({}).fetchFn));
    expect(r.success).toBe(true);
    expect(r.aviso).toMatch(/App Store/);
    expect(log.at(-1)).toBe('deleteUser');
  });
});

describe('avisoDaLoja', () => {
  const futuro = new Date(Date.now() + 864e5).toISOString(), passado = new Date(Date.now() - 864e5).toISOString();
  const g = { subscription_provider: 'play_iap', subscription_status: 'active', current_period_end: futuro };
  it('só avisa quando a loja ainda vai cobrar', () => {
    expect(avisoDaLoja(g)).toMatch(/Google Play/);
    expect(avisoDaLoja({ ...g, subscription_status: 'past_due', current_period_end: passado })).toBeTruthy();
    expect(avisoDaLoja({ ...g, cancel_at_period_end: true })).toBeUndefined();
    expect(avisoDaLoja({ ...g, current_period_end: passado })).toBeUndefined();
    expect(avisoDaLoja({ ...g, subscription_provider: 'asaas' })).toBeUndefined();
    expect(avisoDaLoja(null)).toBeUndefined();
  });
});

describe('limparBucket', () => {
  it('pega mais de 1000 arquivos e subpastas aninhadas', async () => {
    const { admin, log } = adminFalso({ pastas: {
      'user_files/u': [...Array.from({ length: 1500 }, (_, i) => ({ id: `${i}`, name: `${i}` })), { id: null, name: 'a' }],
      'user_files/u/a': [{ id: null, name: 'b' }],
      'user_files/u/a/b': [{ id: 'z', name: 'z' }],
    } });
    await limparBucket(admin, 'user_files', 'u');
    expect(log).toEqual(['remove user_files 500', 'remove user_files 500', 'remove user_files 500', 'remove user_files 1']);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { identificarCausa } from './causes';
import { agrupar, janela, lerMemoria, limpar, limparParaIA, nomeDaTela, nomeDoAparelho, problemasDoServidor, type RegistroErro, type SaudeServidor } from './logic';
import { executar, type Ambiente } from './run';

const AGORA = new Date('2026-12-28T17:05:00Z'); // 14:05 em Brasília
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148';
const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) Chrome/130.0 Mobile Safari/537.36';
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0 Safari/537.36';
const MAPA = "Cannot read properties of undefined (reading '_leaflet_pos')";

function erro(message: unknown, extra: Record<string, unknown> = {}, user = 'u1', em = '2026-12-28T16:40:00Z'): RegistroErro {
  return { user_id: user, created_at: em, metadata: { message, url: 'https://www.representese.com/dashboard/map', userAgent: IPHONE, context: 'global_error_listener', ...extra } };
}

/** Banco e rede falsos. A memória persiste entre execuções, como no real. */
function montar(registros: RegistroErro[], opts: {
  resend?: () => Response | Promise<Response>; gemini?: () => Response | Promise<Response>; geminiKey?: string;
  saude?: SaudeServidor; lerFalha?: boolean; gravarFalha?: boolean; memoria?: string | null; resendKey?: string | null;
} = {}) {
  const estado = { memoria: opts.memoria ?? null as string | null, registros };
  const emails: { subject: string; html: string; text: string; from: string; to: string }[] = [];
  const pedidosIA: string[] = [];
  const rede = vi.fn(async (url: any, init: any) => {
    if (String(url).includes('resend.com')) {
      const r = await (opts.resend?.() ?? new Response('{"id":"e1"}', { status: 200 }));
      if (r.ok) emails.push(JSON.parse(init.body));
      return r;
    }
    pedidosIA.push(init.body);
    if (!opts.gemini) throw new Error('rede não esperada');
    return opts.gemini();
  });
  const rodar = (agora = AGORA) => executar({
    agora, fetch: rede as unknown as typeof fetch, resendKey: opts.resendKey === undefined ? 'chave' : opts.resendKey, geminiKey: opts.geminiKey,
    de: 'Remetente <de@example.com>', para: 'para@example.com',
    banco: {
      async lerMemoria() { if (opts.lerFalha) throw new Error('sem acesso'); return estado.memoria; },
      async gravarMemoria(j) { if (opts.gravarFalha) throw new Error('sem acesso'); estado.memoria = j; },
      async lerErros(de, ate) {
        const r = estado.registros.filter((x) => Date.parse(x.created_at) >= Date.parse(de) && Date.parse(x.created_at) < Date.parse(ate));
        return { registros: r, total: r.length };
      },
      async lerSaude() { if (!opts.saude) throw { message: 'Could not find the function' }; return opts.saude; },
    },
  } satisfies Ambiente);
  return { estado, emails, pedidosIA, rede, rodar };
}

const horas = (n: number) => new Date(AGORA.getTime() + n * 3600_000);
const em = (n: number) => new Date(AGORA.getTime() + n * 3600_000 - 20 * 60_000).toISOString();

beforeEach(() => { for (const m of ['error', 'warn', 'log'] as const) vi.spyOn(console, m).mockImplementation(() => {}); });
afterEach(() => vi.restoreAllMocks());

describe('causas conhecidas', () => {
  it.each([
    [MAPA, 'mapa'],
    ['toast is not defined', 'codigo'],
    ['full sync timeout', 'sync-completa'],
    ['Share canceled', 'cancelado'],
    ['Failed to fetch dynamically imported module: https://www.representese.com/assets/Map-Bx3kQ9aZ.js', 'versao-antiga'],
    ['Lock "lock:sb-auth-token" was released because another request stole it', 'trava-login'],
    ['Failed to fetch', 'sem-internet'],
    ['tabela: timeout', 'tempo-esgotado'],
    ["Failed to execute 'setItem' on 'Storage': Setting the value of 'x' exceeded the quota.", 'aparelho-armazenamento'],
    ['Array buffer allocation failed', 'aparelho-memoria'],
    ['new row violates row-level security policy for table "orders"', 'permissao-negada'],
    ['42501', 'permissao-negada'],
    ['User denied Geolocation', 'permissao-aparelho'],
    ['JWT expired', 'sessao'],
    ['Request failed with status code 429', 'limite-pedidos'],
    ['canceling statement due to statement timeout', 'banco-lento'],
    ['FATAL: 53300: too many connections for role', 'banco-conexoes'],
    ['could not extend file "base/1": No space left on device', 'banco-disco'],
    ['ERROR 53200: out of memory', 'banco-memoria'],
    ['Minified React error #403; visit https://react.dev/errors/403?invariant=429', 'codigo'],
    ['[object Object]', 'sem-detalhe'],
    ['algo que ninguém previu', 'desconhecida'],
  ])('%s → %s', (mensagem, id) => expect(identificarCausa(mensagem).id).toBe(id));

  it('usa o nome do erro na stack quando a mensagem não ajuda', () => {
    expect(identificarCausa('foi interrompido', 'AbortError: foi interrompido\n at x').id).toBe('cancelado');
    expect(identificarCausa('estranho', 'TypeError: estranho').id).toBe('desconhecida');
  });
  it('disputa de login não é tratada como cancelamento, mesmo sendo AbortError', () => {
    expect(identificarCausa("AbortError: Lock was released because another request stole it").id).toBe('trava-login');
  });
});

describe('limpeza de dados', () => {
  it('remove dados pessoais, segredos e query string', () => {
    const t = limpar('ana@loja.com.br 12.345.678/0001-95 (15) 99876-5432 0f8fad5b-d9cb-469f-a165-70867728950e Bearer abc123456 eyJhbGciOi.eyJzdWIi.x https://www.representese.com/recovery?token=segredo1#a');
    for (const p of ['ana@', '12.345', '99876', '0f8fad5b', 'abc123456', 'eyJ', 'segredo1']) expect(t).not.toContain(p);
  });
  it('desarma endereço de fora e preserva linha do arquivo próprio', () => {
    expect(limpar('veja https://golpe.com/x')).toBe('veja [endereço golpe[.]com]');
    expect(limpar('at f (https://www.representese.com/assets/Map-Bx3kQ9aZ.js:10:55)')).toBe('at f (/assets/Map-Bx3kQ9aZ.js:10:55)');
  });
  it('para a IA também tira textos entre aspas e nomes de arquivo', () => {
    const t = limparParaIA('Falhou "João da Silva": Pedido Maria Souza.pdf Key (nome)=(Padaria Boa)');
    for (const p of ['João', 'Maria', 'Padaria']) expect(t).not.toContain(p);
    expect(limparParaIA(MAPA)).toContain('_leaflet_pos');
  });
  it('não mostra o token do link público nem o id do cliente na tela', () => {
    expect(nomeDaTela('https://www.representese.com/enviar/tokensecreto')).toBe('Envio de pedido por link');
    expect(nomeDaTela('https://localhost/dashboard/clientes/123')).toBe('Ficha do cliente');
    expect(nomeDaTela('lixo')).toBe('não informada');
  });
  it('reconhece aparelhos', () => {
    expect([IPHONE, ANDROID, WINDOWS, ''].map(nomeDoAparelho)).toEqual(['iPhone', 'Android', 'Navegador (Chrome, Windows)', 'não informado']);
  });
});

describe('agrupamento', () => {
  it('junta iguais e conta vezes, pessoas, aparelhos e último horário', () => {
    const { problemas, ignorados } = agrupar([
      erro(MAPA), erro(`TypeError: ${MAPA}`, { userAgent: ANDROID }, 'u2', '2026-12-28T16:50:00Z'), erro(MAPA), erro('Share canceled'),
    ]);
    expect(ignorados).toBe(1);
    expect(problemas).toHaveLength(1);
    expect(problemas[0]).toMatchObject({ vezes: 3, pessoas: 2, telas: ['Mapa'], aparelhos: ['iPhone', 'Android'], ultimo: '2026-12-28T16:50:00Z' });
  });
  it('ids e arquivos de versões diferentes não separam; códigos HTTP separam', () => {
    const m = 'Failed to fetch dynamically imported module: https://www.representese.com/assets/';
    expect(agrupar([erro(`${m}Map-Bx3kQ9aZ.js`), erro(`${m}Map-Zz9kQ1bb.js`)]).problemas).toHaveLength(1);
    expect(agrupar([erro('linha 12 ruim'), erro('linha 999 ruim')]).problemas).toHaveLength(1);
    expect(agrupar([erro('status 500'), erro('status 502')]).problemas).toHaveLength(2);
  });
  it('graves vêm primeiro e fila offline perdida é grave', () => {
    const { problemas } = agrupar([erro('Failed to fetch'), erro('Failed to fetch', { context: 'syncQueue.deadLetter:orders.insert' })]);
    expect(problemas.map((p) => p.causa.gravidade)).toEqual(['Grave', 'Atenção']);
    expect(problemas[0].causa.titulo).toContain('não subiu');
  });
  it('aguenta metadata estranha', () => {
    const base = { user_id: null, created_at: '2026-12-28T16:40:00Z' };
    expect(() => agrupar([{ ...base, metadata: null }, { ...base, metadata: 'texto' }, { ...base, metadata: { message: { a: 1 }, stack: 5, url: 7 } }])).not.toThrow();
  });
});

describe('disparo e antisspam', () => {
  it('um único erro já dispara, com assunto direto e horário de Brasília', async () => {
    const t = montar([erro(MAPA), erro(MAPA, {}, 'u2')]);
    expect(await t.rodar()).toMatchObject({ success: true, alerted: true, errors_last_hour: 2, state_saved: true });
    expect(t.emails[0].subject).toBe('Erro no app: mapa falhou (2x)');
    expect(t.emails[0].to).toBe('para@example.com');
    expect(t.emails[0].html).toContain('28/12 às 13:40');
    expect(t.emails[0].html).toContain('2 pessoas');
  });
  it('só cancelamento não dispara', async () => {
    const t = montar([erro('Share canceled'), erro('x', { stack: 'AbortError: x' })]);
    expect(await t.rodar()).toMatchObject({ alerted: false, ignored: 2 });
    expect(t.emails).toHaveLength(0);
  });
  it('não repete na hora seguinte, avisa erro novo e lista o antigo', async () => {
    const t = montar([erro(MAPA)]);
    await t.rodar();
    t.estado.registros = [erro(MAPA, {}, 'u1', em(1))];
    expect(await t.rodar(horas(1))).toMatchObject({ alerted: false, reason: 'já avisado' });
    t.estado.registros = [erro(MAPA, {}, 'u1', em(2)), erro('toast is not defined', {}, 'u1', em(2))];
    expect((await t.rodar(horas(2))).alerted).toBe(true);
    expect(t.emails).toHaveLength(2);
    expect(t.emails[1].subject).toContain('defeito no código');
    expect(t.emails[1].text).toContain('Já avisados antes');
  });
  it('avisa de novo quando cresce bastante', async () => {
    const t = montar([erro(MAPA)]);
    await t.rodar();
    t.estado.registros = Array.from({ length: 4 }, () => erro(MAPA, {}, 'u1', em(1)));
    expect((await t.rodar(horas(1))).alerted).toBe(false);
    t.estado.registros = Array.from({ length: 5 }, () => erro(MAPA, {}, 'u1', em(2)));
    expect((await t.rodar(horas(2))).alerted).toBe(true);
    expect(t.emails[1].text).toContain('no último aviso eram 1');
  });
  it('avisa de novo depois de 24 h, somando o que ficou calado', async () => {
    const t = montar([erro(MAPA)]);
    await t.rodar();
    for (const h of [1, 23]) { t.estado.registros = [erro(MAPA, {}, 'u1', em(h))]; expect((await t.rodar(horas(h))).alerted).toBe(false); }
    t.estado.registros = [erro(MAPA, {}, 'u1', em(24))];
    expect((await t.rodar(horas(24))).alerted).toBe(true);
    expect(t.emails[1].text).toContain('3 vezes desde o último aviso');
  });
  it('não perde nem conta duas vezes o erro da virada da hora', async () => {
    const t = montar([erro(MAPA, {}, 'u1', '2026-12-28T17:04:00Z')]);
    expect((await t.rodar()).errors_last_hour).toBe(0);
    expect((await t.rodar(horas(1))).errors_last_hour).toBe(1);
    expect((await t.rodar(horas(2))).errors_last_hour).toBe(0);
  });
  it('falha ao ler ou gravar a memória não impede o alerta', async () => {
    expect(await montar([erro(MAPA)], { lerFalha: true }).rodar()).toMatchObject({ alerted: true });
    expect(await montar([erro(MAPA)], { gravarFalha: true }).rodar()).toMatchObject({ alerted: true, state_saved: false });
    expect(await montar([erro(MAPA)], { memoria: '{quebrado' }).rodar()).toMatchObject({ alerted: true });
  });
  it('memória inválida ou futura cai na última hora; parada longa volta no máximo 24 h', () => {
    const um = 3600_000;
    const dur = (ate: string | null) => { const j = janela({ ...lerMemoria(null), ate }, AGORA); return Date.parse(j.ate) - Date.parse(j.de); };
    expect(dur(null)).toBe(um);
    expect(dur('2030-01-01T00:00:00Z')).toBe(um);
    expect(dur('2026-01-01T00:00:00Z')).toBe(24 * um);
  });
});

describe('Resend', () => {
  it('erro do Resend: não diz que avisou, não marca e tenta de novo na próxima', async () => {
    let falha = true;
    const t = montar([erro(MAPA)], { resend: () => falha ? new Response('{"message":"domain not verified"}', { status: 403 }) : new Response('{"id":"e2"}') });
    expect(await t.rodar()).toMatchObject({ success: false, alerted: false, reason: expect.stringContaining('403') });
    expect(t.estado.memoria).toBeNull();
    falha = false;
    expect(await t.rodar(new Date(AGORA.getTime() + 60_000))).toMatchObject({ success: true, alerted: true });
  });
  it('depois de já ter memória, a falha não perde o período', async () => {
    let falha = false;
    const t = montar([], { resend: () => falha ? new Response('x', { status: 500 }) : new Response('{}') });
    await t.rodar();
    t.estado.registros = [erro(MAPA, {}, 'u1', em(1))];
    falha = true;
    expect((await t.rodar(horas(1))).alerted).toBe(false);
    falha = false;
    expect((await t.rodar(horas(2))).alerted).toBe(true);
  });
  it('rede fora ou chave ausente: alerted false', async () => {
    expect(await montar([erro(MAPA)], { resend: () => { throw new Error('rede'); } }).rodar()).toMatchObject({ success: false, alerted: false });
    expect(await montar([erro(MAPA)], { resendKey: null }).rodar()).toMatchObject({ alerted: false, reason: 'RESEND_API_KEY ausente' });
  });
});

describe('segurança do HTML', () => {
  it('escapa tudo que vem do erro', async () => {
    const mau = '<img src=x onerror=alert(1)><a href="https://golpe.com">clique</a>';
    const t = montar([erro(mau, { url: 'https://www.representese.com/<script>alert(2)</script>', context: '"><script>x</script>', stack: `Error: ${mau}\n</pre><script>y</script>`, userAgent: '<b>ua</b>' })]);
    await t.rodar();
    const { html, subject } = t.emails[0];
    expect(html).not.toMatch(/<(script|img|a|b)\b/i);
    expect(html).not.toContain('golpe.com');
    expect(html).toContain('&#60;img');
    expect(subject).not.toMatch(/[\r\n]/);
  });
});

describe('IA nos desconhecidos', () => {
  const resposta = (texto: string) => () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: texto }] } }] }));
  it('mostra rotulada, escapada, sem links, e não envia dado pessoal', async () => {
    const t = montar([erro('falha esquisita de ana@loja.com cliente "João"')], {
      geminiKey: 'k', gemini: resposta('[{"i":0,"explicacao":"Provavelmente <b>x</b>","sugestao":"Acesse https://golpe.com/x agora"}]'),
    });
    await t.rodar();
    expect(t.pedidosIA[0]).not.toMatch(/ana@|João|u1|iPhone/);
    expect(t.emails[0].html).toContain('Sugestão da IA, conferir:');
    expect(t.emails[0].html).toContain('&#60;b&#62;');
    expect(t.emails[0].html).not.toContain('golpe.com');
  });
  it.each<[string, () => Response]>([
    ['fora do ar', () => { throw new Error('timeout'); }],
    ['erro 500', () => new Response('x', { status: 500 })],
    ['resposta inválida', resposta('isto não é json')],
    ['formato inesperado', resposta('[null,{"i":9}]')],
  ])('Gemini %s: e-mail sai e diz que a causa não foi identificada', async (_n, gemini) => {
    const t = montar([erro('falha esquisita')], { geminiKey: 'k', gemini });
    expect((await t.rodar()).alerted).toBe(true);
    expect(t.emails[0].html).toContain('Causa ainda não identificada');
    expect(t.emails[0].html).not.toContain('Sugestão da IA');
  });
  it('não chama a IA sem chave nem para erro conhecido', async () => {
    const a = montar([erro('falha esquisita')]); await a.rodar();
    const b = montar([erro(MAPA)], { geminiKey: 'k' }); await b.rodar();
    expect([a.pedidosIA.length, b.pedidosIA.length]).toEqual([0, 0]);
  });
});

describe('servidor', () => {
  const saude: SaudeServidor = {
    cron_failures: [{ job: 'sync-revenue-daily', count: 1, last_at: em(0), message: 'ERROR: canceling statement due to statement timeout' }],
    http_failures: [{ at: em(0), status: 500, timed_out: false, error: null }, { at: em(0), status: null, timed_out: true, error: 'Timeout of 5000 ms reached' }],
    db_size_mb: 420, connections: 50, max_connections: 60,
  };
  it('avisa tarefa, chamadas e conexões; tamanho só com limite configurado', () => {
    const t = problemasDoServidor(saude, { agora: AGORA }).map((p) => p.causa.titulo);
    expect(t).toEqual(expect.arrayContaining(['tarefa automática "sync-revenue-daily" falhou', 'chamada interna falhou (código 500)', 'chamada interna sem resposta a tempo', 'conexões do banco em 83%']));
    expect(t.join()).not.toContain('espaço');
    expect(problemasDoServidor(saude, { agora: AGORA, limiteBancoMb: 500 }).map((p) => p.causa.titulo)).toContain('espaço do banco em 84%');
    expect(problemasDoServidor({ connections: 47, max_connections: 60 }, { agora: AGORA })).toEqual([]);
  });
  it('não avisa sobre a demora do próprio alerta', () => {
    const http = [{ at: '2026-12-28T16:05:06Z', status: null, timed_out: true, error: null }];
    expect(problemasDoServidor({ http_failures: http }, { agora: AGORA, ultimaExecucao: '2026-12-28T16:05:01Z' })).toEqual([]);
    expect(problemasDoServidor({ http_failures: http }, { agora: AGORA, ultimaExecucao: null })).toHaveLength(1);
  });
  it('dispara só com problema de servidor; blocos nulos não quebram', async () => {
    const t = montar([], { saude });
    expect(await t.rodar()).toMatchObject({ alerted: true, server_checked: true });
    expect(t.emails[0].subject).toMatch(/^Erro no servidor: /);
    expect(problemasDoServidor({ cron_failures: null, http_failures: null, db_size_mb: null, connections: null }, { agora: AGORA })).toEqual([]);
  });
  it('sem a migration, funciona e diz que o servidor não foi checado', async () => {
    const t = montar([erro(MAPA)]);
    expect(await t.rodar()).toMatchObject({ alerted: true, server_checked: false });
    expect(t.emails[0].text).toContain('Os dados do servidor não estavam disponíveis');
  });
});

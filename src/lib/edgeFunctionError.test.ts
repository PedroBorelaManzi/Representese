import { describe, it, expect } from 'vitest';
import { FunctionsHttpError, FunctionsFetchError } from '@supabase/supabase-js';
import { mensagemErroFuncao } from './edgeFunctionError';

const http = (body: string, status = 502) => new FunctionsHttpError(new Response(body, { status }));

describe('mensagemErroFuncao', () => {
  it('mostra o texto que a função devolveu', async () => {
    expect(await mensagemErroFuncao(http(JSON.stringify({ success: false, message: 'A conta não foi excluída.' })))).toBe('A conta não foi excluída.');
  });
  it('não repassa texto técnico do gateway nem corpo que não é JSON', async () => {
    for (const e of [http('{"code":401,"message":"Invalid JWT"}', 401), http('<html>', 504)]) {
      expect(await mensagemErroFuncao(e)).toMatch(/^Não foi possível concluir agora/);
    }
  });
  it('sem resposta do servidor, não afirma que falhou nem que deu certo', async () => {
    expect(await mensagemErroFuncao(new FunctionsFetchError(new TypeError('Failed to fetch')))).toMatch(/não sabemos se terminou/);
  });
});

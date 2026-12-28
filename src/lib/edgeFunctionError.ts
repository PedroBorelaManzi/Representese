/**
 * Mensagem de erro de uma Edge Function chamada com supabase.functions.invoke.
 *
 * Em resposta não-2xx o supabase-js devolve só "Edge Function returned a non-2xx
 * status code"; o texto que a função escreveu fica no corpo, em `error.context`
 * (a Response). Sem resposta (internet caiu), `context` não é uma Response e não
 * dá pra saber se a função terminou.
 */
export async function mensagemErroFuncao(error: unknown): Promise<string> {
  const context = (error as { context?: unknown } | null)?.context;
  if (typeof Response !== 'undefined' && context instanceof Response) {
    try {
      const body = await context.clone().json();
      if (body?.success === false && typeof body.message === 'string' && body.message) return body.message;
    } catch { /* corpo não é JSON */ }
    return 'Não foi possível concluir agora. Tente de novo em alguns minutos ou fale com o suporte.';
  }
  return 'Sem resposta do servidor: não sabemos se terminou. Confira sua internet e tente de novo.';
}

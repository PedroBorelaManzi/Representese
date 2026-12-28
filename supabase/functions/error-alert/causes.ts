/* Dicionário de causas conhecidas do error-alert. Puro: sem Deno, sem rede.
   A ordem importa: a primeira regra que casar vence (das mais específicas
   para as mais genéricas). */

export type Gravidade = 'Grave' | 'Atenção' | 'Sem ação'

export interface Causa {
  id: string
  /** Curto, em minúsculas: entra no assunto ("Erro no app: mapa falhou (2x)"). */
  titulo: string
  gravidade: Gravidade
  oQueAconteceu: string
  oQueFazer: string
  /** Cancelamento feito pela própria pessoa: nunca dispara e-mail. */
  ignorar?: boolean
}

interface Regra extends Causa {
  teste: RegExp
}

const REGRAS: Regra[] = [
  {
    id: 'trava-login',
    teste: /lock\b.*(released because another request stole it|broken by another request)|navigator ?lock.*timed? ?out/i,
    titulo: 'disputa entre abas pelo login',
    gravidade: 'Sem ação',
    oQueAconteceu: 'Provavelmente duas abas (ou duas partes do app) tentaram renovar o login ao mesmo tempo, e uma cedeu a vez para a outra.',
    oQueFazer: 'Nada por enquanto. Só vale investigar se alguém reclamar que o app desloga sozinho ou se este aviso crescer.',
  },
  {
    id: 'cancelado',
    teste: /share cancell?ed|abort due to cancellation of share|aborterror|user aborted a request|the operation was aborted\.?\s*$|fetch is aborted|signal is aborted/im,
    titulo: 'ação cancelada pela pessoa',
    gravidade: 'Sem ação',
    oQueAconteceu: 'A pessoa fechou ou cancelou a ação.',
    oQueFazer: 'Nada.',
    ignorar: true,
  },
  {
    id: 'versao-antiga',
    teste: /dynamically imported module|importing a module script failed|chunkloaderror|loading (css )?chunk|unable to preload css/i,
    titulo: 'tela não carregou (versão antiga aberta)',
    gravidade: 'Sem ação',
    oQueAconteceu: 'Provavelmente saiu uma versão nova do site e a pessoa estava com uma aba antiga aberta, que procurou um arquivo que não existe mais. Queda de internet causa o mesmo erro.',
    oQueFazer: 'Se foi 1 ou 2 pessoas logo depois de uma publicação, nada: recarregar a página busca a versão nova. Se forem várias pessoas ou não houve publicação hoje, abra o site numa aba anônima e confira o último deploy na Vercel.',
  },
  // ── Banco de dados: os códigos vêm do próprio Postgres ──
  {
    id: 'banco-memoria',
    teste: /\b53200\b|out of shared memory|out of memory.*(query|request|context)|could not resize shared memory/i,
    titulo: 'banco ficou sem memória',
    gravidade: 'Grave',
    oQueAconteceu: 'O banco de dados recusou uma operação por falta de memória.',
    oQueFazer: 'Abra Supabase → Reports → Database e veja o gráfico de memória. Se estiver sempre perto do limite, contrate mais memória em Project Settings → Compute and Disk. Se foi um pico isolado, procure antes a consulta pesada em Query Performance.',
  },
  {
    id: 'banco-disco',
    teste: /\b53100\b|no space left on device|could not extend file|disk full|\b25006\b|read-only transaction/i,
    titulo: 'espaço do banco cheio ou bloqueado',
    gravidade: 'Grave',
    oQueAconteceu: 'O banco não conseguiu gravar. Uma causa comum é o disco cheio, que deixa o banco só para leitura.',
    oQueFazer: 'Abra Supabase → Project Settings → Compute and Disk e veja o espaço usado. Se estiver cheio, aumente o disco ou apague registros antigos. Enquanto isso, clientes podem não conseguir salvar nada.',
  },
  {
    id: 'banco-conexoes',
    teste: /\b53300\b|too many (clients|connections)|remaining connection slots|max client connections|PGRST003|timed out acquiring connection/i,
    titulo: 'conexões do banco esgotadas',
    gravidade: 'Grave',
    oQueAconteceu: 'Havia mais acessos simultâneos ao banco do que a capacidade atual permite.',
    oQueFazer: 'Abra Supabase → Reports → Database e veja o gráfico de conexões. Se vive perto do limite, aumente o Compute em Project Settings (sobe memória e conexões juntas). Se foi um pico, veja o que rodou nesse horário.',
  },
  {
    id: 'banco-lento',
    teste: /\b57014\b|statement timeout|canceling statement/i,
    titulo: 'banco demorou demais',
    gravidade: 'Grave',
    oQueAconteceu: 'Uma consulta foi cancelada pelo banco, em geral por passar do tempo máximo. A tela pode ter ficado sem dados.',
    oQueFazer: 'Abra Supabase → Reports → Query Performance e veja a consulta mais lenta. Muitas vezes falta um índice, e isso se resolve no código, sem contratar nada. Só pense em mais capacidade se processador ou memória também estiverem no limite.',
  },
  {
    id: 'funcao-recursos',
    teste: /worker_(resource_)?limit|not having enough compute resources|\b546\b/i,
    titulo: 'função do servidor estourou o limite',
    gravidade: 'Grave',
    oQueAconteceu: 'Uma função do servidor (Edge Function) passou do limite de memória ou de tempo e foi encerrada.',
    oQueFazer: 'Abra Supabase → Edge Functions → Logs no horário abaixo para ver qual foi. Procure um arquivo grande demais ou trabalho demais de uma vez, e peça ao programador para dividir em partes.',
  },
  // ── Aparelho da pessoa ──
  {
    id: 'aparelho-armazenamento',
    teste: /quotaexceeded|exceeded the quota|quota has been exceeded|ns_error_dom_quota/i,
    titulo: 'armazenamento do aparelho cheio',
    gravidade: 'Atenção',
    oQueAconteceu: 'O navegador ou o celular da pessoa não tinha mais espaço para guardar os dados offline do app.',
    oQueFazer: 'Contratar mais servidor não resolve: o limite é do aparelho. Oriente a pessoa a liberar espaço no celular. Antes de limpar os dados do app, confirme que não há alterações offline pendentes. Se atingir várias pessoas, peça para reduzir o que o app guarda.',
  },
  {
    id: 'aparelho-memoria',
    teste: /out of memory|array buffer allocation failed|invalid array length|allocation size overflow/i,
    titulo: 'aparelho ficou sem memória',
    gravidade: 'Atenção',
    oQueAconteceu: 'O celular ou navegador da pessoa ficou sem memória, provavelmente com arquivo ou lista grande demais.',
    oQueFazer: 'O aviso veio do aparelho, então contratar mais servidor não resolve. Veja a tela abaixo e peça para o programador carregar os dados em partes menores.',
  },
  {
    id: 'permissao-aparelho',
    teste: /notallowederror|user denied|permission denied by (user|system)|not allowed by the user agent/i,
    titulo: 'permissão do aparelho recusada',
    gravidade: 'Sem ação',
    oQueAconteceu: 'O aparelho não liberou um recurso (localização, câmera, som ou área de transferência). Em geral a pessoa recusou o pedido.',
    oQueFazer: 'Nada, a menos que alguém reclame. Nesse caso, oriente a liberar a permissão nas configurações do aparelho.',
  },
  // ── Acesso ──
  {
    id: 'sessao',
    teste: /jwt (expired|issued)|invalid (jwt|refresh token)|refresh token (not found|already used|is not valid)|auth session missing|session.{0,20}expired|PGRST30[13]\b|not authenticated|\b401\b/i,
    titulo: 'login expirado',
    gravidade: 'Atenção',
    oQueAconteceu: 'O login da pessoa venceu ou não foi aceito, e o servidor recusou o pedido.',
    oQueFazer: 'Num caso isolado, peça para a pessoa sair e entrar de novo. Se várias pessoas aparecerem no mesmo horário, teste o login você mesmo e veja Supabase → Authentication → Logs.',
  },
  {
    id: 'permissao-negada',
    teste: /row-level security|\b42501\b|permission denied|\b403\b|forbidden/i,
    titulo: 'acesso negado pelo sistema',
    gravidade: 'Grave',
    oQueAconteceu: 'O sistema recusou uma leitura ou gravação por regra de segurança. A pessoa pode ter perdido o que tentou salvar.',
    oQueFazer: 'Peça ao programador para revisar a regra de acesso (RLS) da tabela citada no texto técnico. Não desligue o RLS para resolver: isso abriria os dados de um cliente para outro.',
  },
  {
    id: 'limite-pedidos',
    teste: /\b429\b|too many requests|rate limit|resource_exhausted/i,
    titulo: 'limite de pedidos atingido',
    gravidade: 'Atenção',
    oQueAconteceu: 'Foram feitos pedidos demais em pouco tempo, e o serviço bloqueou por um momento.',
    oQueFazer: 'Se foi uma pessoa só, provavelmente ela insistiu várias vezes. Se foram várias, veja qual serviço respondeu 429 (IA, consulta de CNPJ, login) e se a cota contratada ficou pequena.',
  },
  // ── Código ──
  {
    id: 'mapa',
    teste: /_leaflet|leaflet|map container/i,
    titulo: 'mapa falhou',
    gravidade: 'Atenção',
    oQueAconteceu: 'O mapa deu erro ao se mover ou se redesenhar. A causa provável é a pessoa ter saído da tela antes de ele terminar.',
    oQueFazer: 'Abra o mapa no aparelho indicado, troque de tela rápido e veja se trava. Peça ao programador para cancelar movimentos e esperas do mapa quando a tela fecha (arquivo src/pages/Map.tsx).',
  },
  {
    id: 'codigo',
    teste: /is not defined|can't find variable|cannot (read|set) propert|undefined is not an? |null is not an? |is not a function|is not iterable|before initialization|minified react error/i,
    titulo: 'defeito no código do app',
    gravidade: 'Grave',
    oQueAconteceu: 'O app tentou usar algo que não existe naquele momento. É sinal de defeito de programação: a ação da pessoa pode ter parado no meio.',
    oQueFazer: 'Cole o texto técnico abaixo numa IA ou envie ao programador e peça a correção. Contratar mais servidor não resolve.',
  },
  // ── Rede e tempo ──
  {
    id: 'sync-completa',
    teste: /full ?sync.{0,10}time(d )?out/i,
    titulo: 'sincronização completa demorou demais',
    gravidade: 'Atenção',
    oQueAconteceu: 'O download completo dos dados para uso offline passou do tempo limite. Essa mensagem não existe mais no código atual, então a pessoa provavelmente está com uma versão antiga do app.',
    oQueFazer: 'Peça para a pessoa atualizar o app (ou recarregar o site) e sincronizar de novo no Wi-Fi. Se continuar na versão atual, veja se ela tem muitos arquivos.',
  },
  {
    id: 'tempo-esgotado',
    teste: /time(d)?[ -]?out|tempo (esgotado|limite)|\b504\b|etimedout/i,
    titulo: 'tempo de espera esgotado',
    gravidade: 'Atenção',
    oQueAconteceu: 'Uma operação demorou mais que o limite. Pode ser internet fraca da pessoa ou servidor lento.',
    oQueFazer: 'Se foi uma pessoa só, provavelmente era a internet dela. Se foram várias, veja status.supabase.com e Supabase → Reports no horário abaixo.',
  },
  {
    id: 'sem-internet',
    teste: /failed to fetch|load failed|networkerror|network request failed|network error|internet connection appears to be offline|err_(internet|network|connection)|connection was lost/i,
    titulo: 'sem conexão com o servidor',
    gravidade: 'Atenção',
    oQueAconteceu: 'O aparelho não conseguiu falar com o servidor. O mais provável é que a internet da pessoa tenha caído.',
    oQueFazer: 'Se foi uma pessoa só, provavelmente não é preciso fazer nada. Se foram várias no mesmo horário, abra o app para testar e confira status.supabase.com.',
  },
  {
    id: 'sem-detalhe',
    teste: /^\s*(\[object \w+\]|\{\}|script error\.?|erro de script desconhecido|rejeição de promise sem motivo especificado|undefined|null|)\s*$/i,
    titulo: 'erro sem detalhe',
    gravidade: 'Atenção',
    oQueAconteceu: 'O app registrou uma falha, mas sem dizer qual. Causa ainda não identificada.',
    oQueFazer: 'Veja a tela e o horário abaixo e tente repetir o caminho. Se voltar a aparecer, peça ao programador para melhorar o registro de erros (função logError em src/lib/supabase.ts).',
  },
]

export const CAUSA_DESCONHECIDA: Causa = {
  id: 'desconhecida',
  titulo: 'erro ainda sem causa identificada',
  gravidade: 'Atenção',
  oQueAconteceu: 'O app registrou uma falha que não está na lista de erros conhecidos. Causa ainda não identificada.',
  oQueFazer: 'Tente repetir o caminho na tela indicada. Depois cole o texto técnico abaixo numa IA ou envie ao programador.',
}

export function identificarCausa(mensagem: string, stack = ''): Causa {
  // Números em "React error #403" ou dentro de endereços não são códigos HTTP.
  const texto = mensagem.replace(/#\d+/g, '#').replace(/\bhttps?:\/\/\S+/gi, '')
  const direta = REGRAS.find((r) => r.teste.test(texto))
  if (direta) return semTeste(direta)
  // A stack traz o nome do erro ("AbortError: ..."), que não vem na mensagem.
  const nome = /^([A-Z]\w*(Error|Exception)):/.exec(stack)?.[1]
  const peloNome = nome && REGRAS.find((r) => r.teste.test(nome))
  return peloNome ? semTeste(peloNome) : CAUSA_DESCONHECIDA
}

function semTeste({ teste: _teste, ...causa }: Regra): Causa {
  return causa
}

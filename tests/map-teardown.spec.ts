import { test, expect, type Page, type Route } from '@playwright/test';

/**
 * Sair do mapa no meio de um temporizador ou de uma animação não pode gerar
 * erro. Era o erro mais frequente em produção: "Cannot read properties of
 * undefined (reading '_leaflet_pos')" — o Leaflet mexendo num mapa que o
 * React já tinha destruído (ver src/lib/leafletLifecycle.ts).
 *
 * Roda o app de verdade com backend 100% mockado: nenhum login real, nenhum
 * dado real, nenhum tile baixado da internet.
 */

const USER = {
  id: '11111111-1111-1111-1111-111111111111',
  aud: 'authenticated',
  role: 'authenticated',
  email: 'e2e-test@example.com',
  app_metadata: { provider: 'email', providers: ['email'] },
  user_metadata: {},
  identities: [],
  created_at: '2024-01-01T00:00:00Z',
};

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

// 30 clientes espalhados em torno de Brasília: formam grupos (clusters) que se
// abrem e fecham conforme o zoom.
const CLIENTES = Array.from({ length: 30 }, (_, i) => ({
  id: `c${i}`,
  name: `Cliente ${i}`,
  status: 'Ativo',
  lat: -15.7938 + ((i % 6) - 3) * 0.004,
  lng: -47.8827 + (Math.floor(i / 6) - 2) * 0.004,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
}));

const REPS = [
  [-23.5, -46.6], [-22.9, -47.0], [-23.2, -45.9],
].map(([gps_lat, gps_lng], i) => ({
  user_id: `u${i}`, email: `rep${i}@example.com`, plano: 'master', assinatura_status: 'active',
  is_admin: false, gps_lat, gps_lng, gps_em: null, compartilha_local: true, clientes: 1,
}));

async function entrar(page: Page): Promise<string[]> {
  const erros: string[] = [];
  page.on('pageerror', (e) => erros.push(`${e.message}\n${e.stack ?? ''}`));

  // Rede externa bloqueada; só o próprio app e os mocks abaixo respondem.
  await page.route((url) => url.hostname !== 'localhost', (route) => route.abort());
  await page.route('**/auth/v1/**', (route) =>
    json(route, {
      access_token: 'fake', token_type: 'bearer', expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_token: 'fake', user: USER,
    }));
  await page.route('**/rest/v1/**', (route) => {
    const linhaUnica = (route.request().headers()['accept'] || '').includes('vnd.pgrst.object');
    return json(route, linhaUnica ? null : []);
  });
  await page.route('**/rest/v1/user_entitlements**', (route) =>
    json(route, { plan_id: 'master', subscription_status: 'active', trial_ends_at: null, current_period_end: null }));
  await page.route('**/rest/v1/user_settings**', (route) =>
    json(route, {
      user_id: USER.id, has_completed_onboarding: true, is_admin: true, categories: ['ACME'],
      commissions: {}, alerta_days: 30, critico_days: 45, inativo_days: 90, theme: 'light',
    }));
  await page.route('**/rest/v1/clients**', (route) => json(route, CLIENTES));
  await page.route('**/rest/v1/rpc/admin_user_overview**', (route) => json(route, REPS));

  await page.goto('/login');
  await page.fill('input[type="email"]', 'e2e-test@example.com');
  await page.fill('input[type="password"]', 'senha-qualquer-123');
  await page.click('button[type="submit"]');
  await expect(page).toHaveURL(/\/dashboard/, { timeout: 20000 });
  return erros;
}

/** Troca de rota dentro do app, sem recarregar a página. */
const irPara = (page: Page, rota: string) =>
  page.evaluate((r) => {
    history.pushState({ key: String(Math.random()) }, '', r);
    dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
  }, rota);

const abrirMapa = async (page: Page) => {
  await irPara(page, '/dashboard/map');
  await page.locator('.leaflet-marker-icon').first().waitFor();
  await page.waitForTimeout(700); // deixa os temporizadores da abertura terminarem
};

/** Faz `acao`, espera `ms` e sai do mapa, tudo dentro da página — sem a
 *  latência do Playwright no meio, que perderia a janela de milissegundos. */
const agirESair = (page: Page, acao: string, ms: number) =>
  page.evaluate(
    async ([acao, ms]) => {
      const mapa = document.querySelector('.leaflet-container')!;
      if (acao === 'roda') {
        const r = mapa.getBoundingClientRect();
        mapa.dispatchEvent(new WheelEvent('wheel', {
          deltaY: -200, bubbles: true, cancelable: true,
          clientX: r.x + r.width / 3, clientY: r.y + r.height / 3,
        }));
      } else {
        document.querySelector<HTMLElement>(acao as string)!.click();
      }
      await new Promise((ok) => setTimeout(ok, ms as number));
      history.pushState({ key: 'sair' }, '', '/dashboard/clientes');
      dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
    },
    [acao, ms] as const,
  );

const conferir = async (page: Page, erros: string[]) => {
  await page.waitForTimeout(900);
  await expect(page.locator('.leaflet-container')).toHaveCount(0);
  expect(erros).toEqual([]);
};

test.describe('Sair do mapa não gera erro', () => {
  test.beforeEach(({}, testInfo) => {
    test.skip(testInfo.project.name !== 'chromium', 'Ciclo de vida do mapa — basta um navegador.');
    test.slow();
  });

  test('sair logo depois de abrir (invalidateSize atrasado)', async ({ page }) => {
    const erros = await entrar(page);
    await abrirMapa(page); // aquece o chunk da página
    await irPara(page, '/dashboard/clientes');
    await expect(page.locator('.leaflet-container')).toHaveCount(0);
    await page.evaluate(async () => {
      const ir = (r: string) => {
        history.pushState({ key: r }, '', r);
        dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
      };
      ir('/dashboard/map');
      while (!document.querySelector('.leaflet-container')) await new Promise(requestAnimationFrame);
      await new Promise((ok) => setTimeout(ok, 40));
      ir('/dashboard/clientes');
    });
    await conferir(page, erros);
  });

  test('"Ver toda a carteira" e sair em seguida', async ({ page }) => {
    const erros = await entrar(page);
    await abrirMapa(page);
    await agirESair(page, '[title="Ver toda a carteira"]', 60);
    await conferir(page, erros);
  });

  for (const ms of [0, 60, 150, 350]) {
    test(`sair ${ms}ms depois de clicar no zoom`, async ({ page }) => {
      const erros = await entrar(page);
      await abrirMapa(page);
      await agirESair(page, '.leaflet-control-zoom-out', ms);
      await conferir(page, erros);
    });
  }

  test('girar a roda do mouse e sair em seguida', async ({ page }) => {
    const erros = await entrar(page);
    await abrirMapa(page);
    await agirESair(page, 'roda', 0);
    await conferir(page, erros);
  });

  test('painel admin: trocar de aba durante a animação de zoom', async ({ page }) => {
    const erros = await entrar(page);
    await irPara(page, '/dashboard/admin/analytics');
    const aba = page.getByRole('tab', { name: 'Cobertura' });
    await aba.click();
    await page.locator('.leaflet-container').waitFor();
    await page.waitForTimeout(700);
    await page.evaluate(async () => {
      document.querySelector<HTMLElement>('.leaflet-control-zoom-in')!.click();
      await new Promise((ok) => setTimeout(ok, 80));
      document.querySelector<HTMLElement>('[role="tab"][aria-selected="false"]')!.click();
    });
    await conferir(page, erros);
  });
});

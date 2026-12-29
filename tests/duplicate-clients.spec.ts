import { test, expect, type Page, type Route } from '@playwright/test';

/** Aviso de clientes repetidos, com backend 100% simulado: nenhum dado real. */

const USER = {
  id: '11111111-1111-1111-1111-111111111111', aud: 'authenticated', role: 'authenticated',
  email: 'e2e-test@example.com', app_metadata: { provider: 'email', providers: ['email'] },
  user_metadata: {}, identities: [], created_at: '2024-01-01T00:00:00Z',
};
const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const cliente = (id: string, name: string, cnpj: string, address: string) => ({
  id, name, cnpj, address, city: 'CIDADE TESTE', nome_fantasia: null, status: 'Ativo', lat: null, lng: null,
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
});

async function entrar(page: Page) {
  const estado = {
    clientes: [
      cliente('a1', 'LOJA ALFA COM PEDIDO', '11222333000181', 'RUA UM, 10'),
      cliente('a2', 'LOJA ALFA', '112.223.330-00181', 'RUA UM'),
      cliente('b1', 'LOJA BETA', '44555666000172', 'RUA DOIS, 20'),
      cliente('b2', 'LOJA BETA - ME', '44555666000172', 'RUA DOIS'),
      cliente('c1', 'LOJA GAMA', '77888999000163', 'RUA TRES'),
    ],
    exclusoes: [] as string[], copias: [] as string[],
  };
  await page.route((url) => url.hostname !== 'localhost', (route) => route.abort());
  await page.route('**/auth/v1/**', (route) => json(route, {
    access_token: 'fake', token_type: 'bearer', expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_token: 'fake', user: USER,
  }));
  await page.route('**/storage/v1/**', (route) => json(route, []));
  await page.route('**/rest/v1/**', (route) => {
    const unica = (route.request().headers()['accept'] || '').includes('vnd.pgrst.object');
    return json(route, unica ? null : []);
  });
  await page.route('**/rest/v1/user_entitlements**', (route) =>
    json(route, { plan_id: 'master', subscription_status: 'active', trial_ends_at: null, current_period_end: null }));
  await page.route('**/rest/v1/user_settings**', (route) => json(route, {
    user_id: USER.id, has_completed_onboarding: true, is_admin: false, categories: ['ACME'],
    commissions: {}, alerta_days: 30, critico_days: 45, inativo_days: 90, theme: 'light',
  }));
  await page.route('**/rest/v1/orders**', (route) => json(route, [{
    id: 'o1', client_id: 'a1', category: 'ACME', value: 100, created_at: '2026-01-05T00:00:00Z',
  }]));
  await page.route('**/rest/v1/audit_logs**', (route) => {
    for (const linha of [route.request().postDataJSON() ?? []].flat()) {
      if (linha.action === 'duplicate_client_deleted') estado.copias.push(linha.metadata.client.id);
    }
    return json(route, [], 201);
  });
  await page.route('**/rest/v1/clients**', (route) => {
    const filtro = new URL(route.request().url()).searchParams.get('id') || '';
    const ids = filtro.startsWith('in.') ? filtro.slice(4, -1).split(',') : null;
    const linhas = estado.clientes.filter((c) => !ids || ids.includes(c.id));
    if (route.request().method() === 'DELETE') {
      estado.exclusoes.push(...linhas.map((c) => c.id));
      estado.clientes = estado.clientes.filter((c) => !linhas.includes(c));
    }
    return json(route, linhas);
  });
  await page.goto('/login');
  await page.fill('input[type="email"]', 'e2e-test@example.com');
  await page.fill('input[type="password"]', 'senha-qualquer-123');
  await page.click('button[type="submit"]');
  await expect(page).toHaveURL(/\/dashboard/, { timeout: 20000 });
  return estado;
}

const aviso = (page: Page) => page.getByRole('dialog', { name: 'Clientes repetidos' });

test.describe('Clientes repetidos', () => {
  test.beforeEach(() => test.slow());

  test('marca, confirma, guarda cópia e exclui só o que foi marcado', async ({ page }) => {
    const estado = await entrar(page);
    const d = aviso(page);
    await expect(d).toBeVisible({ timeout: 20000 });
    await expect(d.getByText('LOJA GAMA')).toHaveCount(0);
    await expect(d.getByRole('checkbox')).toHaveCount(3); // a1 tem pedido: sem caixa
    for (const caixa of await d.getByRole('checkbox').all()) await expect(caixa).not.toBeChecked();
    await expect(d.getByRole('button', { name: 'Excluir marcados' })).toBeDisabled();

    await d.getByRole('checkbox', { name: /^LOJA ALFA/ }).check();
    await d.getByRole('checkbox', { name: /^LOJA BETA - ME/ }).check();
    await expect(d.getByRole('checkbox', { name: /^LOJA BETA(?! - ME)/ })).toBeDisabled(); // um sempre fica
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });

    await d.getByRole('button', { name: 'Excluir marcados (2)' }).click();
    expect(estado.exclusoes).toEqual([]); // nada sai antes da confirmação
    if (process.env.SHOT) { await page.waitForTimeout(300); await page.screenshot({ path: process.env.SHOT.replace('.png', '-confirma.png') }); }
    await page.getByRole('button', { name: 'Excluir', exact: true }).click();
    await expect(page.getByText('2 cadastros repetidos excluídos.')).toBeVisible();
    expect(estado.exclusoes.sort()).toEqual(['a2', 'b2']);
    expect(estado.copias.sort()).toEqual(['a2', 'b2']);
    await expect(d).toHaveCount(0);
  });

  test('cancelar com Esc não exclui e mantém o aviso; "Agora não" adia', async ({ page }) => {
    const estado = await entrar(page);
    const d = aviso(page);
    await expect(d).toBeVisible({ timeout: 20000 });
    await d.getByRole('checkbox', { name: /^LOJA ALFA/ }).check();
    await d.getByRole('button', { name: 'Excluir marcados (1)' }).click();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: 'Excluir', exact: true })).toHaveCount(0);
    await expect(d).toBeVisible();
    await d.getByRole('button', { name: 'Agora não' }).click();
    await page.reload();
    await page.waitForTimeout(6000);
    await expect(d).toHaveCount(0);
    expect(estado.exclusoes).toEqual([]);
  });
});

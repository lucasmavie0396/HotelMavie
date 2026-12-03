import { expect, test } from '@playwright/test';
import { login, MANAGER } from './fixtures';

test('cria uma subcategoria em Produtos e filtra por ela no POS', async ({ page, request }) => {
  await login(page);
  await page.goto('/produtos');
  const form = page.locator('form', { has: page.getByPlaceholder('Nova categoria') });
  await form.getByPlaceholder('Nova categoria').fill('Cervejas artesanais');
  await form.getByLabel('Categoria-mae').selectOption({ label: 'Subcategoria de Bebidas' });
  await expect(form.getByText('Usa o ponto de venda e o posto da categoria-mae.')).toBeVisible();
  await expect(form.getByLabel('Onde se vende')).toHaveCount(0);
  await form.getByRole('button', { name: 'Adicionar categoria' }).click();
  const row = page.getByTestId('subcategory-row').filter({ hasText: 'Cervejas artesanais' });
  await expect(row).toBeVisible();
  await expect(row).toContainText('Igual a categoria-mae');

  const session = await request.post('/api/auth/login', { data: MANAGER, headers: { 'X-Forwarded-For': '10.9.9.7' } });
  const headers = { Authorization: `Bearer ${(await session.json()).accessToken}` };
  const categories = await (await request.get('/api/product-categories', { headers })).json();
  const craft = categories.find((item: { name: string }) => item.name === 'Cervejas artesanais');
  const products = await (await request.get('/api/products', { headers })).json();
  const beer = products.find((item: { name: string }) => item.name === 'Imperial');
  const created = await request.post('/api/products', { headers, data: { name: 'IPA da casa', price: 4, taxRateId: beer.taxRateId, categoryId: craft.id, sellable: true } });
  expect(created.ok()).toBe(true);

  await page.reload();
  await expect(page.locator('tr', { hasText: 'IPA da casa' })).toContainText('Bebidas › Cervejas artesanais');

  await page.goto('/pos');
  await page.getByRole('button', { name: /^2\b/ }).first().click();
  const grid = page.getByTestId('pos-products');
  await expect(page.getByTestId('pos-subcategories')).toHaveCount(0);
  await grid.getByRole('button', { name: 'Bebidas', exact: true }).click();
  const subs = page.getByTestId('pos-subcategories');
  await expect(subs).toBeVisible();
  await expect(grid.getByRole('button', { name: /IPA da casa/ })).toBeVisible();
  await expect(grid.getByRole('button', { name: /Imperial/ })).toBeVisible();
  await expect(grid.getByRole('button', { name: /Bitoque/ })).toHaveCount(0);
  await subs.getByRole('button', { name: 'Cervejas artesanais' }).click();
  await expect(grid.getByRole('button', { name: /IPA da casa/ })).toBeVisible();
  await expect(grid.getByRole('button', { name: /Imperial/ })).toHaveCount(0);
  await subs.getByRole('button', { name: 'Todos' }).click();
  await expect(grid.getByRole('button', { name: /Imperial/ })).toBeVisible();
});

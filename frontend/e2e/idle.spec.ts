import { expect, test } from '@playwright/test';
import { login } from './fixtures';

test('a sessao termina ao fim de 5 minutos sem uso, com aviso antes', async ({ page }) => {
  await page.clock.install();
  await login(page);
  await page.goto('/reservas');

  await page.clock.fastForward('04:35');
  const warning = page.getByTestId('idle-warning');
  await expect(warning).toBeVisible();
  await warning.getByRole('button', { name: 'Continuar' }).dispatchEvent('click');
  await expect(warning).toBeHidden();

  await page.clock.fastForward('04:35');
  await expect(warning).toBeVisible();
  await page.mouse.move(200, 200);
  await page.mouse.move(220, 210);
  await expect(warning).toBeHidden();

  await page.clock.fastForward('04:00');
  await expect(page).not.toHaveURL(/\/login/);
  await page.clock.fastForward('01:05');
  await expect(page).toHaveURL(/\/login\?reason=idle/);
  await expect(page.getByTestId('idle-notice')).toBeVisible();
  await page.goto('/reservas');
  await expect(page).toHaveURL(/\/login/);
});

test('a sessao nao passa para um separador novo nem fica guardada no navegador', async ({ page, context }) => {
  await login(page);
  const stored = await page.evaluate(() => ({ local: localStorage.getItem('mavie-hgest-session'), session: Boolean(sessionStorage.getItem('mavie-hgest-session')) }));
  expect(stored).toEqual({ local: null, session: true });

  const other = await context.newPage();
  await other.goto('/reservas');
  await expect(other).toHaveURL(/\/login/);
});

test('o ecra da cozinha/bar nao termina a sessao por inatividade', async ({ page }) => {
  await page.clock.install();
  await login(page);
  await page.goto('/cozinha');
  await page.clock.fastForward('10:00');
  await expect(page).toHaveURL(/\/cozinha/);
  await expect(page.getByTestId('idle-warning')).toBeHidden();
});

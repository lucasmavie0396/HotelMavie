import { UserRole } from '@prisma/client';
import { createApp, createHotel, createUser, login, TestContext } from './helpers';

describe('Subcategorias de produtos', () => {
  let ctx: TestContext;
  let auth: Record<string, string>;

  beforeAll(async () => {
    ctx = await createApp();
    auth = (await login(ctx, (await createUser(ctx.prisma, UserRole.ADMIN, null)).email)).auth;
  });

  afterAll(() => ctx.app.close());

  const category = (body: Record<string, unknown>) => ctx.http().post('/api/product-categories').set(auth).send(body);

  it('um nivel de subcategorias, nomes unicos por categoria-mae e posto herdado da mae', async () => {
    const { hotel } = await createHotel(ctx.prisma);
    const other = await createHotel(ctx.prisma);
    const drinks = await category({ hotelId: hotel.id, name: 'Bebidas', outlet: 'BAR', prepStation: 'BAR' }).expect(201);
    const food = await category({ hotelId: hotel.id, name: 'Pratos', outlet: 'RESTAURANT', prepStation: 'KITCHEN' }).expect(201);
    const foreign = await category({ hotelId: other.hotel.id, name: 'Bebidas' }).expect(201);

    const wines = await category({ hotelId: hotel.id, name: 'Vinhos', parentId: drinks.body.id, outlet: 'RESTAURANT', prepStation: 'KITCHEN' }).expect(201);
    expect(wines.body).toMatchObject({ parentId: drinks.body.id, outlet: 'BAR', prepStation: 'BAR' });
    await category({ hotelId: hotel.id, name: 'vinhos', parentId: drinks.body.id }).expect(409);
    await category({ hotelId: hotel.id, name: 'Outros', parentId: drinks.body.id }).expect(201);
    await category({ hotelId: hotel.id, name: 'Outros', parentId: food.body.id }).expect(201);
    await category({ hotelId: hotel.id, name: 'BEBIDAS' }).expect(409);
    await category({ hotelId: hotel.id, name: 'Tintos', parentId: wines.body.id }).expect(400);
    await category({ hotelId: hotel.id, name: 'Errada', parentId: foreign.body.id }).expect(400);

    await ctx.http().patch(`/api/product-categories/${drinks.body.id}`).set(auth).send({ parentId: food.body.id }).expect(400);
    await ctx.http().patch(`/api/product-categories/${wines.body.id}`).set(auth).send({ parentId: wines.body.id }).expect(400);
    await ctx.http().patch(`/api/product-categories/${wines.body.id}`).set(auth).send({ prepStation: 'KITCHEN' }).expect(200);
    expect((await ctx.prisma.productCategory.findUniqueOrThrow({ where: { id: wines.body.id } })).prepStation).toBe('BAR');

    await ctx.http().patch(`/api/product-categories/${drinks.body.id}`).set(auth).send({ outlet: null, prepStation: 'KITCHEN' }).expect(200);
    expect(await ctx.prisma.productCategory.findUniqueOrThrow({ where: { id: wines.body.id } })).toMatchObject({ outlet: null, prepStation: 'KITCHEN' });

    const moved = await ctx.http().patch(`/api/product-categories/${wines.body.id}`).set(auth).send({ parentId: food.body.id }).expect(200);
    expect(moved.body).toMatchObject({ parentId: food.body.id, outlet: 'RESTAURANT', prepStation: 'KITCHEN' });
    await ctx.http().patch(`/api/product-categories/${wines.body.id}`).set(auth).send({ parentId: drinks.body.id }).expect(200);
    const top = await ctx.http().patch(`/api/product-categories/${wines.body.id}`).set(auth).send({ parentId: null }).expect(200);
    expect(top.body.parentId).toBeNull();
    await ctx.http().patch(`/api/product-categories/${wines.body.id}`).set(auth).send({ name: 'Pratos' }).expect(409);
  });

  it('filtrar pela categoria-mae inclui as subcategorias e o POS usa a impressora e o armazem da mae', async () => {
    const { hotel } = await createHotel(ctx.prisma);
    const rate = await ctx.prisma.taxRate.create({ data: { hotelId: hotel.id, name: 'Normal', rate: 16 } });
    const barPrinter = await ctx.prisma.printer.create({ data: { hotelId: hotel.id, name: 'Bar', purpose: 'BAR', output: 'PDF' } });
    const winePrinter = await ctx.prisma.printer.create({ data: { hotelId: hotel.id, name: 'Garrafeira', purpose: 'OTHER', output: 'PDF' } });
    const main = await ctx.http().post('/api/warehouses').set(auth).send({ hotelId: hotel.id, name: 'Economato' }).expect(201);
    const cellar = await ctx.http().post('/api/warehouses').set(auth).send({ hotelId: hotel.id, name: 'Cave' }).expect(201);

    const drinks = await category({ hotelId: hotel.id, name: 'Bebidas', prepStation: 'BAR', printerId: barPrinter.id, warehouseId: cellar.body.id }).expect(201);
    const beers = await category({ hotelId: hotel.id, name: 'Cervejas', parentId: drinks.body.id }).expect(201);
    const wines = await category({ hotelId: hotel.id, name: 'Vinhos', parentId: drinks.body.id, printerId: winePrinter.id, warehouseId: main.body.id }).expect(201);
    const beer = await ctx.prisma.product.create({ data: { hotelId: hotel.id, categoryId: beers.body.id, name: 'Imperial', price: 2, taxRateId: rate.id, trackStock: true } });
    const wine = await ctx.prisma.product.create({ data: { hotelId: hotel.id, categoryId: wines.body.id, name: 'Tinto', price: 10, taxRateId: rate.id, trackStock: true } });
    const water = await ctx.prisma.product.create({ data: { hotelId: hotel.id, categoryId: drinks.body.id, name: 'Agua', price: 1, taxRateId: rate.id } });
    await ctx.prisma.product.create({ data: { hotelId: hotel.id, name: 'Sem categoria', price: 1, taxRateId: rate.id } });
    await ctx.prisma.stockLevel.createMany({
      data: [
        { warehouseId: cellar.body.id, productId: beer.id, quantity: 10 },
        { warehouseId: main.body.id, productId: wine.id, quantity: 5 },
      ],
    });

    const listed = await ctx.http().get('/api/products').query({ hotelId: hotel.id, categoryId: drinks.body.id }).set(auth).expect(200);
    expect(listed.body.map((product: { name: string }) => product.name).sort()).toEqual(['Agua', 'Imperial', 'Tinto']);
    expect(listed.body.find((product: { id: number }) => product.id === beer.id).category).toMatchObject({ name: 'Cervejas', parent: { id: drinks.body.id, name: 'Bebidas' } });
    const onlyWines = await ctx.http().get('/api/products').query({ hotelId: hotel.id, categoryId: wines.body.id }).set(auth).expect(200);
    expect(onlyWines.body.map((product: { id: number }) => product.id)).toEqual([wine.id]);

    const order = await ctx.http().post('/api/orders').set(auth).send({ hotelId: hotel.id, outlet: 'BAR', tableLabel: 'Balcao' }).expect(201);
    for (const product of [beer, wine, water]) {
      await ctx.http().post(`/api/orders/${order.body.id}/items`).set(auth).send({ productId: product.id, quantity: 2 }).expect(201);
    }
    const sent = await ctx.http().post(`/api/orders/${order.body.id}/send`).set(auth).expect(200);
    expect(sent.body.targets.map((target: { printerId: number }) => target.printerId).sort()).toEqual([barPrinter.id, winePrinter.id].sort());

    await ctx.http()
      .post(`/api/orders/${order.body.id}/close`)
      .set(auth)
      .send({ mode: 'PAY', payments: [{ method: 'CARD', amount: 26 }] })
      .expect(200);
    const level = (warehouseId: number, productId: number) => ctx.prisma.stockLevel.findUniqueOrThrow({ where: { warehouseId_productId: { warehouseId, productId } } });
    expect(Number((await level(cellar.body.id, beer.id)).quantity)).toBe(8);
    expect(Number((await level(main.body.id, wine.id)).quantity)).toBe(3);
  });
});

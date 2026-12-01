import { UserRole } from '@prisma/client';
import { createApp, createHotel, createUser, day, login, TestContext } from './helpers';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const RASTER = Buffer.from([0x1d, 0x76, 0x30]);

describe('Logotipo nos documentos por formato', () => {
  let ctx: TestContext;
  let auth: Record<string, string>;

  beforeAll(async () => {
    ctx = await createApp();
    const admin = await createUser(ctx.prisma, UserRole.ADMIN, null);
    auth = (await login(ctx, admin.email)).auth;
  });

  afterAll(() => ctx.app.close());

  it('A4 com logotipo por omissao; 80 e 58 mm so quando escolhidos, no PDF e na impressora termica', async () => {
    const { hotel } = await createHotel(ctx.prisma);
    await ctx.http().post(`/api/hotels/${hotel.id}/logo`).set(auth).send({ data: `data:image/png;base64,${PNG.toString('base64')}` }).expect(201);
    const printer = async (paperWidth: string) =>
      (await ctx.http().post('/api/printers').set(auth).send({ hotelId: hotel.id, name: `Termica ${paperWidth}`, purpose: 'RECEIPT', connection: 'LOCAL', localName: `POS ${paperWidth}`, paperWidth }).expect(201)).body.id as number;
    const mm80 = await printer('MM80');
    const mm58 = await printer('MM58');

    const hasImage = async (paper: string, printerId: number) => {
      const pdf = await ctx.http().get('/api/print/pdf').query({ document: 'TEST', printerId, paper }).set(auth).buffer(true).expect(200);
      return (pdf.body as Buffer).toString('latin1').includes('/Subtype /Image');
    };
    const hasRaster = async (printerId: number) => {
      const result = await ctx.http().post(`/api/printers/${printerId}/test`).set(auth).expect(200);
      return Buffer.from(result.body.data, 'base64').includes(RASTER);
    };
    const reportA4 = async () => {
      const pdf = await ctx.http().get('/api/reports/view/expenses/pdf').query({ hotelId: hotel.id, from: day(0), to: day(0), paper: 'A4' }).set(auth).buffer(true).expect(200);
      return (pdf.body as Buffer).toString('latin1').includes('/Subtype /Image');
    };

    expect(await reportA4()).toBe(true);
    expect(await hasImage('A4', mm80)).toBe(true);
    expect(await hasImage('MM80', mm80)).toBe(false);
    expect(await hasRaster(mm80)).toBe(false);

    await ctx.http().patch(`/api/hotels/${hotel.id}`).set(auth).send({ logoOnA4: false, logoOnMM80: true }).expect(200);
    expect(await reportA4()).toBe(false);
    expect(await hasImage('A4', mm80)).toBe(false);
    expect(await hasImage('MM80', mm80)).toBe(true);
    expect(await hasRaster(mm80)).toBe(true);
    expect(await hasImage('MM58', mm58)).toBe(false);
    expect(await hasRaster(mm58)).toBe(false);

    await ctx.http().patch(`/api/hotels/${hotel.id}`).set(auth).send({ logoOnMM58: true }).expect(200);
    expect(await hasImage('MM58', mm58)).toBe(true);
    expect(await hasRaster(mm58)).toBe(true);
    await ctx.http().patch(`/api/hotels/${hotel.id}`).set(auth).send({ logoOnMM80: 'sim' }).expect(400);
  });
});

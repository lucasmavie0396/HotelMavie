import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import {
  CashMovementType,
  ChargeType,
  Hotel,
  InvoiceStatus,
  InvoiceType,
  OrderStatus,
  PaymentMethod,
  Prisma,
  PurchaseStatus,
  ReceiptStatus,
  ReservationSource,
  ReservationStatus,
  StockDocumentType,
  StockMovementType,
  UserRole,
} from '@prisma/client';
import { stockDocumentNumber } from '../stock/stock-documents.service';
import { Type } from 'class-transformer';
import { IsDateString, IsInt, IsOptional, Length } from 'class-validator';
import { JwtPayload } from '../auth/jwt-payload';
import { paymentLabel } from '../billing/documents.service';
import { ON_GUEST_ACCOUNT } from '../billing/folio.service';
import { localParts } from '../at/at-format';
import { Ticket } from '../billing/ticket-pdf.service';
import { addDays, localDate, localDayStart, nightsBetween, parseDate, todayUtc } from '../common/dates';
import { HotelQueryDto } from '../common/hotel-query.dto';
import { canAccessHotel, resolveHotelScope } from '../common/hotel-scope';
import { formatCurrency, sumMoney, toMoney } from '../common/money';
import { PrismaService } from '../prisma/prisma.service';
import { Report, ReportDefinition, ReportSection } from './report-model';
import { ExtraReports } from './report-extra';
import { reportPeriod, SOLD_STATUSES, summaryData } from './report-summary';
import { categoryName, categoryWithParent } from '../catalog/categories';

export class ReportParamsDto extends HotelQueryDto {
  @IsOptional()
  @IsDateString({ strict: true })
  @Length(10, 10)
  from?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  @Length(10, 10)
  to?: string;

  @IsOptional()
  @IsDateString({ strict: true })
  @Length(10, 10)
  date?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  warehouseId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  sessionId?: number;
}

const MANAGERS: UserRole[] = [UserRole.ADMIN, UserRole.MANAGER];
const EVERYONE: UserRole[] = [UserRole.ADMIN, UserRole.MANAGER, UserRole.RECEPTION];

export const REPORTS: ReportDefinition[] = [
  { key: 'daily', title: 'Relatorio diario', description: 'Fecho do dia: ocupacao, chegadas, saidas, receita, recebimentos, documentos e caixa.', group: 'Operacao', params: 'date', roles: MANAGERS },
  { key: 'guests', title: 'Hospedes em casa', description: 'Lista de hospedes alojados num dia, com documento e nacionalidade.', group: 'Operacao', params: 'date', roles: EVERYONE },
  { key: 'forecast', title: 'Previsao de ocupacao', description: 'Proximos dias: quartos reservados, ocupacao e receita prevista, reservas por confirmar e chegadas previstas.', group: 'Operacao', params: 'future', roles: EVERYONE },
  { key: 'balances', title: 'Saldos dos hospedes em casa', description: 'Quanto deve cada quarto ocupado: consumos, pagamentos e saldo, com as saidas de hoje assinaladas.', group: 'Operacao', params: 'none', roles: EVERYONE },
  { key: 'reservations', title: 'Reservas do periodo', description: 'Reservas com entrada no periodo, por estado e origem, com totais e sinais.', group: 'Operacao', params: 'period', roles: EVERYONE },
  { key: 'occupancy', title: 'Ocupacao diaria', description: 'Dia a dia: quartos ocupados, taxa de ocupacao, chegadas, saidas e receita de alojamento.', group: 'Operacao', params: 'period', roles: MANAGERS },
  { key: 'cancellations', title: 'Cancelamentos e no-shows', description: 'Reservas canceladas e no-shows com entrada no periodo, por origem, com o valor perdido e os sinais recebidos e devolvidos.', group: 'Operacao', params: 'period', roles: MANAGERS },
  { key: 'rooms', title: 'Desempenho por quarto e tipo', description: 'Noites vendidas, ocupacao, preco medio (ADR), receita e taxa de IVA de cada quarto e de cada tipo de quarto.', group: 'Gestao', params: 'period', roles: MANAGERS },
  { key: 'guest-stats', title: 'Estatistica de hospedes', description: 'Estadias por nacionalidade e por origem, estadia media, pessoas por quarto e hospedes repetentes.', group: 'Operacao', params: 'period', roles: MANAGERS },
  { key: 'management', title: 'Resumo de gestao', description: 'Ocupacao, ADR, RevPAR, receita por area, pagamentos, faturacao e produtos mais vendidos.', group: 'Gestao', params: 'period', roles: MANAGERS },
  { key: 'sales', title: 'Mapa de faturacao', description: 'Todos os documentos emitidos (FT, FR, NC) e recibos, com base, IVA e totais.', group: 'Financeiro', params: 'period', roles: MANAGERS },
  { key: 'vat', title: 'Mapa de IVA', description: 'Base tributavel e imposto por taxa e por motivo de isencao, com notas de credito deduzidas.', group: 'Financeiro', params: 'period', roles: MANAGERS },
  { key: 'payments', title: 'Recebimentos', description: 'Valores recebidos por tipo de pagamento, com o detalhe de cada pagamento.', group: 'Financeiro', params: 'period', roles: MANAGERS },
  { key: 'cash', title: 'Caixa', description: 'Sessoes de caixa: fundo, recebimentos em numerario, entradas, saidas e diferencas no fecho.', group: 'Financeiro', params: 'period', roles: MANAGERS },
  { key: 'purchases', title: 'Compras e fornecedores', description: 'Compras recebidas por fornecedor, IVA das compras por taxa, documentos com vencimento e encomendas por receber.', group: 'Financeiro', params: 'period', roles: MANAGERS },
  { key: 'hr', title: 'Recursos humanos', description: 'Mapa de salarios dos meses do periodo (bruto, descontos, liquido e custo da empresa) e horas do ponto por funcionario.', group: 'Gestao', params: 'period', roles: MANAGERS },
  { key: 'expenses', title: 'Despesas', description: 'Despesas do periodo por categoria e por forma de pagamento, a lista e as anuladas.', group: 'Financeiro', params: 'period', roles: MANAGERS },
  { key: 'event-cards', title: 'Cartoes Evento', description: 'Carregamentos e recargas por tipo de pagamento e por operador, consumos, devolucoes, descargas e saldo em circulacao por cartao.', group: 'Financeiro', params: 'period', roles: MANAGERS },
  { key: 'accounts', title: 'Contas correntes', description: 'Divida de clientes por antiguidade (0-30, 31-60, 61-90 e mais de 90 dias).', group: 'Financeiro', params: 'none', roles: MANAGERS },
  { key: 'pos', title: 'Restaurante e bar', description: 'Vendas por produto, categoria e ponto de venda, ticket medio e anulacoes.', group: 'Restauracao e stocks', params: 'period', roles: MANAGERS },
  { key: 'room-service', title: 'Vendas por origem e servico de quartos', description: 'Vendas de mesas, balcao e quartos, pedidos dos tablets recusados e tempo medio ate a entrega.', group: 'Restauracao e stocks', params: 'period', roles: MANAGERS },
  { key: 'staff', title: 'Vendas por empregado e por hora', description: 'Contas, ticket medio e anulacoes de cada empregado e as horas com mais vendas no restaurante e bar.', group: 'Restauracao e stocks', params: 'period', roles: MANAGERS },
  { key: 'margin', title: 'Custo e margem das vendas', description: 'Vendas do restaurante e bar sem IVA contra o custo medio de cada produto (ou da sua ficha tecnica), com a margem por produto e categoria.', group: 'Restauracao e stocks', params: 'period', roles: MANAGERS },
  { key: 'stock-movements', title: 'Movimentos de stock', description: 'Entradas e saidas do periodo por tipo e por armazem (compras, vendas, quebras, transferencias, inventarios), em quantidade e valor.', group: 'Restauracao e stocks', params: 'period', roles: MANAGERS },
  { key: 'stock', title: 'Existencias', description: 'Quantidades e valor de stock por armazem, com os produtos abaixo do minimo.', group: 'Restauracao e stocks', params: 'stock', roles: MANAGERS },
  { key: 'inventory', title: 'Diferencas de inventario', description: 'Acertos dos inventarios lancados no periodo, por produto, com o valor das faltas e sobras.', group: 'Restauracao e stocks', params: 'period', roles: MANAGERS },
  { key: 'waste', title: 'Quebras e devolucoes', description: 'Quebras por motivo e por produto e devolucoes a fornecedores, ao custo medio.', group: 'Restauracao e stocks', params: 'period', roles: MANAGERS },
  { key: 'expiry', title: 'Validades', description: 'Lotes em stock com a data de validade, assinalando os expirados e os que expiram em 30 dias.', group: 'Restauracao e stocks', params: 'stock', roles: MANAGERS },
  { key: 'results', title: 'Demonstracao resumida', description: 'Vendas faturadas sem IVA, custo estimado das vendas, despesas e salarios, com o resultado estimado do periodo.', group: 'Gestao', params: 'period', roles: MANAGERS },
  { key: 'quotes', title: 'Cotacoes', description: 'Cotacoes emitidas por estado (em aberto, expiradas, convertidas, anuladas), valor e taxa de conversao.', group: 'Financeiro', params: 'period', roles: MANAGERS },
  { key: 'credit-invoices', title: 'Faturas a credito e vencidas', description: 'Faturas a credito do periodo com o creditado, o recebido e o que falta, e as faturas vencidas hoje com os dias de atraso.', group: 'Financeiro', params: 'period', roles: MANAGERS },
  { key: 'statements', title: 'Extrato de clientes', description: 'Conta corrente de cada cliente a credito: saldo inicial, faturas, notas de credito, recibos e saldo final.', group: 'Financeiro', params: 'period', roles: MANAGERS },
  { key: 'daily-sales', title: 'Vendas por dia e produtos sem vendas', description: 'Restaurante e bar dia a dia (contas, ticket medio, total) e os produtos ativos que nao se venderam.', group: 'Restauracao e stocks', params: 'period', roles: MANAGERS },
  { key: 'sales-hours', title: 'Vendas por hora e dia da semana', description: 'Vendas por dia da semana e mapa hora x dia da semana, para preparar as escalas.', group: 'Restauracao e stocks', params: 'period', roles: MANAGERS },
  { key: 'sales-list', title: 'Lista de vendas', description: 'Conta a conta do restaurante e bar: fecho, mesa, empregado, linhas, pagamento e total.', group: 'Restauracao e stocks', params: 'period', roles: MANAGERS },
  { key: 'tables', title: 'Mesas', description: 'Contas, ticket medio, tempo medio de ocupacao e total por mesa, balcao e quartos.', group: 'Restauracao e stocks', params: 'period', roles: MANAGERS },
  { key: 'kitchen', title: 'Tempos da cozinha e do bar', description: 'Tempo entre o envio e o pronto, por estacao e por prato (mais lentos primeiro).', group: 'Restauracao e stocks', params: 'period', roles: MANAGERS },
  { key: 'options', title: 'Opcoes e acompanhamentos', description: 'Opcoes escolhidas nos pratos vendidos, com quantidades e acrescimos de preco.', group: 'Restauracao e stocks', params: 'period', roles: MANAGERS },
  { key: 'voids', title: 'Anulacoes detalhadas', description: 'Linhas anuladas antes e depois de enviadas a cozinha/bar, contas canceladas e recibos anulados, com motivo e utilizador.', group: 'Restauracao e stocks', params: 'period', roles: MANAGERS },
  { key: 'transfers', title: 'Transferencias entre armazens', description: 'Documentos de transferencia lancados no periodo e quantidades por artigo, ao custo medio.', group: 'Restauracao e stocks', params: 'period', roles: MANAGERS },
  { key: 'cash-close', title: 'Fecho de caixa', description: 'Documento de fecho de uma sessao de caixa: movimentos, vendas, formas de pagamento e produtos por categoria.', group: 'Financeiro', params: 'session', roles: [...EVERYONE, UserRole.CASHIER], hidden: true },
];

const CHARGE_LABELS: Record<ChargeType, string> = { ACCOMMODATION: 'Alojamento', RESTAURANT: 'Restaurante', BAR: 'Bar', EXTRA: 'Extras' };
const METHOD_LABELS: Record<PaymentMethod, string> = { CASH: 'Numerario', CARD: 'Cartao', TRANSFER: 'Transferencia', MOBILE: 'Pagamento movel', OTHER: 'Outro' };
const DOC_LABELS: Record<InvoiceType, string> = { INVOICE: 'Fatura (FT)', INVOICE_RECEIPT: 'Recibo (FR)', CREDIT_NOTE: 'Nota de credito (NC)', RECEIPT: 'Recibo' };
const DOC_SHORT: Record<InvoiceType, string> = { INVOICE: 'FT', INVOICE_RECEIPT: 'FR', CREDIT_NOTE: 'NC', RECEIPT: 'RG' };
const STATUS_LABELS: Record<ReservationStatus, string> = {
  PENDING: 'Pendente',
  CONFIRMED: 'Confirmada',
  CHECKED_IN: 'Em casa',
  CHECKED_OUT: 'Saiu',
  CANCELLED: 'Cancelada',
  NO_SHOW: 'No-show',
};
const SOURCE_LABELS: Record<ReservationSource, string> = { DESK: 'Balcao', PHONE: 'Telefone', EMAIL: 'Email', ONLINE: 'Online' };
const OUTLET_LABELS: Record<string, string> = { RESTAURANT: 'Restaurante', BAR: 'Bar' };

type Money = Prisma.Decimal | number | string;

function day(date: Date) {
  return date.toISOString().slice(0, 10).split('-').reverse().join('/');
}

function localDay(date: Date) {
  return localDate(date).split('-').reverse().join('/');
}

function iso(date: Date) {
  return date.toISOString().slice(0, 10);
}

function qty(value: Money) {
  return Number(value.toString()).toLocaleString('pt-PT', { maximumFractionDigits: 3 });
}

function percent(value: number) {
  return `${value.toLocaleString('pt-PT', { maximumFractionDigits: 1 })}%`;
}

@Injectable()
export class ReportBuilderService {
  private readonly extra: ExtraReports;

  constructor(private readonly prisma: PrismaService) {
    this.extra = new ExtraReports(prisma);
  }

  catalog(user: JwtPayload) {
    return REPORTS.filter((report) => !report.hidden && report.roles.includes(user.role));
  }

  async build(key: string, params: ReportParamsDto, user: JwtPayload): Promise<Report> {
    const definition = REPORTS.find((report) => report.key === key);
    if (!definition) {
      throw new NotFoundException('Relatorio desconhecido');
    }
    if (!definition.roles.includes(user.role)) {
      throw new ForbiddenException('Sem permissao para este relatorio');
    }
    let hotelId = resolveHotelScope(user, params.hotelId);
    if (definition.params === 'session') {
      if (!params.sessionId) {
        throw new BadRequestException('Falta a sessao de caixa');
      }
      const session = await this.prisma.cashSession.findUnique({ where: { id: params.sessionId }, select: { register: { select: { hotelId: true } } } });
      if (!session || !canAccessHotel(user, session.register.hotelId)) {
        throw new NotFoundException('Sessao de caixa nao encontrada');
      }
      hotelId = session.register.hotelId;
    }
    if (!hotelId) {
      throw new BadRequestException('Escolhe o hotel');
    }
    const [hotel, operator] = await Promise.all([
      this.prisma.hotel.findUnique({ where: { id: hotelId } }),
      this.prisma.user.findUnique({ where: { id: user.sub }, select: { name: true } }),
    ]);
    if (!hotel || !canAccessHotel(user, hotel.id)) {
      throw new NotFoundException('Hotel nao encontrado');
    }
    const money = (value: Money) => formatCurrency(value, hotel.currency);
    const context = { hotel, money };

    let period: string;
    let sections: ReportSection[];
    if (definition.params === 'period' || definition.params === 'future') {
      const future = definition.params === 'future';
      const from = params.from ?? iso(future ? todayUtc() : addDays(todayUtc(), -30));
      const to = params.to ?? iso(future ? addDays(todayUtc(), 29) : todayUtc());
      const range = reportPeriod(from, to);
      period = from === to ? `Dia ${day(range.from)}` : `${day(range.from)} a ${day(addDays(range.to, -1))} (${range.days} dias)`;
      sections = await this.periodReport(key, range, from, to, context);
    } else if (definition.params === 'date') {
      const date = parseDate(params.date ?? iso(todayUtc()));
      period = `Dia ${day(date)}`;
      sections = key === 'daily' ? await this.daily(date, context) : await this.guests(date, context);
    } else if (definition.params === 'session') {
      const result = await this.cashClose(params.sessionId!, context);
      period = result.period;
      sections = result.sections;
    } else if (definition.params === 'stock') {
      const result = key === 'expiry' ? await this.expiry(params.warehouseId, context) : await this.stock(params.warehouseId, context);
      period = `${key === 'expiry' ? 'Lotes' : 'Existencias'} em ${Ticket.when(new Date())} · ${result.warehouse}`;
      sections = result.sections;
    } else {
      period = `Situacao em ${day(todayUtc())}`;
      sections = key === 'balances' ? await this.balances(context) : await this.accounts(context);
    }

    return {
      key,
      title: definition.title,
      period,
      generatedAt: Ticket.when(new Date()),
      generatedBy: operator?.name ?? '-',
      hotel,
      sections,
    };
  }

  private periodReport(key: string, range: Range, from: string, to: string, context: Context) {
    switch (key) {
      case 'reservations':
        return this.reservations(range, context);
      case 'forecast':
        return this.forecast(range, context);
      case 'cancellations':
        return this.cancellations(range, context);
      case 'staff':
        return this.staff(range, context);
      case 'purchases':
        return this.purchasesReport(range, context);
      case 'rooms':
        return this.roomsReport(range, context);
      case 'margin':
        return this.margin(range, context);
      case 'stock-movements':
        return this.stockMovements(range, context);
      case 'guest-stats':
        return this.guestStats(range, context);
      case 'hr':
        return this.hr(range, context);
      case 'event-cards':
        return this.eventCards(range, context);
      case 'expenses':
        return this.expenses(range, context);
      case 'room-service':
        return this.roomService(range, context);
      case 'occupancy':
        return this.occupancy(range, context);
      case 'management':
        return this.management(from, to, context);
      case 'sales':
        return this.sales(range, context);
      case 'vat':
        return this.vat(range, context);
      case 'payments':
        return this.payments(range, context);
      case 'cash':
        return this.cash(range, context);
      case 'inventory':
        return this.inventory(range, context);
      case 'waste':
        return this.waste(range, context);
      case 'results':
        return this.extra.results(range, context);
      case 'quotes':
        return this.extra.quotes(range, context);
      case 'credit-invoices':
        return this.extra.creditInvoices(range, context);
      case 'statements':
        return this.extra.statements(range, context);
      case 'daily-sales':
        return this.extra.dailySales(range, context);
      case 'sales-hours':
        return this.extra.salesHours(range, context);
      case 'sales-list':
        return this.extra.salesList(range, context);
      case 'tables':
        return this.extra.tables(range, context);
      case 'kitchen':
        return this.extra.kitchen(range, context);
      case 'options':
        return this.extra.options(range, context);
      case 'voids':
        return this.extra.voids(range, context);
      case 'transfers':
        return this.extra.transfers(range, context);
      default:
        return this.pos(range, context);
    }
  }

  private async forecast(range: Range, { hotel, money }: Context): Promise<ReportSection[]> {
    const [rooms, reservations] = await Promise.all([
      this.prisma.room.count({ where: { hotelId: hotel.id } }),
      this.prisma.reservation.findMany({
        where: {
          hotelId: hotel.id,
          status: { in: [ReservationStatus.PENDING, ReservationStatus.CONFIRMED, ReservationStatus.CHECKED_IN] },
          checkIn: { lt: range.to },
          checkOut: { gt: range.from },
        },
        include: { guest: { select: { firstName: true, lastName: true } }, room: { select: { number: true } } },
        orderBy: [{ checkIn: 'asc' }, { id: 'asc' }],
      }),
    ]);
    const firm = reservations.filter((reservation) => reservation.status !== ReservationStatus.PENDING);
    const pending = reservations.filter((reservation) => reservation.status === ReservationStatus.PENDING);
    let soldNights = 0;
    let pendingNights = 0;
    let revenue = new Prisma.Decimal(0);
    let arrivalsTotal = 0;
    let departuresTotal = 0;
    const rows: string[][] = [];
    for (let index = 0; index < range.days; index++) {
      const date = addDays(range.from, index);
      const staying = firm.filter((reservation) => reservation.checkIn <= date && reservation.checkOut > date);
      const waiting = pending.filter((reservation) => reservation.checkIn <= date && reservation.checkOut > date).length;
      const dayRevenue = sumMoney(staying.map((reservation) => reservation.pricePerNight));
      const arrivals = firm.filter((reservation) => iso(reservation.checkIn) === iso(date)).length;
      const departures = firm.filter((reservation) => iso(reservation.checkOut) === iso(date)).length;
      soldNights += staying.length;
      pendingNights += waiting;
      revenue = revenue.add(dayRevenue);
      arrivalsTotal += arrivals;
      departuresTotal += departures;
      rows.push([
        `${['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sab'][date.getUTCDay()]} ${day(date)}`,
        String(staying.length),
        rooms ? percent((staying.length / rooms) * 100) : '0%',
        waiting ? String(waiting) : '-',
        String(arrivals),
        String(departures),
        money(dayRevenue),
      ]);
    }
    const available = rooms * range.days;
    const rate = available ? (soldNights / available) * 100 : 0;
    const arriving = reservations.filter((reservation) => reservation.checkIn >= range.from && reservation.checkIn < range.to);
    return [
      {
        title: 'Resumo',
        kpis: [
          { label: 'Ocupacao prevista', value: percent(rate) },
          { label: 'Noites reservadas', value: `${soldNights} de ${available}` },
          { label: 'Receita prevista', value: money(revenue) },
          { label: 'ADR previsto', value: money(soldNights ? revenue.div(soldNights) : 0) },
          { label: 'Noites por confirmar', value: String(pendingNights) },
          { label: 'Quartos', value: String(rooms) },
        ],
      },
      {
        title: 'Previsao por dia',
        table: {
          columns: [
            { label: 'Dia', weight: 1.4 },
            { label: 'Reservados', align: 'right' },
            { label: 'Ocupacao', align: 'right' },
            { label: 'Por confirmar', align: 'right' },
            { label: 'Chegadas', align: 'right' },
            { label: 'Saidas', align: 'right' },
            { label: 'Receita', align: 'right', weight: 1.4 },
          ],
          rows,
          totals: ['Total', String(soldNights), percent(rate), String(pendingNights), String(arrivalsTotal), String(departuresTotal), money(revenue)],
        },
        note: 'Ocupacao e receita contam as reservas confirmadas e os hospedes em casa, pelo preco por noite. As reservas pendentes aparecem em Por confirmar.',
      },
      {
        title: 'Chegadas previstas',
        table: {
          columns: [
            { label: 'Reserva', weight: 1.2 },
            { label: 'Hospede', weight: 2 },
            { label: 'Quarto', weight: 0.7 },
            { label: 'Entrada', weight: 1 },
            { label: 'Saida', weight: 1 },
            { label: 'Noites', align: 'right', weight: 0.7 },
            { label: 'Estado', weight: 1 },
            { label: 'Sinal', align: 'right', weight: 1.1 },
            { label: 'Total', align: 'right', weight: 1.2 },
          ],
          rows: arriving.map((reservation) => [
            reservation.code,
            `${reservation.guest.firstName} ${reservation.guest.lastName}`,
            reservation.room.number,
            day(reservation.checkIn),
            day(reservation.checkOut),
            String(nightsBetween(reservation.checkIn, reservation.checkOut)),
            STATUS_LABELS[reservation.status],
            reservation.depositAmount ? `${money(reservation.depositAmount)}${reservation.depositPaymentId ? '' : ' (por confirmar)'}` : '-',
            money(reservation.totalAmount),
          ]),
          totals: ['Total', `${arriving.length} reservas`, '', '', '', '', '', '', money(sumMoney(arriving.map((reservation) => reservation.totalAmount)))],
          empty: 'Sem chegadas previstas no periodo',
        },
      },
    ];
  }

  private async cancellations(range: Range, { hotel, money }: Context): Promise<ReportSection[]> {
    const reservations = await this.prisma.reservation.findMany({
      where: { hotelId: hotel.id, status: { in: [ReservationStatus.CANCELLED, ReservationStatus.NO_SHOW] }, checkIn: { gte: range.from, lt: range.to } },
      include: { guest: { select: { firstName: true, lastName: true } }, room: { select: { number: true } }, payments: { select: { amount: true } } },
      orderBy: [{ checkIn: 'asc' }, { id: 'asc' }],
    });
    const rows = reservations.map((reservation) => {
      const received = sumMoney(reservation.payments.filter((payment) => payment.amount.greaterThan(0)).map((payment) => payment.amount));
      const refunded = sumMoney(reservation.payments.filter((payment) => payment.amount.lessThan(0)).map((payment) => payment.amount.neg()));
      return { reservation, received, refunded, nights: nightsBetween(reservation.checkIn, reservation.checkOut) };
    });
    const cancelled = rows.filter((row) => row.reservation.status === ReservationStatus.CANCELLED);
    const noShows = rows.filter((row) => row.reservation.status === ReservationStatus.NO_SHOW);
    const lost = sumMoney(rows.map((row) => row.reservation.totalAmount));
    const received = sumMoney(rows.map((row) => row.received));
    const refunded = sumMoney(rows.map((row) => row.refunded));
    const bySource = new Map<ReservationSource, { cancelled: number; noShow: number; total: Prisma.Decimal }>();
    for (const row of rows) {
      const current = bySource.get(row.reservation.source) ?? { cancelled: 0, noShow: 0, total: new Prisma.Decimal(0) };
      if (row.reservation.status === ReservationStatus.CANCELLED) current.cancelled++;
      else current.noShow++;
      current.total = current.total.add(row.reservation.totalAmount);
      bySource.set(row.reservation.source, current);
    }
    return [
      {
        title: 'Resumo',
        kpis: [
          { label: 'Cancelamentos', value: String(cancelled.length) },
          { label: 'No-shows', value: String(noShows.length) },
          { label: 'Noites perdidas', value: String(rows.reduce((sum, row) => sum + row.nights, 0)) },
          { label: 'Valor das reservas', value: money(lost) },
          { label: 'Recebido', value: money(received) },
          { label: 'Devolvido', value: money(refunded) },
          { label: 'Retido', value: money(received.sub(refunded)) },
        ],
      },
      {
        title: 'Por origem',
        table: {
          columns: [{ label: 'Origem', weight: 2 }, { label: 'Canceladas', align: 'right' }, { label: 'No-show', align: 'right' }, { label: 'Valor', align: 'right', weight: 1.3 }],
          rows: [...bySource.entries()].map(([source, row]) => [SOURCE_LABELS[source], String(row.cancelled), String(row.noShow), money(row.total)]),
          totals: ['Total', String(cancelled.length), String(noShows.length), money(lost)],
          empty: 'Sem cancelamentos nem no-shows',
        },
      },
      {
        title: 'Reservas canceladas e no-shows',
        table: {
          columns: [
            { label: 'Reserva', weight: 1.1 },
            { label: 'Hospede', weight: 1.8 },
            { label: 'Quarto', weight: 0.6 },
            { label: 'Entrada', weight: 0.9 },
            { label: 'Noites', align: 'right', weight: 0.6 },
            { label: 'Origem', weight: 0.8 },
            { label: 'Estado', weight: 0.9 },
            { label: 'Cancelada em', weight: 1.1 },
            { label: 'Recebido', align: 'right' },
            { label: 'Devolvido', align: 'right' },
            { label: 'Total', align: 'right', weight: 1.1 },
          ],
          rows: rows.map(({ reservation, received: paid, refunded: back, nights }) => [
            reservation.code,
            `${reservation.guest.firstName} ${reservation.guest.lastName}`,
            reservation.room.number,
            day(reservation.checkIn),
            String(nights),
            SOURCE_LABELS[reservation.source],
            STATUS_LABELS[reservation.status],
            reservation.cancelledAt ? Ticket.when(reservation.cancelledAt) : '-',
            money(paid),
            money(back),
            money(reservation.totalAmount),
          ]),
          totals: ['Total', `${rows.length} reservas`, '', '', '', '', '', '', money(received), money(refunded), money(lost)],
          empty: 'Sem cancelamentos nem no-shows com entrada no periodo',
        },
        note: 'Reservas canceladas ou marcadas como no-show com entrada prevista no periodo. Recebido e Devolvido sao os pagamentos e estornos registados em cada reserva.',
      },
    ];
  }

  private async roomService(range: Range, { hotel, money }: Context): Promise<ReportSection[]> {
    const orders = await this.prisma.order.findMany({
      where: { hotelId: hotel.id, status: OrderStatus.CLOSED, closedAt: { gte: range.start, lt: range.end } },
      include: { items: { select: { total: true, voidedAt: true } } },
    });
    const rejected = await this.prisma.order.findMany({
      where: { hotelId: hotel.id, roomServiceStatus: 'REJECTED', closedAt: { gte: range.start, lt: range.end } },
      include: { room: { select: { number: true } } },
      orderBy: { closedAt: 'asc' },
    });
    const origins = new Map<string, { orders: number; total: Prisma.Decimal }>([
      ['Mesas', { orders: 0, total: new Prisma.Decimal(0) }],
      ['Balcao', { orders: 0, total: new Prisma.Decimal(0) }],
      ['Quartos (tablet)', { orders: 0, total: new Prisma.Decimal(0) }],
    ]);
    const minutes: number[] = [];
    let total = new Prisma.Decimal(0);
    for (const order of orders) {
      const value = sumMoney(order.items.filter((item) => !item.voidedAt).map((item) => item.total));
      total = total.add(value);
      const key = order.roomServiceStatus ? 'Quartos (tablet)' : order.tableId ? 'Mesas' : 'Balcao';
      const row = origins.get(key)!;
      origins.set(key, { orders: row.orders + 1, total: row.total.add(value) });
      if (order.roomServiceStatus === 'DELIVERED' && order.deliveredAt) {
        minutes.push((order.deliveredAt.getTime() - order.openedAt.getTime()) / 60_000);
      }
    }
    const average = minutes.length ? Math.round(minutes.reduce((sum, value) => sum + value, 0) / minutes.length) : null;
    const share = (value: Prisma.Decimal) => percent(total.isZero() ? 0 : Number(value.div(total).mul(100)));
    const rooms = origins.get('Quartos (tablet)')!;
    return [
      {
        title: 'Resumo',
        kpis: [
          { label: 'Vendas', value: money(total) },
          { label: 'Vendas dos quartos', value: money(rooms.total) },
          { label: 'Pedidos dos quartos entregues', value: String(minutes.length) },
          { label: 'Tempo medio ate a entrega', value: average === null ? '-' : `${average} min` },
          { label: 'Pedidos recusados', value: String(rejected.length) },
        ],
      },
      {
        title: 'Por origem',
        table: {
          columns: [
            { label: 'Origem', weight: 2 },
            { label: 'Contas', align: 'right' },
            { label: 'Ticket medio', align: 'right' },
            { label: 'Total', align: 'right' },
            { label: 'Peso', align: 'right', weight: 0.7 },
          ],
          rows: [...origins.entries()].map(([name, row]) => [name, String(row.orders), money(row.orders ? row.total.div(row.orders) : 0), money(row.total), share(row.total)]),
          totals: ['Total', String(orders.length), money(orders.length ? total.div(orders.length) : 0), money(total), '100%'],
        },
        note: 'Mesas: contas abertas numa mesa. Balcao: contas sem mesa abertas no POS. Quartos: pedidos feitos no tablet do quarto e lancados na conta do hospede.',
      },
      {
        title: 'Pedidos dos quartos recusados',
        table: {
          columns: [
            { label: 'Data', weight: 1.2 },
            { label: 'Quarto', weight: 0.8 },
            { label: 'Motivo', weight: 3 },
            { label: 'Valor', align: 'right' },
          ],
          rows: rejected.map((order) => [localParts(order.closedAt!).dateTime.replace('T', ' ').slice(0, 16), order.room?.number ?? '-', order.rejectReason ?? '-', money(order.total)]),
          empty: 'Sem pedidos recusados no periodo',
        },
      },
    ];
  }

  private async purchasesReport(range: Range, { hotel, money }: Context): Promise<ReportSection[]> {
    const inPeriod = { gte: range.from, lt: range.to };
    const purchases = await this.prisma.purchase.findMany({
      where: {
        hotelId: hotel.id,
        status: { in: [PurchaseStatus.PARTIAL, PurchaseStatus.RECEIVED, PurchaseStatus.CANCELLED] },
        OR: [{ documentDate: inPeriod }, { documentDate: null, receivedAt: { gte: range.start, lt: range.end } }],
      },
      include: { supplier: { select: { name: true, taxId: true } }, items: { select: { taxRate: true, taxAmount: true, total: true, discount: true } } },
      orderBy: [{ documentDate: 'asc' }, { id: 'asc' }],
    });
    const pending = await this.prisma.purchase.findMany({
      where: { hotelId: hotel.id, status: { in: [PurchaseStatus.DRAFT, PurchaseStatus.PARTIAL] } },
      include: { supplier: { select: { name: true } }, items: { select: { quantity: true, receivedQuantity: true, unitCost: true } } },
      orderBy: { orderedAt: 'asc' },
    });
    const valid = purchases.filter((purchase) => purchase.status !== PurchaseStatus.CANCELLED);
    const net = (items: { total: Prisma.Decimal; taxAmount: Prisma.Decimal }[]) => sumMoney(items.map((item) => item.total.sub(item.taxAmount)));
    const totals = { net: new Prisma.Decimal(0), tax: new Prisma.Decimal(0), discount: new Prisma.Decimal(0), total: new Prisma.Decimal(0) };
    const bySupplier = new Map<string, { taxId: string; documents: number; net: Prisma.Decimal; tax: Prisma.Decimal; total: Prisma.Decimal }>();
    const byRate = new Map<string, { net: Prisma.Decimal; tax: Prisma.Decimal; lines: number }>();
    for (const purchase of valid) {
      const purchaseNet = net(purchase.items);
      totals.net = totals.net.add(purchaseNet);
      totals.tax = totals.tax.add(purchase.taxTotal);
      totals.discount = totals.discount.add(purchase.discount);
      totals.total = totals.total.add(purchase.total);
      const row = bySupplier.get(purchase.supplier.name) ?? { taxId: purchase.supplier.taxId ?? '-', documents: 0, net: new Prisma.Decimal(0), tax: new Prisma.Decimal(0), total: new Prisma.Decimal(0) };
      bySupplier.set(purchase.supplier.name, { ...row, documents: row.documents + 1, net: row.net.add(purchaseNet), tax: row.tax.add(purchase.taxTotal), total: row.total.add(purchase.total) });
      for (const item of purchase.items) {
        const key = item.taxRate.toString();
        const rate = byRate.get(key) ?? { net: new Prisma.Decimal(0), tax: new Prisma.Decimal(0), lines: 0 };
        byRate.set(key, { net: rate.net.add(item.total.sub(item.taxAmount)), tax: rate.tax.add(item.taxAmount), lines: rate.lines + 1 });
      }
    }
    const today = iso(todayUtc());
    const share = (value: Prisma.Decimal) => percent(totals.total.isZero() ? 0 : Number(value.div(totals.total).mul(100)));
    const missing = (purchase: (typeof pending)[number]) =>
      sumMoney(purchase.items.map((item) => Prisma.Decimal.max(item.quantity.sub(item.receivedQuantity), 0).mul(item.unitCost)));
    return [
      {
        title: 'Resumo',
        kpis: [
          { label: 'Compras recebidas', value: String(valid.length) },
          { label: 'Base (sem IVA)', value: money(totals.net) },
          { label: 'IVA das compras', value: money(totals.tax) },
          { label: 'Total', value: money(totals.total) },
          { label: 'Descontos obtidos', value: money(totals.discount) },
          { label: 'Anuladas', value: String(purchases.length - valid.length) },
          { label: 'Encomendas por receber', value: String(pending.length) },
        ],
      },
      {
        title: 'Por fornecedor',
        table: {
          columns: [
            { label: 'Fornecedor', weight: 2.2 },
            { label: 'NUIT' },
            { label: 'Documentos', align: 'right', weight: 0.8 },
            { label: 'Base', align: 'right' },
            { label: 'IVA', align: 'right' },
            { label: 'Total', align: 'right' },
            { label: 'Peso', align: 'right', weight: 0.7 },
          ],
          rows: [...bySupplier.entries()]
            .sort((a, b) => b[1].total.comparedTo(a[1].total))
            .map(([name, row]) => [name, row.taxId, String(row.documents), money(row.net), money(row.tax), money(row.total), share(row.total)]),
          totals: ['Total', '', String(valid.length), money(totals.net), money(totals.tax), money(totals.total), '100%'],
          empty: 'Sem compras recebidas no periodo',
        },
      },
      {
        title: 'IVA das compras por taxa',
        table: {
          columns: [{ label: 'Taxa', weight: 1 }, { label: 'Linhas', align: 'right' }, { label: 'Base', align: 'right' }, { label: 'IVA', align: 'right' }],
          rows: [...byRate.entries()]
            .sort((a, b) => Number(a[0]) - Number(b[0]))
            .map(([rate, row]) => [`${Number(rate)}%`, String(row.lines), money(row.net), money(row.tax)]),
          totals: ['Total', '', money(totals.net), money(totals.tax)],
          empty: 'Sem compras recebidas no periodo',
        },
        note: 'O IVA das compras e o indicado em cada linha da compra (IVA dedutivel, a confirmar com o contabilista).',
      },
      {
        title: 'Documentos',
        table: {
          columns: [
            { label: 'Data', weight: 0.9 },
            { label: 'Fornecedor', weight: 1.8 },
            { label: 'Documento', weight: 1.2 },
            { label: 'Vencimento', weight: 0.9 },
            { label: 'Base', align: 'right' },
            { label: 'IVA', align: 'right' },
            { label: 'Total', align: 'right' },
          ],
          rows: purchases.map((purchase) => [
            day(purchase.documentDate ?? purchase.receivedAt ?? purchase.orderedAt),
            purchase.supplier.name,
            `${purchase.supplierRef ?? `#${purchase.id}`}${purchase.status === PurchaseStatus.CANCELLED ? ' (anulada)' : purchase.status === PurchaseStatus.PARTIAL ? ' (parcial)' : ''}`,
            purchase.dueDate ? `${day(purchase.dueDate)}${purchase.status !== PurchaseStatus.CANCELLED && iso(purchase.dueDate) < today ? ' vencido' : ''}` : '-',
            money(net(purchase.items)),
            money(purchase.taxTotal),
            money(purchase.total),
          ]),
          empty: 'Sem compras no periodo',
        },
      },
      {
        title: 'Encomendas por receber',
        table: {
          columns: [{ label: 'Encomenda', weight: 1 }, { label: 'Data', weight: 0.9 }, { label: 'Fornecedor', weight: 2 }, { label: 'Estado' }, { label: 'Falta receber (s/ IVA)', align: 'right', weight: 1.2 }],
          rows: pending.map((purchase) => [
            `ENC ${purchase.orderedAt.getUTCFullYear()}/${purchase.id}`,
            localDay(purchase.orderedAt),
            purchase.supplier.name,
            purchase.status === PurchaseStatus.PARTIAL ? 'Recebida em parte' : 'Rascunho',
            money(missing(purchase)),
          ]),
          empty: 'Sem encomendas por receber',
        },
      },
    ];
  }

  private async roomsReport(range: Range, { hotel, money }: Context): Promise<ReportSection[]> {
    const [rooms, reservations, hotelRate] = [
      await this.prisma.room.findMany({ where: { hotelId: hotel.id }, include: { taxRate: { select: { name: true, rate: true } } }, orderBy: { number: 'asc' } }),
      await this.prisma.reservation.findMany({
        where: { hotelId: hotel.id, status: { in: SOLD_STATUSES }, checkIn: { lt: range.to }, checkOut: { gt: range.from } },
        select: { roomId: true, checkIn: true, checkOut: true, pricePerNight: true },
      }),
      hotel.accommodationTaxRateId ? await this.prisma.taxRate.findUnique({ where: { id: hotel.accommodationTaxRateId }, select: { name: true, rate: true } }) : null,
    ];
    const stats = new Map<number, { stays: number; nights: number; revenue: Prisma.Decimal }>();
    for (const reservation of reservations) {
      const start = reservation.checkIn > range.from ? reservation.checkIn : range.from;
      const end = reservation.checkOut < range.to ? reservation.checkOut : range.to;
      const nights = Math.max(0, nightsBetween(start, end));
      const row = stats.get(reservation.roomId) ?? { stays: 0, nights: 0, revenue: new Prisma.Decimal(0) };
      stats.set(reservation.roomId, { stays: row.stays + 1, nights: row.nights + nights, revenue: row.revenue.add(new Prisma.Decimal(reservation.pricePerNight).mul(nights)) });
    }
    const rateLabel = (rate: { name: string; rate: Prisma.Decimal } | null) => (rate ? `${rate.name} ${Number(rate.rate)}%` : '-');
    const byType = new Map<string, { rooms: number; stays: number; nights: number; revenue: Prisma.Decimal }>();
    let nights = 0;
    let revenue = new Prisma.Decimal(0);
    const rows = rooms.map((room) => {
      const row = stats.get(room.id) ?? { stays: 0, nights: 0, revenue: new Prisma.Decimal(0) };
      nights += row.nights;
      revenue = revenue.add(row.revenue);
      const type = byType.get(room.type) ?? { rooms: 0, stays: 0, nights: 0, revenue: new Prisma.Decimal(0) };
      byType.set(room.type, { rooms: type.rooms + 1, stays: type.stays + row.stays, nights: type.nights + row.nights, revenue: type.revenue.add(row.revenue) });
      return [
        room.number,
        room.type,
        money(room.pricePerNight),
        room.taxRate ? rateLabel(room.taxRate) : `${rateLabel(hotelRate)} (hotel)`,
        String(row.stays),
        String(row.nights),
        percent((row.nights / range.days) * 100),
        money(row.nights ? row.revenue.div(row.nights) : 0),
        money(row.revenue),
      ];
    });
    const available = rooms.length * range.days;
    return [
      {
        title: 'Resumo',
        kpis: [
          { label: 'Quartos', value: String(rooms.length) },
          { label: 'Noites vendidas', value: `${nights} de ${available}` },
          { label: 'Taxa de ocupacao', value: percent(available ? (nights / available) * 100 : 0) },
          { label: 'Receita de alojamento', value: money(revenue) },
          { label: 'ADR', value: money(nights ? revenue.div(nights) : 0) },
          { label: 'RevPAR', value: money(available ? revenue.div(available) : 0) },
        ],
      },
      {
        title: 'Por tipo de quarto',
        table: {
          columns: [
            { label: 'Tipo', weight: 1.8 },
            { label: 'Quartos', align: 'right', weight: 0.7 },
            { label: 'Estadias', align: 'right', weight: 0.8 },
            { label: 'Noites', align: 'right', weight: 0.8 },
            { label: 'Ocupacao', align: 'right', weight: 0.8 },
            { label: 'ADR', align: 'right' },
            { label: 'RevPAR', align: 'right' },
            { label: 'Receita', align: 'right' },
          ],
          rows: [...byType.entries()]
            .sort((a, b) => b[1].revenue.comparedTo(a[1].revenue))
            .map(([type, row]) => [
              type,
              String(row.rooms),
              String(row.stays),
              String(row.nights),
              percent((row.nights / (row.rooms * range.days)) * 100),
              money(row.nights ? row.revenue.div(row.nights) : 0),
              money(row.revenue.div(row.rooms * range.days)),
              money(row.revenue),
            ]),
          empty: 'Sem quartos',
        },
      },
      {
        title: 'Por quarto',
        table: {
          columns: [
            { label: 'Quarto', weight: 0.7 },
            { label: 'Tipo', weight: 1.4 },
            { label: 'Preco atual', align: 'right' },
            { label: 'IVA', weight: 1.3 },
            { label: 'Estadias', align: 'right', weight: 0.7 },
            { label: 'Noites', align: 'right', weight: 0.7 },
            { label: 'Ocupacao', align: 'right', weight: 0.8 },
            { label: 'ADR', align: 'right' },
            { label: 'Receita', align: 'right' },
          ],
          rows,
          totals: ['Total', '', '', '', String(reservations.length), String(nights), percent(available ? (nights / available) * 100 : 0), money(nights ? revenue.div(nights) : 0), money(revenue)],
          empty: 'Sem quartos',
        },
        note: 'Receita = noites do periodo ao preco de cada reserva (sem extras). Contam as reservas confirmadas, em casa e com saida.',
      },
    ];
  }

  private async margin(range: Range, { hotel, money }: Context): Promise<ReportSection[]> {
    const items = await this.prisma.orderItem.findMany({
      where: { voidedAt: null, order: { hotelId: hotel.id, status: OrderStatus.CLOSED, closedAt: { gte: range.start, lt: range.end } } },
      select: {
        productId: true,
        description: true,
        quantity: true,
        total: true,
        taxRateRef: { select: { rate: true } },
        product: {
          select: {
            cost: true,
            category: categoryWithParent,
            recipeItems: { select: { quantity: true, ingredient: { select: { cost: true } } } },
          },
        },
      },
    });
    const byProduct = new Map<number, { name: string; category: string; quantity: Prisma.Decimal; net: Prisma.Decimal; cost: Prisma.Decimal; noCost: boolean }>();
    for (const item of items) {
      const rate = item.taxRateRef ? new Prisma.Decimal(item.taxRateRef.rate) : new Prisma.Decimal(0);
      const net = new Prisma.Decimal(item.total).mul(100).div(rate.add(100));
      const unitCost = item.product.recipeItems.length
        ? item.product.recipeItems.reduce((sum, line) => sum.add(new Prisma.Decimal(line.quantity).mul(line.ingredient.cost)), new Prisma.Decimal(0))
        : new Prisma.Decimal(item.product.cost);
      const row = byProduct.get(item.productId) ?? {
        name: item.description,
        category: categoryName(item.product.category, 'Sem categoria'),
        quantity: new Prisma.Decimal(0),
        net: new Prisma.Decimal(0),
        cost: new Prisma.Decimal(0),
        noCost: false,
      };
      byProduct.set(item.productId, {
        ...row,
        quantity: row.quantity.add(item.quantity),
        net: row.net.add(net),
        cost: row.cost.add(unitCost.mul(item.quantity)),
        noCost: row.noCost || unitCost.isZero(),
      });
    }
    const byCategory = new Map<string, { net: Prisma.Decimal; cost: Prisma.Decimal }>();
    let net = new Prisma.Decimal(0);
    let cost = new Prisma.Decimal(0);
    for (const row of byProduct.values()) {
      net = net.add(row.net);
      cost = cost.add(row.cost);
      const category = byCategory.get(row.category) ?? { net: new Prisma.Decimal(0), cost: new Prisma.Decimal(0) };
      byCategory.set(row.category, { net: category.net.add(row.net), cost: category.cost.add(row.cost) });
    }
    const marginPct = (sales: Prisma.Decimal, spent: Prisma.Decimal) => (sales.isZero() ? '-' : percent(Number(sales.sub(spent).div(sales).mul(100))));
    const noCost = [...byProduct.values()].filter((row) => row.noCost).length;
    return [
      {
        title: 'Resumo',
        kpis: [
          { label: 'Vendas sem IVA', value: money(net) },
          { label: 'Custo', value: money(cost) },
          { label: 'Margem', value: money(net.sub(cost)) },
          { label: 'Margem %', value: marginPct(net, cost) },
          { label: 'Custo / vendas (food cost)', value: net.isZero() ? '-' : percent(Number(cost.div(net).mul(100))) },
          { label: 'Produtos sem custo', value: String(noCost) },
        ],
      },
      {
        title: 'Por categoria',
        table: {
          columns: [{ label: 'Categoria', weight: 2 }, { label: 'Vendas s/ IVA', align: 'right' }, { label: 'Custo', align: 'right' }, { label: 'Margem', align: 'right' }, { label: 'Margem %', align: 'right', weight: 0.8 }],
          rows: [...byCategory.entries()]
            .sort((a, b) => b[1].net.comparedTo(a[1].net))
            .map(([name, row]) => [name, money(row.net), money(row.cost), money(row.net.sub(row.cost)), marginPct(row.net, row.cost)]),
          totals: ['Total', money(net), money(cost), money(net.sub(cost)), marginPct(net, cost)],
          empty: 'Sem vendas no periodo',
        },
      },
      {
        title: 'Por produto',
        table: {
          columns: [
            { label: 'Produto', weight: 2.2 },
            { label: 'Categoria', weight: 1.3 },
            { label: 'Qtd.', align: 'right', weight: 0.7 },
            { label: 'Vendas s/ IVA', align: 'right' },
            { label: 'Custo', align: 'right' },
            { label: 'Margem', align: 'right' },
            { label: 'Margem %', align: 'right', weight: 0.8 },
          ],
          rows: [...byProduct.values()]
            .sort((a, b) => b.net.sub(b.cost).comparedTo(a.net.sub(a.cost)))
            .map((row) => [`${row.name}${row.noCost ? ' *' : ''}`, row.category, qty(row.quantity), money(row.net), money(row.cost), money(row.net.sub(row.cost)), marginPct(row.net, row.cost)]),
          empty: 'Sem vendas no periodo',
        },
        note: 'Custo = custo medio atual do produto ou, se tiver ficha tecnica, a soma do custo medio dos ingredientes. * = produto sem custo definido (margem sobrestimada).',
      },
    ];
  }

  private async stockMovements(range: Range, { hotel, money }: Context): Promise<ReportSection[]> {
    const movements = await this.prisma.stockMovement.findMany({
      where: { warehouse: { hotelId: hotel.id }, createdAt: { gte: range.start, lt: range.end } },
      select: { type: true, quantity: true, unitCost: true, warehouse: { select: { name: true } }, product: { select: { id: true, name: true, unit: true, cost: true } } },
    });
    const labels: Record<StockMovementType, string> = {
      PURCHASE: 'Compras',
      SALE: 'Vendas',
      ADJUSTMENT: 'Ajustes e inventarios',
      TRANSFER_IN: 'Transferencias (entrada)',
      TRANSFER_OUT: 'Transferencias (saida)',
      WASTE: 'Quebras',
      RETURN: 'Devolucoes a fornecedores',
      PURCHASE_VOID: 'Anulacao de compras',
    };
    const value = (movement: (typeof movements)[number]) => new Prisma.Decimal(movement.quantity).abs().mul(movement.unitCost ?? movement.product.cost);
    const byType = new Map<StockMovementType, { count: number; inValue: Prisma.Decimal; outValue: Prisma.Decimal }>();
    const byWarehouse = new Map<string, { inValue: Prisma.Decimal; outValue: Prisma.Decimal; count: number }>();
    const byProduct = new Map<number, { name: string; unit: string; input: Prisma.Decimal; output: Prisma.Decimal; outValue: Prisma.Decimal }>();
    let inValue = new Prisma.Decimal(0);
    let outValue = new Prisma.Decimal(0);
    for (const movement of movements) {
      const amount = value(movement);
      const entering = new Prisma.Decimal(movement.quantity).greaterThan(0);
      if (entering) inValue = inValue.add(amount);
      else outValue = outValue.add(amount);
      const type = byType.get(movement.type) ?? { count: 0, inValue: new Prisma.Decimal(0), outValue: new Prisma.Decimal(0) };
      byType.set(movement.type, { count: type.count + 1, inValue: entering ? type.inValue.add(amount) : type.inValue, outValue: entering ? type.outValue : type.outValue.add(amount) });
      const warehouse = byWarehouse.get(movement.warehouse.name) ?? { inValue: new Prisma.Decimal(0), outValue: new Prisma.Decimal(0), count: 0 };
      byWarehouse.set(movement.warehouse.name, { count: warehouse.count + 1, inValue: entering ? warehouse.inValue.add(amount) : warehouse.inValue, outValue: entering ? warehouse.outValue : warehouse.outValue.add(amount) });
      const product = byProduct.get(movement.product.id) ?? { name: movement.product.name, unit: movement.product.unit, input: new Prisma.Decimal(0), output: new Prisma.Decimal(0), outValue: new Prisma.Decimal(0) };
      const quantity = new Prisma.Decimal(movement.quantity);
      byProduct.set(movement.product.id, {
        ...product,
        input: entering ? product.input.add(quantity) : product.input,
        output: entering ? product.output : product.output.add(quantity.abs()),
        outValue: entering ? product.outValue : product.outValue.add(amount),
      });
    }
    return [
      {
        title: 'Resumo',
        kpis: [
          { label: 'Movimentos', value: String(movements.length) },
          { label: 'Valor das entradas', value: money(inValue) },
          { label: 'Valor das saidas', value: money(outValue) },
          { label: 'Variacao', value: money(inValue.sub(outValue)) },
        ],
      },
      {
        title: 'Por tipo de movimento',
        table: {
          columns: [{ label: 'Tipo', weight: 2 }, { label: 'Movimentos', align: 'right' }, { label: 'Entradas', align: 'right' }, { label: 'Saidas', align: 'right' }],
          rows: [...byType.entries()].map(([type, row]) => [labels[type], String(row.count), money(row.inValue), money(row.outValue)]),
          totals: ['Total', String(movements.length), money(inValue), money(outValue)],
          empty: 'Sem movimentos no periodo',
        },
      },
      {
        title: 'Por armazem',
        table: {
          columns: [{ label: 'Armazem', weight: 2 }, { label: 'Movimentos', align: 'right' }, { label: 'Entradas', align: 'right' }, { label: 'Saidas', align: 'right' }],
          rows: [...byWarehouse.entries()].map(([name, row]) => [name, String(row.count), money(row.inValue), money(row.outValue)]),
          empty: 'Sem movimentos no periodo',
        },
      },
      {
        title: 'Por produto',
        table: {
          columns: [{ label: 'Produto', weight: 2.2 }, { label: 'Unid.', weight: 0.5 }, { label: 'Entradas', align: 'right' }, { label: 'Saidas', align: 'right' }, { label: 'Valor das saidas', align: 'right' }],
          rows: [...byProduct.values()]
            .sort((a, b) => b.outValue.comparedTo(a.outValue))
            .map((row) => [row.name, row.unit, qty(row.input), qty(row.output), money(row.outValue)]),
          empty: 'Sem movimentos no periodo',
        },
        note: 'Valores ao custo de cada movimento (custo medio na data). As transferencias aparecem como saida num armazem e entrada no outro.',
      },
    ];
  }

  private async guestStats(range: Range, { hotel, money }: Context): Promise<ReportSection[]> {
    const reservations = await this.prisma.reservation.findMany({
      where: { hotelId: hotel.id, status: { in: SOLD_STATUSES }, checkIn: { lt: range.to }, checkOut: { gt: range.from } },
      select: { guestId: true, checkIn: true, checkOut: true, adults: true, children: true, source: true, totalAmount: true, guest: { select: { nationality: true } } },
    });
    const guestIds = [...new Set(reservations.map((reservation) => reservation.guestId))];
    const history = guestIds.length
      ? await this.prisma.reservation.groupBy({ by: ['guestId'], where: { guestId: { in: guestIds }, status: { in: SOLD_STATUSES } }, _count: { _all: true } })
      : [];
    const repeat = history.filter((row) => row._count._all > 1).length;
    const byNationality = new Map<string, { stays: number; nights: number; people: number }>();
    const bySource = new Map<ReservationSource, { stays: number; nights: number; revenue: Prisma.Decimal }>();
    let nights = 0;
    let people = 0;
    for (const reservation of reservations) {
      const length = nightsBetween(reservation.checkIn, reservation.checkOut);
      const persons = reservation.adults + reservation.children;
      nights += length;
      people += persons;
      const nationality = reservation.guest.nationality?.trim() || 'Sem nacionalidade';
      const row = byNationality.get(nationality) ?? { stays: 0, nights: 0, people: 0 };
      byNationality.set(nationality, { stays: row.stays + 1, nights: row.nights + length, people: row.people + persons });
      const source = bySource.get(reservation.source) ?? { stays: 0, nights: 0, revenue: new Prisma.Decimal(0) };
      bySource.set(reservation.source, { stays: source.stays + 1, nights: source.nights + length, revenue: source.revenue.add(reservation.totalAmount) });
    }
    const stays = reservations.length;
    const average = (value: number) => (stays ? (value / stays).toLocaleString('pt-PT', { maximumFractionDigits: 1 }) : '0');
    return [
      {
        title: 'Resumo',
        kpis: [
          { label: 'Estadias', value: String(stays) },
          { label: 'Hospedes diferentes', value: String(guestIds.length) },
          { label: 'Hospedes repetentes', value: String(repeat) },
          { label: 'Estadia media (noites)', value: average(nights) },
          { label: 'Pessoas por quarto', value: average(people) },
          { label: 'Nacionalidades', value: String(byNationality.size) },
        ],
      },
      {
        title: 'Por nacionalidade',
        table: {
          columns: [{ label: 'Nacionalidade', weight: 2 }, { label: 'Estadias', align: 'right' }, { label: 'Pessoas', align: 'right' }, { label: 'Noites', align: 'right' }, { label: 'Peso', align: 'right' }],
          rows: [...byNationality.entries()]
            .sort((a, b) => b[1].stays - a[1].stays)
            .map(([name, row]) => [name, String(row.stays), String(row.people), String(row.nights), percent(stays ? (row.stays / stays) * 100 : 0)]),
          totals: ['Total', String(stays), String(people), String(nights), '100%'],
          empty: 'Sem estadias no periodo',
        },
      },
      {
        title: 'Por origem da reserva',
        table: {
          columns: [{ label: 'Origem', weight: 2 }, { label: 'Estadias', align: 'right' }, { label: 'Noites', align: 'right' }, { label: 'Estadia media', align: 'right' }, { label: 'Valor das reservas', align: 'right' }],
          rows: [...bySource.entries()]
            .sort((a, b) => b[1].stays - a[1].stays)
            .map(([source, row]) => [SOURCE_LABELS[source], String(row.stays), String(row.nights), (row.nights / row.stays).toLocaleString('pt-PT', { maximumFractionDigits: 1 }), money(row.revenue)]),
          empty: 'Sem estadias no periodo',
        },
        note: 'Contam as reservas confirmadas, em casa e com saida que tem pelo menos uma noite no periodo. Repetente = hospede com mais de uma estadia no hotel.',
      },
    ];
  }

  private async expenses(range: Range, { hotel, money }: Context): Promise<ReportSection[]> {
    const expenses = await this.prisma.expense.findMany({
      where: { hotelId: hotel.id, date: { gte: range.from, lt: range.to } },
      include: { category: { select: { name: true } }, paymentType: { select: { name: true } }, supplier: { select: { name: true } }, createdBy: { select: { name: true } } },
      orderBy: [{ date: 'asc' }, { id: 'asc' }],
    });
    const valid = expenses.filter((expense) => expense.status === 'CONFIRMED');
    const voided = expenses.filter((expense) => expense.status === 'VOIDED');
    const total = sumMoney(valid.map((expense) => expense.amount));
    const group = (key: (expense: (typeof valid)[number]) => string) => {
      const map = new Map<string, { count: number; total: Prisma.Decimal }>();
      for (const expense of valid) {
        const row = map.get(key(expense)) ?? { count: 0, total: new Prisma.Decimal(0) };
        map.set(key(expense), { count: row.count + 1, total: row.total.add(expense.amount) });
      }
      return [...map.entries()].sort((a, b) => b[1].total.comparedTo(a[1].total));
    };
    const share = (value: Prisma.Decimal) => percent(total.isZero() ? 0 : Number(value.div(total).mul(100)));
    return [
      {
        title: 'Resumo',
        kpis: [
          { label: 'Total de despesas', value: money(total) },
          { label: 'Despesas', value: String(valid.length) },
          { label: 'Pagas pelo caixa', value: money(sumMoney(valid.filter((expense) => expense.cashMovementId).map((expense) => expense.amount))) },
          { label: 'Anuladas', value: `${voided.length} (${money(sumMoney(voided.map((expense) => expense.amount)))})` },
        ],
      },
      {
        title: 'Por categoria',
        table: {
          columns: [{ label: 'Categoria', weight: 2 }, { label: 'Despesas', align: 'right' }, { label: 'Total', align: 'right' }, { label: 'Peso', align: 'right', weight: 0.7 }],
          rows: group((expense) => expense.category.name).map(([name, row]) => [name, String(row.count), money(row.total), share(row.total)]),
          totals: ['Total', String(valid.length), money(total), '100%'],
          empty: 'Sem despesas no periodo',
        },
      },
      {
        title: 'Por forma de pagamento',
        table: {
          columns: [{ label: 'Forma de pagamento', weight: 2 }, { label: 'Despesas', align: 'right' }, { label: 'Total', align: 'right' }],
          rows: group((expense) => expense.paymentType?.name ?? 'Nao indicada').map(([name, row]) => [name, String(row.count), money(row.total)]),
          empty: 'Sem despesas no periodo',
        },
      },
      {
        title: 'Despesas',
        table: {
          columns: [{ label: 'Data', weight: 0.8 }, { label: 'Categoria', weight: 1.1 }, { label: 'Descricao', weight: 2 }, { label: 'Fornecedor', weight: 1.2 }, { label: 'Documento', weight: 0.9 }, { label: 'Valor', align: 'right' }],
          rows: expenses.map((expense) => [
            day(expense.date),
            expense.category.name,
            `${expense.description}${expense.status === 'VOIDED' ? ` (anulada: ${expense.voidReason ?? ''})` : ''}`,
            expense.supplier?.name ?? '-',
            expense.documentRef ?? '-',
            money(expense.amount),
          ]),
          empty: 'Sem despesas no periodo',
        },
      },
    ];
  }

  private async eventCards(range: Range, { hotel, money }: Context): Promise<ReportSection[]> {
    const labels: Record<string, string> = {
      LOAD: 'Carregamento',
      TOPUP: 'Recarga',
      PAYMENT: 'Consumo',
      REFUND: 'Devolucao ao cartao',
      DISCHARGE: 'Descarga',
      TRANSFER_OUT: 'Transferencia (saida)',
      TRANSFER_IN: 'Transferencia (entrada)',
      GUEST_CHANGE: 'Mudanca de titular',
    };
    const [movements, cards] = [
      await this.prisma.eventCardMovement.findMany({
        where: { card: { hotelId: hotel.id }, createdAt: { gte: range.start, lt: range.end } },
        include: { card: { select: { number: true } }, createdBy: { select: { name: true } }, loadPayment: { select: { paymentType: { select: { name: true } }, method: true } } },
        orderBy: { id: 'asc' },
      }),
      await this.prisma.eventCard.findMany({ where: { hotelId: hotel.id }, include: { guest: { select: { firstName: true, lastName: true } } }, orderBy: { number: 'asc' } }),
    ];
    const sum = (types: string[]) => sumMoney(movements.filter((movement) => types.includes(movement.type)).map((movement) => movement.amount));
    const loaded = sum(['LOAD', 'TOPUP']);
    const consumed = sum(['PAYMENT']).neg();
    const refunded = sum(['REFUND']);
    const discharged = sum(['DISCHARGE']).neg();
    const circulation = sumMoney(cards.map((card) => card.balance));
    const byType = new Map<string, { count: number; total: Prisma.Decimal }>();
    const byOperator = new Map<string, { count: number; total: Prisma.Decimal }>();
    for (const movement of movements.filter((entry) => entry.type === 'LOAD' || entry.type === 'TOPUP')) {
      const type = movement.loadPayment?.paymentType?.name ?? movement.loadPayment?.method ?? '-';
      const row = byType.get(type) ?? { count: 0, total: new Prisma.Decimal(0) };
      byType.set(type, { count: row.count + 1, total: row.total.add(movement.amount) });
      const operator = movement.createdBy?.name ?? '-';
      const op = byOperator.get(operator) ?? { count: 0, total: new Prisma.Decimal(0) };
      byOperator.set(operator, { count: op.count + 1, total: op.total.add(movement.amount) });
    }
    return [
      {
        title: 'Resumo',
        kpis: [
          { label: 'Carregado e recarregado', value: money(loaded) },
          { label: 'Consumido', value: money(consumed) },
          { label: 'Devolvido aos cartoes', value: money(refunded) },
          { label: 'Descarregado', value: money(discharged) },
          { label: 'Saldo em circulacao (hoje)', value: money(circulation) },
          { label: 'Cartoes ativos', value: String(cards.filter((card) => card.active).length) },
        ],
      },
      {
        title: 'Dinheiro recebido por tipo de pagamento',
        table: {
          columns: [{ label: 'Tipo', weight: 2 }, { label: 'Operacoes', align: 'right' }, { label: 'Valor', align: 'right' }],
          rows: [...byType.entries()].map(([name, row]) => [name, String(row.count), money(row.total)]),
          totals: ['Total', String([...byType.values()].reduce((total, row) => total + row.count, 0)), money(loaded)],
          empty: 'Sem carregamentos no periodo',
        },
      },
      {
        title: 'Por operador',
        table: {
          columns: [{ label: 'Operador', weight: 2 }, { label: 'Operacoes', align: 'right' }, { label: 'Valor', align: 'right' }],
          rows: [...byOperator.entries()].map(([name, row]) => [name, String(row.count), money(row.total)]),
          empty: 'Sem carregamentos no periodo',
        },
      },
      {
        title: 'Movimentos',
        table: {
          columns: [{ label: 'Data', weight: 1.1 }, { label: 'Cartao', weight: 0.9 }, { label: 'Operacao', weight: 1.2 }, { label: 'Valor', align: 'right' }, { label: 'Saldo', align: 'right' }, { label: 'Operador', weight: 1.2 }],
          rows: movements.map((movement) => [localParts(movement.createdAt).dateTime.replace('T', ' ').slice(0, 16), movement.card.number, labels[movement.type], money(movement.amount), money(movement.balanceAfter), movement.createdBy?.name ?? '-']),
          empty: 'Sem movimentos no periodo',
        },
      },
      {
        title: 'Saldos por cartao',
        table: {
          columns: [{ label: 'Cartao', weight: 1 }, { label: 'Titular', weight: 2 }, { label: 'Estado', weight: 0.8 }, { label: 'Saldo', align: 'right' }],
          rows: cards.filter((card) => !card.balance.isZero()).map((card) => [card.number, card.guest ? `${card.guest.firstName} ${card.guest.lastName}` : (card.holder ?? '-'), card.active ? 'Ativo' : 'Bloqueado', money(card.balance)]),
          totals: ['Total', '', '', money(circulation)],
          empty: 'Nenhum cartao com saldo',
        },
        note: 'O saldo em circulacao e o dinheiro ja recebido e ainda por consumir (o hotel deve-o aos clientes).',
      },
    ];
  }

  private async hr(range: Range, { hotel, money }: Context): Promise<ReportSection[]> {
    const months: { year: number; month: number }[] = [];
    for (let cursor = new Date(Date.UTC(range.from.getUTCFullYear(), range.from.getUTCMonth(), 1)); cursor < range.to; cursor = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 1))) {
      months.push({ year: cursor.getUTCFullYear(), month: cursor.getUTCMonth() + 1 });
    }
    const runs = await this.prisma.payrollRun.findMany({
      where: { hotelId: hotel.id, OR: months.map((month) => ({ year: month.year, month: month.month })) },
      include: { payslips: { orderBy: { fullName: 'asc' } } },
      orderBy: [{ year: 'asc' }, { month: 'asc' }],
    });
    const [employees, entries] = [
      await this.prisma.employee.count({ where: { hotelId: hotel.id, active: true } }),
      await this.prisma.timeEntry.findMany({
        where: { hotelId: hotel.id, clockIn: { gte: range.start, lt: range.end } },
        select: { clockIn: true, clockOut: true, employee: { select: { fullName: true, jobTitle: true } } },
      }),
    ];
    const payslips = runs.flatMap((run) => run.payslips.map((payslip) => ({ run, payslip })));
    const sum = (pick: (payslip: (typeof payslips)[number]['payslip']) => Prisma.Decimal) => sumMoney(payslips.map((row) => pick(row.payslip)));
    const gross = sum((payslip) => payslip.grossPay);
    const net = sum((payslip) => payslip.netPay);
    const employerSs = sum((payslip) => payslip.employerSs);
    const byEmployee = new Map<string, { job: string; days: Set<string>; hours: number; open: number }>();
    for (const entry of entries) {
      const row = byEmployee.get(entry.employee.fullName) ?? { job: entry.employee.jobTitle, days: new Set<string>(), hours: 0, open: 0 };
      row.days.add(localParts(entry.clockIn).date);
      if (entry.clockOut) row.hours += (entry.clockOut.getTime() - entry.clockIn.getTime()) / 3_600_000;
      else row.open += 1;
      byEmployee.set(entry.employee.fullName, row);
    }
    const hours = (value: number) => value.toLocaleString('pt-PT', { maximumFractionDigits: 1 });
    const totalHours = [...byEmployee.values()].reduce((total, row) => total + row.hours, 0);
    return [
      {
        title: 'Resumo',
        kpis: [
          { label: 'Funcionarios ativos', value: String(employees) },
          { label: 'Meses processados', value: `${runs.length} de ${months.length}` },
          { label: 'Total bruto', value: money(gross) },
          { label: 'Total liquido', value: money(net) },
          { label: 'Seguranca social da empresa', value: money(employerSs) },
          { label: 'Custo total da empresa', value: money(gross.add(employerSs)) },
          { label: 'Horas no ponto', value: hours(totalHours) },
        ],
      },
      {
        title: 'Mapa de salarios',
        table: {
          columns: [
            { label: 'Mes', weight: 0.7 },
            { label: 'Funcionario', weight: 1.8 },
            { label: 'Horas', align: 'right', weight: 0.6 },
            { label: 'Bruto', align: 'right' },
            { label: 'SS trab.', align: 'right' },
            { label: 'IRS', align: 'right' },
            { label: 'Outros desc.', align: 'right' },
            { label: 'Liquido', align: 'right' },
            { label: 'SS empresa', align: 'right' },
            { label: 'Custo', align: 'right' },
          ],
          rows: payslips.map(({ run, payslip }) => [
            `${String(run.month).padStart(2, '0')}/${run.year}${run.status === 'CLOSED' ? '' : ' *'}`,
            payslip.fullName,
            hours(Number(payslip.workedHours)),
            money(payslip.grossPay),
            money(payslip.employeeSs),
            money(payslip.irsWithholding),
            money(payslip.otherDeductions.add(payslip.absenceDeduction)),
            money(payslip.netPay),
            money(payslip.employerSs),
            money(payslip.grossPay.add(payslip.employerSs)),
          ]),
          totals: ['Total', '', '', money(gross), money(sum((p) => p.employeeSs)), money(sum((p) => p.irsWithholding)), money(sum((p) => p.otherDeductions.add(p.absenceDeduction))), money(net), money(employerSs), money(gross.add(employerSs))],
          empty: 'Sem salarios processados nos meses do periodo',
        },
        note: 'Meses do periodo que tem processamento de salarios. * = mes ainda nao fechado.',
      },
      {
        title: 'Ponto por funcionario',
        table: {
          columns: [{ label: 'Funcionario', weight: 2 }, { label: 'Funcao', weight: 1.4 }, { label: 'Dias', align: 'right', weight: 0.6 }, { label: 'Horas', align: 'right', weight: 0.7 }, { label: 'Media/dia', align: 'right', weight: 0.8 }, { label: 'Sem saida', align: 'right', weight: 0.8 }],
          rows: [...byEmployee.entries()]
            .sort((a, b) => a[0].localeCompare(b[0]))
            .map(([name, row]) => [name, row.job, String(row.days.size), hours(row.hours), hours(row.days.size ? row.hours / row.days.size : 0), String(row.open)]),
          totals: ['Total', '', '', hours(totalHours), '', String([...byEmployee.values()].reduce((total, row) => total + row.open, 0))],
          empty: 'Sem registos de ponto no periodo',
        },
      },
    ];
  }

  private async staff(range: Range, { hotel, money }: Context): Promise<ReportSection[]> {
    const orders = await this.prisma.order.findMany({
      where: { hotelId: hotel.id, status: OrderStatus.CLOSED, closedAt: { gte: range.start, lt: range.end } },
      include: { openedBy: { select: { name: true } }, items: { select: { quantity: true, total: true, voidedAt: true } } },
    });
    const byStaff = new Map<string, { orders: number; quantity: Prisma.Decimal; total: Prisma.Decimal; voided: number; voidedTotal: Prisma.Decimal }>();
    const byHour = new Map<string, { orders: number; total: Prisma.Decimal }>();
    let total = new Prisma.Decimal(0);
    for (const order of orders) {
      const sold = order.items.filter((item) => !item.voidedAt);
      const voided = order.items.filter((item) => item.voidedAt);
      const orderTotal = sumMoney(sold.map((item) => item.total));
      total = total.add(orderTotal);
      const name = order.openedBy?.name ?? 'Sem utilizador';
      const current = byStaff.get(name) ?? { orders: 0, quantity: new Prisma.Decimal(0), total: new Prisma.Decimal(0), voided: 0, voidedTotal: new Prisma.Decimal(0) };
      byStaff.set(name, {
        orders: current.orders + 1,
        quantity: sold.reduce((sum, item) => sum.add(item.quantity), current.quantity),
        total: current.total.add(orderTotal),
        voided: current.voided + voided.length,
        voidedTotal: current.voidedTotal.add(sumMoney(voided.map((item) => item.total))),
      });
      const hour = localParts(order.closedAt!).dateTime.slice(11, 13);
      const slot = byHour.get(hour) ?? { orders: 0, total: new Prisma.Decimal(0) };
      byHour.set(hour, { orders: slot.orders + 1, total: slot.total.add(orderTotal) });
    }
    const share = (value: Prisma.Decimal) => percent(total.isZero() ? 0 : Number(value.div(total).mul(100)));
    const busiest = [...byHour.entries()].sort((a, b) => b[1].total.comparedTo(a[1].total))[0];
    const hourLabel = (hour: string) => `${hour}h-${String((Number(hour) + 1) % 24).padStart(2, '0')}h`;
    return [
      {
        title: 'Resumo',
        kpis: [
          { label: 'Vendas', value: money(total) },
          { label: 'Contas fechadas', value: String(orders.length) },
          { label: 'Ticket medio', value: money(orders.length ? total.div(orders.length) : 0) },
          { label: 'Hora com mais vendas', value: busiest ? hourLabel(busiest[0]) : '-' },
        ],
      },
      {
        title: 'Por empregado',
        table: {
          columns: [
            { label: 'Empregado', weight: 2 },
            { label: 'Contas', align: 'right', weight: 0.8 },
            { label: 'Artigos', align: 'right', weight: 0.8 },
            { label: 'Ticket medio', align: 'right' },
            { label: 'Anulados', align: 'right', weight: 0.8 },
            { label: 'Valor anulado', align: 'right' },
            { label: 'Total', align: 'right' },
            { label: 'Peso', align: 'right', weight: 0.7 },
          ],
          rows: [...byStaff.entries()]
            .sort((a, b) => b[1].total.comparedTo(a[1].total))
            .map(([name, row]) => [name, String(row.orders), qty(row.quantity), money(row.orders ? row.total.div(row.orders) : 0), String(row.voided), money(row.voidedTotal), money(row.total), share(row.total)]),
          totals: ['Total', String(orders.length), '', money(orders.length ? total.div(orders.length) : 0), '', '', money(total), '100%'],
          empty: 'Sem vendas no periodo',
        },
        note: 'Cada conta conta para quem a abriu. Anulados sao os artigos anulados depois de enviados para preparacao, nas contas desse empregado.',
      },
      {
        title: 'Por hora',
        table: {
          columns: [{ label: 'Hora', weight: 1.4 }, { label: 'Contas', align: 'right' }, { label: 'Ticket medio', align: 'right' }, { label: 'Total', align: 'right' }, { label: 'Peso', align: 'right' }],
          rows: [...byHour.entries()]
            .sort((a, b) => a[0].localeCompare(b[0]))
            .map(([hour, row]) => [hourLabel(hour), String(row.orders), money(row.orders ? row.total.div(row.orders) : 0), money(row.total), share(row.total)]),
          totals: ['Total', String(orders.length), money(orders.length ? total.div(orders.length) : 0), money(total), '100%'],
          empty: 'Sem vendas no periodo',
        },
        note: 'Hora a que cada conta foi fechada.',
      },
    ];
  }

  private async balances({ hotel, money }: Context): Promise<ReportSection[]> {
    const today = todayUtc();
    const reservations = await this.prisma.reservation.findMany({
      where: { hotelId: hotel.id, status: ReservationStatus.CHECKED_IN },
      include: { guest: { select: { firstName: true, lastName: true } }, room: { select: { number: true } } },
      orderBy: [{ checkOut: 'asc' }, { id: 'asc' }],
    });
    const ids = reservations.map((reservation) => reservation.id);
    const [charges, payments] = ids.length
      ? await Promise.all([
          this.prisma.charge.groupBy({ by: ['reservationId'], where: { reservationId: { in: ids }, ...ON_GUEST_ACCOUNT }, _sum: { total: true } }),
          this.prisma.payment.groupBy({ by: ['reservationId'], where: { reservationId: { in: ids } }, _sum: { amount: true } }),
        ])
      : [[], []];
    const chargesOf = new Map(charges.map((row) => [row.reservationId, toMoney(row._sum.total ?? 0)]));
    const paymentsOf = new Map(payments.map((row) => [row.reservationId, toMoney(row._sum.amount ?? 0)]));
    const rows = reservations.map((reservation) => {
      const consumed = chargesOf.get(reservation.id) ?? new Prisma.Decimal(0);
      const paid = paymentsOf.get(reservation.id) ?? new Prisma.Decimal(0);
      return { reservation, consumed, paid, balance: consumed.sub(paid), leaving: iso(reservation.checkOut) <= iso(today) };
    });
    const debt = sumMoney(rows.filter((row) => row.balance.greaterThan(0)).map((row) => row.balance));
    const leavingWithDebt = rows.filter((row) => row.leaving && row.balance.greaterThan(0));
    return [
      {
        title: 'Resumo',
        kpis: [
          { label: 'Quartos ocupados', value: String(rows.length) },
          { label: 'Consumos', value: money(sumMoney(rows.map((row) => row.consumed))) },
          { label: 'Pago', value: money(sumMoney(rows.map((row) => row.paid))) },
          { label: 'Saldo em divida', value: money(debt) },
          { label: 'Saidas hoje com saldo', value: String(leavingWithDebt.length) },
        ],
      },
      {
        title: 'Hospedes em casa',
        table: {
          columns: [
            { label: 'Quarto', weight: 0.7 },
            { label: 'Hospede', weight: 2 },
            { label: 'Reserva', weight: 1.1 },
            { label: 'Entrada', weight: 0.9 },
            { label: 'Saida', weight: 1.1 },
            { label: 'Consumos', align: 'right' },
            { label: 'Pago', align: 'right' },
            { label: 'Saldo', align: 'right', weight: 1.1 },
          ],
          rows: rows.map(({ reservation, consumed, paid, balance, leaving }) => [
            reservation.room.number,
            `${reservation.guest.firstName} ${reservation.guest.lastName}`,
            reservation.code,
            day(reservation.checkIn),
            `${day(reservation.checkOut)}${leaving ? ' (hoje)' : ''}`,
            money(consumed),
            money(paid),
            money(balance),
          ]),
          totals: ['Total', `${rows.length} quartos`, '', '', '', money(sumMoney(rows.map((row) => row.consumed))), money(sumMoney(rows.map((row) => row.paid))), money(sumMoney(rows.map((row) => row.balance)))],
          empty: 'Nao ha hospedes em casa',
        },
        note: 'Consumos lancados na conta do quarto, sem os que ja passaram a fatura em conta corrente. Saldo negativo = valor pago a mais (a devolver ou a usar na estadia).',
      },
    ];
  }

  private async daily(date: Date, { hotel, money }: Context): Promise<ReportSection[]> {
    const next = addDays(date, 1);
    const window = { gte: localDayStart(date), lt: localDayStart(next) };
    const [rooms, staying, arrivals, departures, charges, payments, invoices, sessions] = await Promise.all([
      this.prisma.room.count({ where: { hotelId: hotel.id } }),
      this.prisma.reservation.count({ where: { hotelId: hotel.id, status: { in: SOLD_STATUSES }, checkIn: { lte: date }, checkOut: { gt: date } } }),
      this.prisma.reservation.findMany({
        where: { hotelId: hotel.id, checkIn: date, status: { notIn: [ReservationStatus.CANCELLED] } },
        include: { guest: true, room: true },
        orderBy: { room: { number: 'asc' } },
      }),
      this.prisma.reservation.findMany({
        where: { hotelId: hotel.id, checkOut: date, status: { notIn: [ReservationStatus.CANCELLED, ReservationStatus.NO_SHOW] } },
        include: { guest: true, room: true },
        orderBy: { room: { number: 'asc' } },
      }),
      this.prisma.charge.groupBy({ by: ['type'], where: { hotelId: hotel.id, createdAt: window }, _sum: { total: true }, _count: { _all: true } }),
      this.prisma.payment.findMany({ where: { hotelId: hotel.id, createdAt: window }, include: { paymentType: { select: { name: true } } } }),
      this.prisma.invoice.groupBy({ by: ['type'], where: { hotelId: hotel.id, issuedAt: window }, _sum: { grossTotal: true }, _count: { _all: true } }),
      this.prisma.cashSession.findMany({
        where: { register: { hotelId: hotel.id }, OR: [{ openedAt: window }, { closedAt: window }] },
        include: { register: true, openedBy: { select: { name: true } } },
        orderBy: { openedAt: 'asc' },
      }),
    ]);
    const revenue = sumMoney(charges.map((row) => row._sum.total ?? 0));
    const received = sumMoney(payments.map((payment) => payment.amount));
    const byType = this.groupPayments(payments);
    const stayRows = (list: typeof arrivals) =>
      list.map((reservation) => [
        reservation.room.number,
        `${reservation.guest.firstName} ${reservation.guest.lastName}`,
        reservation.code,
        String(nightsBetween(reservation.checkIn, reservation.checkOut)),
        STATUS_LABELS[reservation.status],
      ]);
    const stayColumns = [
      { label: 'Quarto', weight: 0.8 },
      { label: 'Hospede', weight: 2.4 },
      { label: 'Reserva', weight: 1.3 },
      { label: 'Noites', align: 'right' as const, weight: 0.7 },
      { label: 'Estado', weight: 1.1 },
    ];
    return [
      {
        title: 'Indicadores do dia',
        kpis: [
          { label: 'Ocupacao', value: rooms ? percent((staying / rooms) * 100) : '0%' },
          { label: 'Quartos ocupados', value: `${staying} de ${rooms}` },
          { label: 'Chegadas', value: String(arrivals.length) },
          { label: 'Saidas', value: String(departures.length) },
          { label: 'Receita lancada', value: money(revenue) },
          { label: 'Recebido', value: money(received) },
          { label: 'Documentos emitidos', value: String(invoices.reduce((sum, row) => sum + row._count._all, 0)) },
          { label: 'Sessoes de caixa', value: String(sessions.length) },
        ],
      },
      { title: 'Chegadas', table: { columns: stayColumns, rows: stayRows(arrivals), empty: 'Sem chegadas neste dia' } },
      { title: 'Saidas', table: { columns: stayColumns, rows: stayRows(departures), empty: 'Sem saidas neste dia' } },
      {
        title: 'Receita lancada por area',
        table: {
          columns: [{ label: 'Area', weight: 2 }, { label: 'Lancamentos', align: 'right', weight: 1 }, { label: 'Total', align: 'right', weight: 1.3 }],
          rows: charges.map((row) => [CHARGE_LABELS[row.type], String(row._count._all), money(row._sum.total ?? 0)]),
          totals: ['Total', String(charges.reduce((sum, row) => sum + row._count._all, 0)), money(revenue)],
          empty: 'Sem lancamentos',
        },
      },
      {
        title: 'Recebimentos por tipo de pagamento',
        table: {
          columns: [{ label: 'Tipo de pagamento', weight: 2 }, { label: 'N.o', align: 'right', weight: 0.8 }, { label: 'Total', align: 'right', weight: 1.3 }],
          rows: byType.map((row) => [row.name, String(row.count), money(row.total)]),
          totals: ['Total', String(payments.length), money(received)],
          empty: 'Sem recebimentos',
        },
      },
      {
        title: 'Documentos emitidos',
        table: {
          columns: [{ label: 'Documento', weight: 2 }, { label: 'N.o', align: 'right', weight: 0.8 }, { label: 'Total', align: 'right', weight: 1.3 }],
          rows: invoices.map((row) => [DOC_LABELS[row.type], String(row._count._all), money(row._sum.grossTotal ?? 0)]),
          empty: 'Sem documentos',
        },
      },
      {
        title: 'Caixa',
        table: {
          columns: [
            { label: 'Caixa', weight: 1.4 },
            { label: 'Abertura', weight: 1.4 },
            { label: 'Fecho', weight: 1.4 },
            { label: 'Operador', weight: 1.4 },
            { label: 'Contado', align: 'right', weight: 1.1 },
            { label: 'Diferenca', align: 'right', weight: 1.1 },
          ],
          rows: sessions.map((session) => [
            session.register.name,
            Ticket.when(session.openedAt),
            session.closedAt ? Ticket.when(session.closedAt) : 'aberta',
            session.openedBy?.name ?? '-',
            session.countedAmount ? money(session.countedAmount) : '-',
            session.difference ? money(session.difference) : '-',
          ]),
          empty: 'Sem movimento de caixa',
        },
      },
    ];
  }

  private async guests(date: Date, { hotel }: Context): Promise<ReportSection[]> {
    const reservations = await this.prisma.reservation.findMany({
      where: {
        hotelId: hotel.id,
        status: { in: [ReservationStatus.CHECKED_IN, ReservationStatus.CHECKED_OUT] },
        checkIn: { lte: date },
        checkOut: { gt: date },
      },
      include: { guest: true, room: true, companions: { orderBy: { id: 'asc' } } },
      orderBy: { room: { number: 'asc' } },
    });
    const people = reservations.reduce((sum, reservation) => sum + reservation.adults + reservation.children, 0);
    const documentOf = (person: { documentType: string | null; documentNumber: string | null }) =>
      [person.documentType, person.documentNumber].filter(Boolean).join(' ') || '-';
    const rows = reservations.flatMap((reservation) => [
      [
        reservation.room.number,
        `${reservation.guest.firstName} ${reservation.guest.lastName}`,
        reservation.guest.nationality ?? '-',
        documentOf(reservation.guest),
        day(reservation.checkIn),
        day(reservation.checkOut),
        String(reservation.adults + reservation.children),
      ],
      ...reservation.companions.map((companion) => [
        '',
        `  + ${companion.firstName} ${companion.lastName}${companion.isChild ? ' (crianca)' : ''}`,
        companion.nationality ?? '-',
        documentOf(companion),
        companion.birthDate ? `Nasc. ${day(companion.birthDate)}` : '',
        '',
        '',
      ]),
    ]);
    const missing = people - reservations.reduce((sum, reservation) => sum + 1 + reservation.companions.length, 0);
    return [
      {
        title: 'Resumo',
        kpis: [
          { label: 'Quartos ocupados', value: String(reservations.length) },
          { label: 'Pessoas', value: String(people) },
          { label: 'Adultos', value: String(reservations.reduce((sum, reservation) => sum + reservation.adults, 0)) },
          { label: 'Criancas', value: String(reservations.reduce((sum, reservation) => sum + reservation.children, 0)) },
        ],
      },
      {
        title: 'Hospedes alojados',
        table: {
          columns: [
            { label: 'Quarto', weight: 0.7 },
            { label: 'Hospede', weight: 2.2 },
            { label: 'Nacionalidade', weight: 1.2 },
            { label: 'Documento', weight: 1.6 },
            { label: 'Entrada', weight: 1 },
            { label: 'Saida', weight: 1 },
            { label: 'Pessoas', align: 'right', weight: 0.7 },
          ],
          rows,
          totals: ['Total', `${reservations.length} quartos`, '', '', '', '', String(people)],
          empty: 'Nenhum hospede alojado neste dia',
        },
        note: missing > 0 ? `Faltam os dados de ${missing} acompanhante(s): registe-os na reserva.` : undefined,
      },
    ];
  }

  private async reservations(range: Range, { hotel, money }: Context): Promise<ReportSection[]> {
    const reservations = await this.prisma.reservation.findMany({
      where: { hotelId: hotel.id, checkIn: { gte: range.from, lt: range.to } },
      include: { guest: true, room: true },
      orderBy: [{ checkIn: 'asc' }, { id: 'asc' }],
    });
    const active = reservations.filter((reservation) => reservation.status !== ReservationStatus.CANCELLED && reservation.status !== ReservationStatus.NO_SHOW);
    const byStatus = new Map<ReservationStatus, { count: number; total: Prisma.Decimal }>();
    const bySource = new Map<ReservationSource, number>();
    for (const reservation of reservations) {
      const current = byStatus.get(reservation.status) ?? { count: 0, total: new Prisma.Decimal(0) };
      byStatus.set(reservation.status, { count: current.count + 1, total: current.total.add(reservation.totalAmount) });
      bySource.set(reservation.source, (bySource.get(reservation.source) ?? 0) + 1);
    }
    const total = sumMoney(active.map((reservation) => reservation.totalAmount));
    const deposits = sumMoney(active.filter((reservation) => reservation.depositPaymentId).map((reservation) => reservation.depositAmount ?? 0));
    const nights = active.reduce((sum, reservation) => sum + nightsBetween(reservation.checkIn, reservation.checkOut), 0);
    return [
      {
        title: 'Resumo',
        kpis: [
          { label: 'Reservas', value: String(reservations.length) },
          { label: 'Ativas', value: String(active.length) },
          { label: 'Noites', value: String(nights) },
          { label: 'Valor (ativas)', value: money(total) },
          { label: 'Sinais recebidos', value: money(deposits) },
          { label: 'Canceladas / no-show', value: String(reservations.length - active.length) },
        ],
      },
      {
        title: 'Por estado',
        table: {
          columns: [{ label: 'Estado', weight: 2 }, { label: 'Reservas', align: 'right' }, { label: 'Valor', align: 'right', weight: 1.3 }],
          rows: [...byStatus.entries()].map(([status, row]) => [STATUS_LABELS[status], String(row.count), money(row.total)]),
          empty: 'Sem reservas',
        },
      },
      {
        title: 'Por origem',
        table: {
          columns: [{ label: 'Origem', weight: 2 }, { label: 'Reservas', align: 'right' }, { label: 'Peso', align: 'right' }],
          rows: [...bySource.entries()].map(([source, count]) => [SOURCE_LABELS[source], String(count), percent((count / reservations.length) * 100)]),
          empty: 'Sem reservas',
        },
      },
      {
        title: 'Reservas com entrada no periodo',
        table: {
          columns: [
            { label: 'Reserva', weight: 1.2 },
            { label: 'Hospede', weight: 2 },
            { label: 'Quarto', weight: 0.7 },
            { label: 'Entrada', weight: 1 },
            { label: 'Saida', weight: 1 },
            { label: 'Origem', weight: 0.9 },
            { label: 'Estado', weight: 1 },
            { label: 'Sinal', align: 'right', weight: 1.1 },
            { label: 'Total', align: 'right', weight: 1.2 },
          ],
          rows: reservations.map((reservation) => [
            reservation.code,
            `${reservation.guest.firstName} ${reservation.guest.lastName}`,
            reservation.room.number,
            day(reservation.checkIn),
            day(reservation.checkOut),
            SOURCE_LABELS[reservation.source],
            STATUS_LABELS[reservation.status],
            reservation.depositAmount ? `${money(reservation.depositAmount)}${reservation.depositPaymentId ? '' : ' (por confirmar)'}` : '-',
            money(reservation.totalAmount),
          ]),
          totals: ['Total ativas', `${active.length} reservas`, '', '', '', '', '', money(deposits), money(total)],
          empty: 'Sem reservas com entrada no periodo',
        },
      },
    ];
  }

  private async occupancy(range: Range, { hotel, money }: Context): Promise<ReportSection[]> {
    const [rooms, reservations] = await Promise.all([
      this.prisma.room.count({ where: { hotelId: hotel.id } }),
      this.prisma.reservation.findMany({
        where: { hotelId: hotel.id, status: { in: SOLD_STATUSES }, checkIn: { lt: range.to }, checkOut: { gt: range.from } },
        select: { checkIn: true, checkOut: true, pricePerNight: true, adults: true, children: true },
      }),
    ]);
    let soldNights = 0;
    let revenue = new Prisma.Decimal(0);
    let arrivalsTotal = 0;
    let departuresTotal = 0;
    const rows: string[][] = [];
    for (let index = 0; index < range.days; index++) {
      const date = addDays(range.from, index);
      const staying = reservations.filter((reservation) => reservation.checkIn <= date && reservation.checkOut > date);
      const dayRevenue = sumMoney(staying.map((reservation) => reservation.pricePerNight));
      const arrivals = reservations.filter((reservation) => iso(reservation.checkIn) === iso(date)).length;
      const departures = reservations.filter((reservation) => iso(reservation.checkOut) === iso(date)).length;
      soldNights += staying.length;
      revenue = revenue.add(dayRevenue);
      arrivalsTotal += arrivals;
      departuresTotal += departures;
      rows.push([
        `${['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sab'][date.getUTCDay()]} ${day(date)}`,
        String(staying.length),
        rooms ? percent((staying.length / rooms) * 100) : '0%',
        String(staying.reduce((sum, reservation) => sum + reservation.adults + reservation.children, 0)),
        String(arrivals),
        String(departures),
        money(dayRevenue),
      ]);
    }
    const available = rooms * range.days;
    const rate = available ? (soldNights / available) * 100 : 0;
    return [
      {
        title: 'Resumo',
        kpis: [
          { label: 'Taxa de ocupacao', value: percent(rate) },
          { label: 'Noites vendidas', value: `${soldNights} de ${available}` },
          { label: 'Receita de alojamento', value: money(revenue) },
          { label: 'ADR', value: money(soldNights ? revenue.div(soldNights) : 0) },
          { label: 'RevPAR', value: money(available ? revenue.div(available) : 0) },
          { label: 'Quartos', value: String(rooms) },
        ],
      },
      {
        title: 'Ocupacao por dia',
        table: {
          columns: [
            { label: 'Dia', weight: 1.4 },
            { label: 'Ocupados', align: 'right' },
            { label: 'Ocupacao', align: 'right' },
            { label: 'Pessoas', align: 'right' },
            { label: 'Chegadas', align: 'right' },
            { label: 'Saidas', align: 'right' },
            { label: 'Receita', align: 'right', weight: 1.4 },
          ],
          rows,
          totals: ['Total', String(soldNights), percent(rate), '', String(arrivalsTotal), String(departuresTotal), money(revenue)],
        },
        note: 'Receita de alojamento calculada pelo preco por noite das reservas confirmadas, em casa ou terminadas.',
      },
    ];
  }

  private async management(from: string, to: string, { hotel, money }: Context): Promise<ReportSection[]> {
    const data = await summaryData(this.prisma, hotel.id, from, to);
    const revenue = sumMoney(data.revenueByType.map((row) => row.total));
    const paid = sumMoney(data.paymentsByMethod.map((row) => row.total));
    const reservations = data.reservationsBySource.reduce((sum, row) => sum + row.count, 0);
    return [
      {
        title: 'Indicadores',
        kpis: [
          { label: 'Taxa de ocupacao', value: percent(data.occupancy.rate) },
          { label: 'Noites vendidas', value: `${data.occupancy.roomNightsSold} de ${data.occupancy.roomNightsAvailable}` },
          { label: 'Receita de quartos', value: money(data.occupancy.roomRevenue) },
          { label: 'ADR (preco medio)', value: money(data.occupancy.adr) },
          { label: 'RevPAR', value: money(data.occupancy.revpar) },
          { label: 'Receita total lancada', value: money(revenue) },
          { label: 'Food cost', value: percent(data.foodAndBeverage.costPercent) },
          { label: 'Cancelamentos / no-show', value: String(data.cancellations) },
        ],
      },
      {
        title: 'Receita por area',
        table: {
          columns: [{ label: 'Area', weight: 2 }, { label: 'Total', align: 'right' }, { label: 'Peso', align: 'right' }],
          rows: data.revenueByType.map((row) => [CHARGE_LABELS[row.type], money(row.total), percent(revenue.isZero() ? 0 : Number(row.total.div(revenue).mul(100)))]),
          totals: ['Total', money(revenue), '100%'],
          empty: 'Sem receita no periodo',
        },
      },
      {
        title: 'Recebimentos por meio',
        table: {
          columns: [{ label: 'Meio', weight: 2 }, { label: 'N.o', align: 'right' }, { label: 'Total', align: 'right' }],
          rows: data.paymentsByMethod.map((row) => [METHOD_LABELS[row.method], String(row.count), money(row.total)]),
          totals: ['Total', String(data.paymentsByMethod.reduce((sum, row) => sum + row.count, 0)), money(paid)],
          empty: 'Sem recebimentos',
        },
      },
      {
        title: 'Faturacao',
        table: {
          columns: [{ label: 'Documento', weight: 2 }, { label: 'N.o', align: 'right' }, { label: 'IVA', align: 'right' }, { label: 'Total', align: 'right' }],
          rows: data.invoices.map((row) => [DOC_LABELS[row.type], String(row.count), money(row.tax), money(row.total)]),
          empty: 'Sem documentos',
        },
      },
      {
        title: 'Restaurante e bar',
        kpis: [
          { label: 'Vendas F&B', value: money(data.foodAndBeverage.revenue) },
          { label: 'Custo das vendas', value: money(data.foodAndBeverage.costOfSales) },
          { label: 'Food cost', value: percent(data.foodAndBeverage.costPercent) },
        ],
        table: {
          columns: [{ label: 'Produto mais vendido', weight: 2.5 }, { label: 'Qtd', align: 'right' }, { label: 'Total', align: 'right' }],
          rows: data.topProducts.map((row) => [row.name, qty(row.quantity), money(row.total)]),
          empty: 'Sem vendas no periodo',
        },
      },
      {
        title: 'Origem das reservas criadas',
        table: {
          columns: [{ label: 'Origem', weight: 2 }, { label: 'Reservas', align: 'right' }, { label: 'Peso', align: 'right' }],
          rows: data.reservationsBySource.map((row) => [SOURCE_LABELS[row.source], String(row.count), percent((row.count / reservations) * 100)]),
          empty: 'Sem reservas criadas no periodo',
        },
      },
    ];
  }

  private async sales(range: Range, { hotel, money }: Context): Promise<ReportSection[]> {
    const window = { gte: range.start, lt: range.end };
    const [invoices, receipts] = await Promise.all([
      this.prisma.invoice.findMany({ where: { hotelId: hotel.id, issuedAt: window }, orderBy: [{ issuedAt: 'asc' }, { id: 'asc' }] }),
      this.prisma.receipt.findMany({
        where: { hotelId: hotel.id, issuedAt: window },
        include: { paymentType: { select: { name: true } } },
        orderBy: [{ issuedAt: 'asc' }, { id: 'asc' }],
      }),
    ]);
    const sign = (type: InvoiceType) => (type === InvoiceType.CREDIT_NOTE ? -1 : 1);
    const signed = (value: Money, type: InvoiceType) => toMoney(value).mul(sign(type));
    const net = sumMoney(invoices.map((invoice) => signed(invoice.netTotal, invoice.type)));
    const tax = sumMoney(invoices.map((invoice) => signed(invoice.taxTotal, invoice.type)));
    const gross = sumMoney(invoices.map((invoice) => signed(invoice.grossTotal, invoice.type)));
    const byType = new Map<InvoiceType, { count: number; net: Prisma.Decimal; tax: Prisma.Decimal; gross: Prisma.Decimal }>();
    for (const invoice of invoices) {
      const current = byType.get(invoice.type) ?? { count: 0, net: new Prisma.Decimal(0), tax: new Prisma.Decimal(0), gross: new Prisma.Decimal(0) };
      byType.set(invoice.type, {
        count: current.count + 1,
        net: current.net.add(invoice.netTotal),
        tax: current.tax.add(invoice.taxTotal),
        gross: current.gross.add(invoice.grossTotal),
      });
    }
    const activeReceipts = receipts.filter((receipt) => receipt.status === ReceiptStatus.ISSUED);
    return [
      {
        title: 'Resumo',
        kpis: [
          { label: 'Documentos', value: String(invoices.length) },
          { label: 'Base tributavel', value: money(net) },
          { label: 'IVA', value: money(tax) },
          { label: 'Total faturado', value: money(gross) },
          { label: 'Recibos emitidos', value: String(activeReceipts.length) },
          { label: 'Recebido em recibos', value: money(sumMoney(activeReceipts.map((receipt) => receipt.amount))) },
        ],
        note: 'As notas de credito sao deduzidas dos totais.',
      },
      {
        title: 'Por tipo de documento',
        table: {
          columns: [{ label: 'Documento', weight: 2 }, { label: 'N.o', align: 'right', weight: 0.6 }, { label: 'Base', align: 'right' }, { label: 'IVA', align: 'right' }, { label: 'Total', align: 'right' }],
          rows: [...byType.entries()].map(([type, row]) => [DOC_LABELS[type], String(row.count), money(row.net), money(row.tax), money(row.gross)]),
          empty: 'Sem documentos no periodo',
        },
      },
      {
        title: 'Documentos emitidos',
        table: {
          columns: [
            { label: 'Documento', weight: 1.4 },
            { label: 'Data', weight: 0.9 },
            { label: 'Cliente', weight: 2 },
            { label: 'NUIT', weight: 1 },
            { label: 'Base', align: 'right', weight: 1 },
            { label: 'IVA', align: 'right', weight: 0.9 },
            { label: 'Total', align: 'right', weight: 1 },
          ],
          rows: invoices.map((invoice) => [
            `${invoice.fullNumber}${invoice.status === InvoiceStatus.CREDITED ? ' (creditada)' : ''}`,
            localDay(invoice.issuedAt),
            invoice.customerName,
            invoice.customerTaxId ?? 'Cons. final',
            money(signed(invoice.netTotal, invoice.type)),
            money(signed(invoice.taxTotal, invoice.type)),
            money(signed(invoice.grossTotal, invoice.type)),
          ]),
          totals: ['Total', `${invoices.length} doc.`, '', '', money(net), money(tax), money(gross)],
          empty: 'Sem documentos no periodo',
        },
      },
      {
        title: 'Recibos (RG)',
        table: {
          columns: [
            { label: 'Recibo', weight: 1.4 },
            { label: 'Data', weight: 0.9 },
            { label: 'Cliente', weight: 2 },
            { label: 'Pagamento', weight: 1.3 },
            { label: 'Estado', weight: 0.9 },
            { label: 'Valor', align: 'right', weight: 1 },
          ],
          rows: receipts.map((receipt) => [
            receipt.fullNumber,
            localDay(receipt.issuedAt),
            receipt.customerName,
            paymentLabel(receipt),
            receipt.status === ReceiptStatus.ISSUED ? 'Emitido' : 'Anulado',
            money(receipt.amount),
          ]),
          totals: ['Total emitidos', `${activeReceipts.length} rec.`, '', '', '', money(sumMoney(activeReceipts.map((receipt) => receipt.amount)))],
          empty: 'Sem recibos no periodo',
        },
      },
    ];
  }

  private async vat(range: Range, { hotel, money }: Context): Promise<ReportSection[]> {
    const lines = await this.prisma.invoiceLine.findMany({
      where: { invoice: { hotelId: hotel.id, issuedAt: { gte: range.start, lt: range.end } } },
      select: { taxRate: true, taxCategory: true, exemptionCode: true, exemptionReason: true, netAmount: true, taxAmount: true, grossAmount: true, invoice: { select: { type: true } } },
    });
    const groups = new Map<string, { rate: Prisma.Decimal; category: string; exemption: string; net: Prisma.Decimal; tax: Prisma.Decimal; gross: Prisma.Decimal; lines: number }>();
    for (const line of lines) {
      const factor = line.invoice.type === InvoiceType.CREDIT_NOTE ? -1 : 1;
      const key = `${line.taxRate.toString()}|${line.exemptionCode ?? ''}`;
      const current = groups.get(key) ?? {
        rate: line.taxRate,
        category: line.taxCategory,
        exemption: line.exemptionCode ? `${line.exemptionCode} ${line.exemptionReason ?? ''}`.trim() : '-',
        net: new Prisma.Decimal(0),
        tax: new Prisma.Decimal(0),
        gross: new Prisma.Decimal(0),
        lines: 0,
      };
      current.net = current.net.add(line.netAmount.mul(factor));
      current.tax = current.tax.add(line.taxAmount.mul(factor));
      current.gross = current.gross.add(line.grossAmount.mul(factor));
      current.lines++;
      groups.set(key, current);
    }
    const rows = [...groups.values()].sort((a, b) => b.rate.comparedTo(a.rate));
    const net = sumMoney(rows.map((row) => row.net));
    const tax = sumMoney(rows.map((row) => row.tax));
    const gross = sumMoney(rows.map((row) => row.gross));
    return [
      {
        title: 'Resumo',
        kpis: [
          { label: 'Base tributavel', value: money(net) },
          { label: 'IVA liquidado', value: money(tax) },
          { label: 'Total com IVA', value: money(gross) },
          { label: 'Linhas faturadas', value: String(lines.length) },
        ],
      },
      {
        title: 'IVA por taxa',
        table: {
          columns: [
            { label: 'Taxa', align: 'right', weight: 0.7 },
            { label: 'Categoria', weight: 0.8 },
            { label: 'Isencao', weight: 2.4 },
            { label: 'Linhas', align: 'right', weight: 0.7 },
            { label: 'Base', align: 'right', weight: 1.2 },
            { label: 'IVA', align: 'right', weight: 1.1 },
            { label: 'Total', align: 'right', weight: 1.2 },
          ],
          rows: rows.map((row) => [percent(Number(row.rate)), row.category, row.exemption, String(row.lines), money(row.net), money(row.tax), money(row.gross)]),
          totals: ['Total', '', '', String(lines.length), money(net), money(tax), money(gross)],
          empty: 'Sem documentos no periodo',
        },
        note: 'Inclui faturas, recibos (FR) e notas de credito (deduzidas). Os recibos de liquidacao (RG) nao tem IVA proprio.',
      },
    ];
  }

  private async payments(range: Range, { hotel, money }: Context): Promise<ReportSection[]> {
    const payments = await this.prisma.payment.findMany({
      where: { hotelId: hotel.id, createdAt: { gte: range.start, lt: range.end } },
      include: {
        paymentType: { select: { name: true } },
        reservation: { select: { code: true, room: { select: { number: true } } } },
        order: { select: { id: true, tableLabel: true, outlet: true } },
        receipt: { select: { fullNumber: true } },
        invoice: { select: { fullNumber: true } },
        createdBy: { select: { name: true } },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const total = sumMoney(payments.map((payment) => payment.amount));
    const refunds = sumMoney(payments.filter((payment) => payment.amount.isNegative()).map((payment) => payment.amount));
    const byType = this.groupPayments(payments);
    return [
      {
        title: 'Resumo',
        kpis: [
          { label: 'Total recebido', value: money(total) },
          { label: 'Pagamentos', value: String(payments.length) },
          { label: 'Devolucoes / estornos', value: money(refunds) },
          { label: 'Em numerario', value: money(sumMoney(payments.filter((payment) => payment.method === PaymentMethod.CASH).map((payment) => payment.amount))) },
        ],
      },
      {
        title: 'Por tipo de pagamento',
        table: {
          columns: [{ label: 'Tipo de pagamento', weight: 2 }, { label: 'N.o', align: 'right', weight: 0.7 }, { label: 'Total', align: 'right' }, { label: 'Peso', align: 'right', weight: 0.8 }],
          rows: byType.map((row) => [row.name, String(row.count), money(row.total), percent(total.isZero() ? 0 : Number(row.total.div(total).mul(100)))]),
          totals: ['Total', String(payments.length), money(total), '100%'],
          empty: 'Sem recebimentos no periodo',
        },
      },
      {
        title: 'Detalhe dos pagamentos',
        table: {
          columns: [
            { label: 'Data', weight: 1.2 },
            { label: 'Tipo', weight: 1.2 },
            { label: 'Origem', weight: 1.6 },
            { label: 'Referencia', weight: 1.2 },
            { label: 'Operador', weight: 1.2 },
            { label: 'Valor', align: 'right', weight: 1 },
          ],
          rows: payments.map((payment) => [
            Ticket.when(payment.createdAt),
            paymentLabel(payment),
            payment.reservation
              ? `Quarto ${payment.reservation.room.number} · ${payment.reservation.code}`
              : payment.order
                ? `${OUTLET_LABELS[payment.order.outlet] ?? payment.order.outlet} · ${payment.order.tableLabel ?? `#${payment.order.id}`}`
                : (payment.receipt?.fullNumber ?? payment.invoice?.fullNumber ?? '-'),
            payment.reference ?? '-',
            payment.createdBy?.name ?? '-',
            money(payment.amount),
          ]),
          totals: ['Total', '', '', '', '', money(total)],
          empty: 'Sem recebimentos no periodo',
        },
      },
    ];
  }

  private async cash(range: Range, { hotel, money }: Context): Promise<ReportSection[]> {
    const sessions = await this.prisma.cashSession.findMany({
      where: { register: { hotelId: hotel.id }, openedAt: { gte: range.start, lt: range.end } },
      include: {
        register: true,
        openedBy: { select: { name: true } },
        closedBy: { select: { name: true } },
        payments: { select: { amount: true } },
        movements: { include: { createdBy: { select: { name: true } } }, orderBy: { createdAt: 'asc' } },
      },
      orderBy: { openedAt: 'asc' },
    });
    const rows = sessions.map((session) => {
      const received = sumMoney(session.payments.map((payment) => payment.amount));
      const inflows = sumMoney(session.movements.filter((movement) => movement.type === CashMovementType.IN).map((movement) => movement.amount));
      const outflows = sumMoney(session.movements.filter((movement) => movement.type === CashMovementType.OUT).map((movement) => movement.amount));
      const expected = session.expectedAmount ?? toMoney(session.openingAmount).add(received).add(inflows).sub(outflows);
      return { session, received, inflows, outflows, expected };
    });
    const differences = sumMoney(rows.map((row) => row.session.difference ?? 0));
    const movements = sessions.flatMap((session) => session.movements.map((movement) => ({ ...movement, register: session.register.name })));
    return [
      {
        title: 'Resumo',
        kpis: [
          { label: 'Sessoes', value: String(sessions.length) },
          { label: 'Abertas', value: String(sessions.filter((session) => !session.closedAt).length) },
          { label: 'Recebido em numerario', value: money(sumMoney(rows.map((row) => row.received))) },
          { label: 'Diferencas no fecho', value: money(differences) },
        ],
      },
      {
        title: 'Sessoes de caixa',
        table: {
          columns: [
            { label: 'Caixa', weight: 1.1 },
            { label: 'Abertura', weight: 1.3 },
            { label: 'Fecho', weight: 1.3 },
            { label: 'Fundo', align: 'right' },
            { label: 'Recebido', align: 'right' },
            { label: 'Entradas', align: 'right' },
            { label: 'Saidas', align: 'right' },
            { label: 'Esperado', align: 'right' },
            { label: 'Contado', align: 'right' },
            { label: 'Diferenca', align: 'right' },
          ],
          rows: rows.map(({ session, received, inflows, outflows, expected }) => [
            session.register.name,
            `${Ticket.when(session.openedAt)} ${session.openedBy?.name ?? ''}`.trim(),
            session.closedAt ? `${Ticket.when(session.closedAt)} ${session.closedBy?.name ?? ''}`.trim() : 'aberta',
            money(session.openingAmount),
            money(received),
            money(inflows),
            money(outflows),
            money(expected),
            session.countedAmount ? money(session.countedAmount) : '-',
            session.difference ? money(session.difference) : '-',
          ]),
          totals: ['Total', '', '', '', money(sumMoney(rows.map((row) => row.received))), money(sumMoney(rows.map((row) => row.inflows))), money(sumMoney(rows.map((row) => row.outflows))), '', '', money(differences)],
          empty: 'Sem sessoes de caixa no periodo',
        },
      },
      {
        title: 'Entradas e saidas manuais',
        table: {
          columns: [
            { label: 'Data', weight: 1.2 },
            { label: 'Caixa', weight: 1 },
            { label: 'Tipo', weight: 0.7 },
            { label: 'Descricao', weight: 2.4 },
            { label: 'Operador', weight: 1.2 },
            { label: 'Valor', align: 'right', weight: 1 },
          ],
          rows: movements.map((movement) => [
            Ticket.when(movement.createdAt),
            movement.register,
            movement.type === CashMovementType.IN ? 'Entrada' : 'Saida',
            movement.description,
            movement.createdBy?.name ?? '-',
            money(movement.type === CashMovementType.IN ? movement.amount : movement.amount.neg()),
          ]),
          empty: 'Sem movimentos manuais',
        },
      },
    ];
  }

  private async accounts({ hotel, money }: Context): Promise<ReportSection[]> {
    const invoices = await this.prisma.invoice.findMany({
      where: { hotelId: hotel.id, type: InvoiceType.INVOICE, status: InvoiceStatus.ISSUED },
      include: { receiptLines: { where: { receipt: { status: ReceiptStatus.ISSUED } }, select: { amount: true } } },
      orderBy: { issuedAt: 'asc' },
    });
    const today = todayUtc();
    const open = invoices
      .map((invoice) => ({ invoice, open: toMoney(invoice.grossTotal).sub(sumMoney(invoice.receiptLines.map((line) => line.amount))), days: nightsBetween(new Date(Date.UTC(invoice.issuedAt.getUTCFullYear(), invoice.issuedAt.getUTCMonth(), invoice.issuedAt.getUTCDate())), today) }))
      .filter((row) => row.open.greaterThan(0));
    const bucket = (days: number) => (days <= 30 ? 0 : days <= 60 ? 1 : days <= 90 ? 2 : 3);
    const customers = new Map<string, { name: string; taxId: string | null; buckets: Prisma.Decimal[]; total: Prisma.Decimal; count: number }>();
    for (const row of open) {
      const key = row.invoice.customerTaxId ? `NIF:${row.invoice.customerTaxId}` : `NOME:${row.invoice.customerName}`;
      const current = customers.get(key) ?? { name: row.invoice.customerName, taxId: row.invoice.customerTaxId, buckets: [0, 0, 0, 0].map(() => new Prisma.Decimal(0)), total: new Prisma.Decimal(0), count: 0 };
      current.buckets[bucket(row.days)] = current.buckets[bucket(row.days)].add(row.open);
      current.total = current.total.add(row.open);
      current.count++;
      customers.set(key, current);
    }
    const list = [...customers.values()].sort((a, b) => b.total.comparedTo(a.total));
    const totals = [0, 1, 2, 3].map((index) => sumMoney(list.map((customer) => customer.buckets[index])));
    const total = sumMoney(list.map((customer) => customer.total));
    return [
      {
        title: 'Resumo',
        kpis: [
          { label: 'Total em divida', value: money(total) },
          { label: 'Clientes', value: String(list.length) },
          { label: 'Faturas por receber', value: String(open.length) },
          { label: 'Vencido ha mais de 90 dias', value: money(totals[3]) },
        ],
      },
      {
        title: 'Antiguidade de saldos por cliente',
        table: {
          columns: [
            { label: 'Cliente', weight: 2.2 },
            { label: 'NUIT', weight: 1 },
            { label: '0-30 dias', align: 'right' },
            { label: '31-60', align: 'right' },
            { label: '61-90', align: 'right' },
            { label: '+90', align: 'right' },
            { label: 'Total', align: 'right', weight: 1.1 },
          ],
          rows: list.map((customer) => [customer.name, customer.taxId ?? '-', ...customer.buckets.map((value) => money(value)), money(customer.total)]),
          totals: ['Total', '', ...totals.map((value) => money(value)), money(total)],
          empty: 'Nao ha faturas por receber',
        },
      },
      {
        title: 'Faturas por receber',
        table: {
          columns: [
            { label: 'Fatura', weight: 1.4 },
            { label: 'Data', weight: 0.9 },
            { label: 'Cliente', weight: 2.2 },
            { label: 'Dias', align: 'right', weight: 0.6 },
            { label: 'Valor', align: 'right' },
            { label: 'Em divida', align: 'right' },
          ],
          rows: open.map((row) => [row.invoice.fullNumber, localDay(row.invoice.issuedAt), row.invoice.customerName, String(row.days), money(row.invoice.grossTotal), money(row.open)]),
          totals: ['Total', '', '', '', '', money(total)],
          empty: 'Nao ha faturas por receber',
        },
      },
    ];
  }

  private async pos(range: Range, { hotel, money }: Context): Promise<ReportSection[]> {
    const window = { gte: range.start, lt: range.end };
    const [orders, voided] = await Promise.all([
      this.prisma.order.findMany({
        where: { hotelId: hotel.id, status: OrderStatus.CLOSED, closedAt: window },
        include: { items: { where: { voidedAt: null }, include: { product: { select: { category: categoryWithParent } } } } },
      }),
      this.prisma.orderItem.findMany({
        where: { order: { hotelId: hotel.id }, voidedAt: window },
        include: { voidedBy: { select: { name: true } }, order: { select: { tableLabel: true, id: true, outlet: true } } },
        orderBy: { voidedAt: 'asc' },
      }),
    ]);
    const items = orders.flatMap((order) => order.items);
    const total = sumMoney(items.map((item) => item.total));
    const byProduct = new Map<string, { category: string; quantity: Prisma.Decimal; total: Prisma.Decimal }>();
    const byCategory = new Map<string, { quantity: Prisma.Decimal; total: Prisma.Decimal }>();
    for (const item of items) {
      const category = categoryName(item.product.category, 'Sem categoria');
      const product = byProduct.get(item.description) ?? { category, quantity: new Prisma.Decimal(0), total: new Prisma.Decimal(0) };
      byProduct.set(item.description, { category, quantity: product.quantity.add(item.quantity), total: product.total.add(item.total) });
      const group = byCategory.get(category) ?? { quantity: new Prisma.Decimal(0), total: new Prisma.Decimal(0) };
      byCategory.set(category, { quantity: group.quantity.add(item.quantity), total: group.total.add(item.total) });
    }
    const byOutlet = new Map<string, { orders: number; total: Prisma.Decimal }>();
    for (const order of orders) {
      const current = byOutlet.get(order.outlet) ?? { orders: 0, total: new Prisma.Decimal(0) };
      byOutlet.set(order.outlet, { orders: current.orders + 1, total: current.total.add(sumMoney(order.items.map((item) => item.total))) });
    }
    const share = (value: Prisma.Decimal) => percent(total.isZero() ? 0 : Number(value.div(total).mul(100)));
    return [
      {
        title: 'Resumo',
        kpis: [
          { label: 'Vendas', value: money(total) },
          { label: 'Contas fechadas', value: String(orders.length) },
          { label: 'Ticket medio', value: money(orders.length ? total.div(orders.length) : 0) },
          { label: 'Artigos anulados', value: String(voided.length) },
        ],
      },
      {
        title: 'Por ponto de venda',
        table: {
          columns: [{ label: 'Ponto de venda', weight: 2 }, { label: 'Contas', align: 'right' }, { label: 'Ticket medio', align: 'right' }, { label: 'Total', align: 'right' }],
          rows: [...byOutlet.entries()].map(([outlet, row]) => [OUTLET_LABELS[outlet] ?? outlet, String(row.orders), money(row.orders ? row.total.div(row.orders) : 0), money(row.total)]),
          totals: ['Total', String(orders.length), money(orders.length ? total.div(orders.length) : 0), money(total)],
          empty: 'Sem vendas no periodo',
        },
      },
      {
        title: 'Por categoria',
        table: {
          columns: [{ label: 'Categoria', weight: 2 }, { label: 'Qtd', align: 'right' }, { label: 'Total', align: 'right' }, { label: 'Peso', align: 'right' }],
          rows: [...byCategory.entries()].sort((a, b) => b[1].total.comparedTo(a[1].total)).map(([category, row]) => [category, qty(row.quantity), money(row.total), share(row.total)]),
          totals: ['Total', '', money(total), '100%'],
          empty: 'Sem vendas no periodo',
        },
      },
      {
        title: 'Por produto',
        table: {
          columns: [{ label: 'Produto', weight: 2.4 }, { label: 'Categoria', weight: 1.4 }, { label: 'Qtd', align: 'right', weight: 0.7 }, { label: 'Total', align: 'right' }, { label: 'Peso', align: 'right', weight: 0.7 }],
          rows: [...byProduct.entries()].sort((a, b) => b[1].total.comparedTo(a[1].total)).map(([name, row]) => [name, row.category, qty(row.quantity), money(row.total), share(row.total)]),
          totals: ['Total', '', '', money(total), '100%'],
          empty: 'Sem vendas no periodo',
        },
      },
      {
        title: 'Anulacoes',
        table: {
          columns: [
            { label: 'Data', weight: 1.2 },
            { label: 'Mesa', weight: 1 },
            { label: 'Artigo', weight: 2 },
            { label: 'Motivo', weight: 2 },
            { label: 'Por', weight: 1.1 },
            { label: 'Valor', align: 'right', weight: 0.9 },
          ],
          rows: voided.map((item) => [
            item.voidedAt ? Ticket.when(item.voidedAt) : '-',
            `${OUTLET_LABELS[item.order.outlet] ?? item.order.outlet} ${item.order.tableLabel ?? `#${item.order.id}`}`,
            `${qty(item.quantity)} x ${item.description}`,
            item.voidReason ?? '-',
            item.voidedBy?.name ?? '-',
            money(item.total),
          ]),
          totals: ['Total anulado', '', '', '', '', money(sumMoney(voided.map((item) => item.total)))],
          empty: 'Sem anulacoes no periodo',
        },
      },
    ];
  }

  private async stock(warehouseId: number | undefined, { hotel, money }: Context) {
    const warehouses = await this.prisma.warehouse.findMany({ where: { hotelId: hotel.id, active: true }, orderBy: [{ isDefault: 'desc' }, { name: 'asc' }] });
    const chosen = warehouseId ? warehouses.find((warehouse) => warehouse.id === warehouseId) : null;
    if (warehouseId && !chosen) {
      throw new NotFoundException('Armazem nao encontrado');
    }
    const levels = await this.prisma.stockLevel.findMany({
      where: { warehouseId: chosen ? chosen.id : { in: warehouses.map((warehouse) => warehouse.id) }, product: { trackStock: true } },
      include: { product: { include: { category: categoryWithParent } }, warehouse: { select: { name: true } } },
      orderBy: [{ product: { name: 'asc' } }],
    });
    const value = (level: (typeof levels)[number]) => toMoney(level.quantity.mul(level.product.cost));
    const total = sumMoney(levels.map(value));
    const low = levels.filter((level) => level.quantity.lessThan(level.product.minStock));
    const row = (level: (typeof levels)[number]) => [
      level.product.name,
      categoryName(level.product.category, '-'),
      level.warehouse.name,
      `${qty(level.quantity)} ${level.product.unit}`,
      qty(level.product.minStock),
      money(level.product.cost),
      money(value(level)),
    ];
    const columns = [
      { label: 'Produto', weight: 2.2 },
      { label: 'Categoria', weight: 1.3 },
      { label: 'Armazem', weight: 1.2 },
      { label: 'Quantidade', align: 'right' as const, weight: 1.1 },
      { label: 'Minimo', align: 'right' as const, weight: 0.8 },
      { label: 'Custo medio', align: 'right' as const, weight: 1 },
      { label: 'Valor', align: 'right' as const, weight: 1.1 },
    ];
    return {
      warehouse: chosen ? chosen.name : 'todos os armazens',
      sections: [
        {
          title: 'Resumo',
          kpis: [
            { label: 'Valor em stock', value: money(total) },
            { label: 'Artigos', value: String(levels.length) },
            { label: 'Abaixo do minimo', value: String(low.length) },
            { label: 'Armazens', value: chosen ? '1' : String(warehouses.length) },
          ],
        },
        {
          title: 'Abaixo do minimo',
          table: { columns, rows: low.map(row), empty: 'Nenhum artigo abaixo do minimo' },
        },
        {
          title: 'Existencias',
          table: { columns, rows: levels.map(row), totals: ['Total', '', '', '', '', '', money(total)], empty: 'Sem artigos com controlo de stock' },
          note: 'Valor calculado ao custo medio de cada artigo.',
        },
      ] satisfies ReportSection[],
    };
  }

  private stockValue(movement: { quantity: Prisma.Decimal; unitCost: Prisma.Decimal | null }) {
    return toMoney(movement.quantity.mul(movement.unitCost ?? 0));
  }

  private async inventory(range: Range, { hotel, money }: Context): Promise<ReportSection[]> {
    const movements = await this.prisma.stockMovement.findMany({
      where: { type: StockMovementType.ADJUSTMENT, createdAt: { gte: range.start, lt: range.end }, warehouse: { hotelId: hotel.id }, document: { type: StockDocumentType.INVENTORY } },
      include: { product: { select: { name: true, unit: true } }, warehouse: { select: { name: true } }, document: { select: { id: true, type: true, year: true, number: true } } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const values = movements.map((movement) => this.stockValue(movement));
    const shortage = sumMoney(values.filter((value) => value.isNegative()));
    const surplus = sumMoney(values.filter((value) => value.greaterThan(0)));
    const documents = new Set(movements.map((movement) => movement.documentId));
    const byProduct = new Map<string, { name: string; unit: string; quantity: Prisma.Decimal; value: Prisma.Decimal }>();
    movements.forEach((movement, index) => {
      const current = byProduct.get(movement.product.name) ?? { name: movement.product.name, unit: movement.product.unit, quantity: new Prisma.Decimal(0), value: new Prisma.Decimal(0) };
      byProduct.set(movement.product.name, { ...current, quantity: current.quantity.add(movement.quantity), value: current.value.add(values[index]) });
    });
    const products = [...byProduct.values()].sort((a, b) => a.value.comparedTo(b.value));
    return [
      {
        title: 'Resumo',
        kpis: [
          { label: 'Inventarios', value: String(documents.size) },
          { label: 'Faltas', value: money(shortage) },
          { label: 'Sobras', value: money(surplus) },
          { label: 'Diferenca liquida', value: money(shortage.add(surplus)) },
        ],
      },
      {
        title: 'Por produto',
        table: {
          columns: [{ label: 'Produto', weight: 2.4 }, { label: 'Diferenca', align: 'right', weight: 1 }, { label: 'Valor', align: 'right', weight: 1 }],
          rows: products.map((product) => [product.name, `${qty(product.quantity)} ${product.unit}`, money(product.value)]),
          totals: ['Total', '', money(shortage.add(surplus))],
          empty: 'Sem diferencas de inventario no periodo',
        },
      },
      {
        title: 'Detalhe',
        table: {
          columns: [
            { label: 'Data', weight: 1.1 },
            { label: 'Documento', weight: 1.1 },
            { label: 'Armazem', weight: 1.1 },
            { label: 'Produto', weight: 2 },
            { label: 'Diferenca', align: 'right', weight: 0.9 },
            { label: 'Valor', align: 'right', weight: 1 },
          ],
          rows: movements.map((movement, index) => [
            Ticket.when(movement.createdAt),
            movement.document ? stockDocumentNumber(movement.document) : '-',
            movement.warehouse.name,
            movement.product.name,
            qty(movement.quantity),
            money(values[index]),
          ]),
          empty: 'Sem inventarios lancados no periodo',
        },
        note: 'Valor ao custo medio do produto no momento do acerto.',
      },
    ];
  }

  private async waste(range: Range, { hotel, money }: Context): Promise<ReportSection[]> {
    const movements = await this.prisma.stockMovement.findMany({
      where: { type: { in: [StockMovementType.WASTE, StockMovementType.RETURN] }, createdAt: { gte: range.start, lt: range.end }, warehouse: { hotelId: hotel.id } },
      include: {
        product: { select: { name: true, unit: true } },
        document: { select: { id: true, type: true, year: true, number: true, reason: true, supplier: { select: { name: true } } } },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const wastes = movements.filter((movement) => movement.type === StockMovementType.WASTE);
    const returns = movements.filter((movement) => movement.type === StockMovementType.RETURN);
    const value = (list: typeof movements) => sumMoney(list.map((movement) => this.stockValue(movement).neg()));
    const group = (list: typeof movements, keyOf: (movement: (typeof movements)[number]) => string) => {
      const groups = new Map<string, { count: number; quantity: Prisma.Decimal; value: Prisma.Decimal }>();
      for (const movement of list) {
        const key = keyOf(movement);
        const current = groups.get(key) ?? { count: 0, quantity: new Prisma.Decimal(0), value: new Prisma.Decimal(0) };
        groups.set(key, { count: current.count + 1, quantity: current.quantity.add(movement.quantity.neg()), value: current.value.add(this.stockValue(movement).neg()) });
      }
      return [...groups.entries()].sort((a, b) => b[1].value.comparedTo(a[1].value));
    };
    const reasonOf = (movement: (typeof movements)[number]) => movement.document?.reason || movement.reason || 'Sem motivo';
    return [
      {
        title: 'Resumo',
        kpis: [
          { label: 'Quebras', value: money(value(wastes)) },
          { label: 'Linhas de quebra', value: String(wastes.length) },
          { label: 'Devolucoes', value: money(value(returns)) },
          { label: 'Linhas devolvidas', value: String(returns.length) },
        ],
      },
      {
        title: 'Quebras por motivo',
        table: {
          columns: [{ label: 'Motivo', weight: 2.6 }, { label: 'Linhas', align: 'right', weight: 0.7 }, { label: 'Valor', align: 'right', weight: 1 }],
          rows: group(wastes, reasonOf).map(([reason, data]) => [reason, String(data.count), money(data.value)]),
          totals: ['Total', String(wastes.length), money(value(wastes))],
          empty: 'Sem quebras no periodo',
        },
      },
      {
        title: 'Quebras por produto',
        table: {
          columns: [{ label: 'Produto', weight: 2.6 }, { label: 'Quantidade', align: 'right', weight: 1 }, { label: 'Valor', align: 'right', weight: 1 }],
          rows: group(wastes, (movement) => `${movement.product.name} (${movement.product.unit})`).map(([name, data]) => [name, qty(data.quantity), money(data.value)]),
          empty: 'Sem quebras no periodo',
        },
      },
      {
        title: 'Devolucoes a fornecedores',
        table: {
          columns: [
            { label: 'Data', weight: 1.1 },
            { label: 'Documento', weight: 1 },
            { label: 'Fornecedor', weight: 1.5 },
            { label: 'Produto', weight: 1.8 },
            { label: 'Quantidade', align: 'right', weight: 0.9 },
            { label: 'Valor', align: 'right', weight: 1 },
          ],
          rows: returns.map((movement) => [
            Ticket.when(movement.createdAt),
            movement.document ? stockDocumentNumber(movement.document) : '-',
            movement.document?.supplier?.name ?? '-',
            movement.product.name,
            qty(movement.quantity.neg()),
            money(this.stockValue(movement).neg()),
          ]),
          totals: ['Total', '', '', '', '', money(value(returns))],
          empty: 'Sem devolucoes no periodo',
        },
        note: 'Valores ao custo medio do produto no momento do movimento.',
      },
    ];
  }

  private async expiry(warehouseId: number | undefined, { hotel }: Context) {
    const warehouses = await this.prisma.warehouse.findMany({ where: { hotelId: hotel.id, active: true } });
    const chosen = warehouseId ? warehouses.find((warehouse) => warehouse.id === warehouseId) : null;
    if (warehouseId && !chosen) {
      throw new NotFoundException('Armazem nao encontrado');
    }
    const lots = await this.prisma.stockLot.findMany({
      where: { warehouseId: chosen ? chosen.id : { in: warehouses.map((warehouse) => warehouse.id) }, quantity: { gt: 0 } },
      include: { product: { select: { name: true, unit: true } }, warehouse: { select: { name: true } } },
      orderBy: [{ expiryDate: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }],
    });
    const today = todayUtc();
    const soon = addDays(today, 30);
    const state = (date: Date | null) => (!date ? 'Sem validade' : date < today ? 'EXPIRADO' : date < soon ? `Expira em ${nightsBetween(today, date)} dia(s)` : 'Ok');
    const expired = lots.filter((lot) => lot.expiryDate && lot.expiryDate < today);
    const expiring = lots.filter((lot) => lot.expiryDate && lot.expiryDate >= today && lot.expiryDate < soon);
    const columns = [
      { label: 'Produto', weight: 2.1 },
      { label: 'Armazem', weight: 1.2 },
      { label: 'Lote', weight: 1 },
      { label: 'Validade', weight: 0.9 },
      { label: 'Quantidade', align: 'right' as const, weight: 0.9 },
      { label: 'Estado', weight: 1.2 },
    ];
    const row = (lot: (typeof lots)[number]) => [
      lot.product.name,
      lot.warehouse.name,
      lot.code ?? '-',
      lot.expiryDate ? day(lot.expiryDate) : '-',
      `${qty(lot.quantity)} ${lot.product.unit}`,
      state(lot.expiryDate),
    ];
    return {
      warehouse: chosen ? chosen.name : 'todos os armazens',
      sections: [
        {
          title: 'Resumo',
          kpis: [
            { label: 'Lotes em stock', value: String(lots.length) },
            { label: 'Expirados', value: String(expired.length) },
            { label: 'Expiram em 30 dias', value: String(expiring.length) },
          ],
        },
        { title: 'Expirados e a expirar', table: { columns, rows: [...expired, ...expiring].map(row), empty: 'Nenhum lote expirado ou a expirar' } },
        { title: 'Todos os lotes', table: { columns, rows: lots.map(row), empty: 'Sem lotes registados (ativa "Lotes e validades" no produto)' } },
      ] satisfies ReportSection[],
    };
  }

  private async cashClose(sessionId: number, { hotel, money }: Context) {
    const session = await this.prisma.cashSession.findUnique({
      where: { id: sessionId },
      include: {
        register: true,
        openedBy: { select: { name: true } },
        closedBy: { select: { name: true } },
        movements: { include: { createdBy: { select: { name: true } } }, orderBy: { createdAt: 'asc' } },
      },
    });
    if (!session || session.register.hotelId !== hotel.id) {
      throw new NotFoundException('Sessao de caixa nao encontrada');
    }
    const end = session.closedAt ?? new Date();
    const window = { gte: session.openedAt, lte: end };
    const operator = session.openedById ?? -1;
    const [payments, invoices, roomCharges] = await Promise.all([
      this.prisma.payment.findMany({
        where: {
          hotelId: hotel.id,
          OR: [{ cashSessionId: session.id }, { cashSessionId: null, createdById: operator, createdAt: window }],
        },
        include: {
          paymentType: { select: { name: true } },
          invoice: { select: { fullNumber: true } },
          receipt: { select: { fullNumber: true } },
          reservation: { select: { code: true } },
          order: { select: { outlet: true, tableLabel: true } },
        },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.invoice.findMany({
        where: { hotelId: hotel.id, createdById: operator, issuedAt: window, type: { in: [InvoiceType.INVOICE, InvoiceType.INVOICE_RECEIPT, InvoiceType.CREDIT_NOTE] } },
        include: { lines: true },
        orderBy: { issuedAt: 'asc' },
      }),
      this.prisma.charge.findMany({
        where: { hotelId: hotel.id, createdById: operator, createdAt: window, orderId: { not: null }, reservationId: { not: null } },
        select: { total: true },
      }),
    ]);

    const cashPayments = payments.filter((payment) => payment.cashSessionId === session.id);
    const received = sumMoney(cashPayments.map((payment) => payment.amount));
    const inflows = sumMoney(session.movements.filter((movement) => movement.type === CashMovementType.IN).map((movement) => movement.amount));
    const outflows = sumMoney(session.movements.filter((movement) => movement.type === CashMovementType.OUT).map((movement) => movement.amount));
    const expected = session.expectedAmount ?? toMoney(session.openingAmount).add(received).add(inflows).sub(outflows);

    const sign = (type: InvoiceType) => (type === InvoiceType.CREDIT_NOTE ? -1 : 1);
    const docTypes = [InvoiceType.INVOICE_RECEIPT, InvoiceType.INVOICE, InvoiceType.CREDIT_NOTE].map((type) => {
      const list = invoices.filter((invoice) => invoice.type === type);
      return {
        type,
        count: list.length,
        net: sumMoney(list.map((invoice) => invoice.netTotal)),
        tax: sumMoney(list.map((invoice) => invoice.taxTotal)),
        gross: sumMoney(list.map((invoice) => invoice.grossTotal)),
      };
    });
    const signed = (key: 'net' | 'tax' | 'gross') => sumMoney(docTypes.map((row) => (row.type === InvoiceType.CREDIT_NOTE ? row[key].neg() : row[key])));
    const billed = sumMoney(docTypes.filter((row) => row.type !== InvoiceType.CREDIT_NOTE).map((row) => row.gross));
    const credited = docTypes.find((row) => row.type === InvoiceType.CREDIT_NOTE)!.gross;

    const productIds = [
      ...new Set(
        invoices.flatMap((invoice) => invoice.lines.map((line) => /^P(\d+)$/.exec(line.productCode)?.[1])).filter((id): id is string => Boolean(id)).map(Number),
      ),
    ];
    const products = new Map(
      (
        await this.prisma.product.findMany({
          where: { id: { in: productIds } },
          select: { id: true, name: true, unit: true, category: { select: { name: true, sortOrder: true, parent: { select: { name: true } } } } },
        })
      ).map((product) => [product.id, product]),
    );
    const SERVICE_CATEGORIES: Record<string, string> = { ALOJ: 'Alojamento', ACCOMMODATION: 'Alojamento', EXTRA: 'Extras e servicos', RESTAURANT: 'Restaurante', BAR: 'Bar' };
    const items = new Map<string, { category: string; order: number; name: string; quantity: Prisma.Decimal; total: Prisma.Decimal }>();
    for (const invoice of invoices) {
      for (const line of invoice.lines) {
        const product = products.get(Number(/^P(\d+)$/.exec(line.productCode)?.[1]));
        const category = product ? categoryName(product.category, 'Sem categoria') : (SERVICE_CATEGORIES[line.productCode] ?? 'Outros');
        const order = product ? (product.category?.sortOrder ?? 9999) : -1;
        const name = product ? product.name : line.productCode === 'ALOJ' || line.productCode === 'ACCOMMODATION' ? 'Alojamento (noites)' : line.description;
        const key = product ? `P${product.id}` : `${category}|${name}`;
        const current = items.get(key) ?? { category, order, name, quantity: new Prisma.Decimal(0), total: new Prisma.Decimal(0) };
        items.set(key, {
          ...current,
          quantity: current.quantity.add(toMoney(line.quantity).mul(sign(invoice.type))),
          total: current.total.add(toMoney(line.grossAmount).mul(sign(invoice.type))),
        });
      }
    }
    type SoldItem = { name: string; quantity: Prisma.Decimal; total: Prisma.Decimal };
    const categories = new Map<string, { name: string; order: number; quantity: Prisma.Decimal; total: Prisma.Decimal; items: SoldItem[] }>();
    for (const item of items.values()) {
      const current = categories.get(item.category) ?? { name: item.category, order: item.order, quantity: new Prisma.Decimal(0), total: new Prisma.Decimal(0), items: [] };
      current.items.push(item);
      categories.set(item.category, { ...current, quantity: current.quantity.add(item.quantity), total: current.total.add(item.total) });
    }
    const sortedCategories = [...categories.values()].sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));

    const paymentDocument = (payment: (typeof payments)[number]) =>
      payment.receipt?.fullNumber ?? payment.invoice?.fullNumber ?? (payment.reservation ? `Reserva ${payment.reservation.code}` : '-');
    const paymentDetail = (payment: (typeof payments)[number]) => {
      const origin = payment.order ? `${OUTLET_LABELS[payment.order.outlet]}${payment.order.tableLabel ? ` ${payment.order.tableLabel}` : ''}` : payment.receipt ? 'Recibo de conta corrente' : payment.reservation ? 'Conta do hospede' : '';
      return [paymentLabel(payment), origin, payment.reference].filter(Boolean).join(' · ');
    };
    const timeline = [
      ...payments.map((payment) => ({
        at: payment.createdAt,
        row: [Ticket.when(payment.createdAt), payment.amount.isNegative() ? 'Estorno' : 'Recebimento', paymentDocument(payment), paymentDetail(payment), money(payment.amount)],
      })),
      ...session.movements.map((movement) => ({
        at: movement.createdAt,
        row: [
          Ticket.when(movement.createdAt),
          movement.type === CashMovementType.IN ? 'Entrada de caixa' : 'Saida de caixa',
          '-',
          `${movement.description}${movement.createdBy ? ` · ${movement.createdBy.name}` : ''}`,
          money(movement.type === CashMovementType.IN ? movement.amount : movement.amount.neg()),
        ],
      })),
    ].sort((a, b) => a.at.getTime() - b.at.getTime());
    const paymentGroups = this.groupPayments(payments);

    const sections: ReportSection[] = [
      {
        title: 'Caixa',
        kpis: [
          { label: 'Caixa', value: session.register.name },
          { label: 'Operador', value: session.openedBy?.name ?? '-' },
          { label: 'Abertura', value: Ticket.when(session.openedAt) },
          { label: 'Fecho', value: session.closedAt ? `${Ticket.when(session.closedAt)}${session.closedBy ? ` · ${session.closedBy.name}` : ''}` : 'Caixa ainda aberta' },
          { label: 'Fundo inicial', value: money(session.openingAmount) },
          { label: 'Recebido em numerario', value: money(received) },
          { label: 'Entradas de caixa', value: money(inflows) },
          { label: 'Saidas de caixa', value: money(outflows.neg()) },
          { label: 'Esperado em caixa', value: money(expected) },
          { label: 'Contado', value: session.countedAmount ? money(session.countedAmount) : '-' },
          { label: 'Diferenca', value: session.difference ? money(session.difference) : '-' },
        ],
        note: session.notes ? `Notas do fecho: ${session.notes}` : undefined,
      },
      {
        title: 'Resumo de vendas',
        kpis: [
          { label: 'Documentos emitidos', value: String(invoices.length) },
          { label: 'Faturado (FT + FR)', value: money(billed) },
          { label: 'Notas de credito', value: money(credited.neg()) },
          { label: 'Total de vendas', value: money(signed('gross')) },
          { label: 'Base tributavel', value: money(signed('net')) },
          { label: 'IVA', value: money(signed('tax')) },
          { label: 'Consumos lancados em quartos', value: money(sumMoney(roomCharges.map((charge) => charge.total))) },
        ],
        table: {
          columns: [
            { label: 'Documento', weight: 2 },
            { label: 'Quantidade', align: 'right', weight: 0.8 },
            { label: 'Base', align: 'right' },
            { label: 'IVA', align: 'right' },
            { label: 'Total', align: 'right' },
          ],
          rows: docTypes
            .filter((row) => row.count)
            .map((row) => [DOC_LABELS[row.type], String(row.count), money(row.net.mul(sign(row.type))), money(row.tax.mul(sign(row.type))), money(row.gross.mul(sign(row.type)))]),
          totals: ['Total', String(invoices.length), money(signed('net')), money(signed('tax')), money(signed('gross'))],
          empty: 'Sem documentos emitidos nesta sessao',
        },
        note: 'Consumos lancados em quartos ficam na conta do hospede e sao faturados no check-out.',
      },
      {
        title: 'Formas de pagamento',
        table: {
          columns: [
            { label: 'Forma de pagamento', weight: 2 },
            { label: 'Movimentos', align: 'right', weight: 0.8 },
            { label: 'Valor', align: 'right' },
          ],
          rows: paymentGroups.map((group) => [group.name, String(group.count), money(group.total)]),
          totals: ['Total recebido', String(payments.length), money(sumMoney(payments.map((payment) => payment.amount)))],
          empty: 'Sem recebimentos nesta sessao',
        },
      },
      {
        title: 'Vendas por categoria',
        table: {
          columns: [
            { label: 'Categoria', weight: 2 },
            { label: 'Quantidade', align: 'right', weight: 0.8 },
            { label: 'Valor', align: 'right' },
          ],
          rows: sortedCategories.map((category) => [category.name, qty(category.quantity), money(category.total)]),
          totals: ['Total', '', money(sumMoney(sortedCategories.map((category) => category.total)))],
          empty: 'Sem produtos ou servicos vendidos',
        },
      },
      ...sortedCategories.map((category) => ({
        title: `Produtos e servicos: ${category.name}`,
        table: {
          columns: [
            { label: 'Produto / servico', weight: 2.4 },
            { label: 'Quantidade', align: 'right' as const, weight: 0.8 },
            { label: 'Valor', align: 'right' as const },
          ],
          rows: category.items.sort((a, b) => b.total.comparedTo(a.total)).map((item) => [item.name, qty(item.quantity), money(item.total)]),
          totals: [`Total ${category.name}`, qty(category.quantity), money(category.total)],
        },
      })),
      {
        title: 'Movimentos financeiros',
        table: {
          columns: [
            { label: 'Hora', weight: 1.1 },
            { label: 'Tipo', weight: 1 },
            { label: 'Documento', weight: 1.1 },
            { label: 'Detalhe', weight: 2.4 },
            { label: 'Valor', align: 'right', weight: 1 },
          ],
          rows: timeline.map((entry) => entry.row),
          totals: ['Saldo dos movimentos', '', '', '', money(sumMoney(payments.map((payment) => payment.amount)).add(inflows).sub(outflows))],
          empty: 'Sem movimentos nesta sessao',
        },
      },
    ];
    return {
      period: `${session.register.name} · ${Ticket.when(session.openedAt)} a ${session.closedAt ? Ticket.when(session.closedAt) : 'agora (aberta)'}`,
      sections,
    };
  }

  private groupPayments(payments:{ amount: Prisma.Decimal; method: PaymentMethod; paymentType?: { name: string } | null }[]) {
    const groups = new Map<string, { name: string; count: number; total: Prisma.Decimal }>();
    for (const payment of payments) {
      const name = paymentLabel(payment);
      const current = groups.get(name) ?? { name, count: 0, total: new Prisma.Decimal(0) };
      groups.set(name, { name, count: current.count + 1, total: current.total.add(payment.amount) });
    }
    return [...groups.values()].sort((a, b) => b.total.comparedTo(a.total));
  }
}

export interface Context {
  hotel: Hotel;
  money: (value: Money) => string;
}

export type Range = { from: Date; to: Date; days: number; start: Date; end: Date };

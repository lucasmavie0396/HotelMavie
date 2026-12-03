import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import {
  ChargeType,
  InvoiceType,
  OrderStatus,
  Outlet,
  PaymentMethod,
  PrepStation,
  Prisma,
  ReservationStatus,
  StockMovementType,
} from '@prisma/client';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsEnum,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { AuditService } from '../audit/audit';
import { JwtPayload } from '../auth/jwt-payload';
import { requireOpenCash } from '../billing/cash-guard';
import { isManagerRole } from '../common/decorators/roles.decorator';
import { FolioService } from '../billing/folio.service';
import { InvoicesService } from '../billing/invoices.service';
import { Ticket, TicketPdfService } from '../billing/ticket-pdf.service';
import { HotelQueryDto } from '../common/hotel-query.dto';
import { canAccessHotel, resolveHotelScope } from '../common/hotel-scope';
import { sumMoney, toMoney } from '../common/money';
import { forUpdate, lockHint } from '../prisma/database';
import { PrismaService } from '../prisma/prisma.service';
import { EventCardsService } from '../event-cards/event-cards.service';
import { StockService } from '../stock/stock.service';
import { resolveOptions } from '../catalog/product-options';
import { tableLabel } from './tables';

export class OpenOrderDto {
  @IsOptional()
  @IsInt()
  hotelId?: number;

  @IsEnum(Outlet)
  outlet: Outlet;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  tableLabel?: string;

  @IsOptional()
  @IsInt()
  tableId?: number;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  notes?: string;
}

export class OrderItemDto {
  @IsInt()
  productId: number;

  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0.001)
  quantity: number;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  notes?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(40)
  @IsInt({ each: true })
  options?: number[];
}

export class ItemQuantityDto {
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0.001)
  quantity: number;
}

export class OrderPaymentDto {
  @IsOptional()
  @IsEnum(PaymentMethod)
  method?: PaymentMethod;

  @IsOptional()
  @IsInt()
  paymentTypeId?: number;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  amount: number;

  @IsOptional()
  @IsInt()
  cashSessionId?: number;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  reference?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  eventCardNumber?: string;
}

export class CloseOrderDto {
  @IsIn(['ROOM', 'PAY'])
  mode: 'ROOM' | 'PAY';

  @IsOptional()
  @IsInt()
  reservationId?: number;

  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @ValidateNested({ each: true })
  @Type(() => OrderPaymentDto)
  payments?: OrderPaymentDto[];

  @IsOptional()
  @IsString()
  @MaxLength(200)
  customerName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  customerTaxId?: string;
}

export class MoveLineDto {
  @IsInt()
  itemId: number;

  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0.001)
  quantity: number;
}

export class MoveItemsDto {
  @IsArray()
  @ArrayNotEmpty()
  @ValidateNested({ each: true })
  @Type(() => MoveLineDto)
  items: MoveLineDto[];

  @IsOptional()
  @IsInt()
  toOrderId?: number;

  @IsOptional()
  @IsInt()
  toTableId?: number;
}

export class ChargeToRoomDto {
  @IsInt()
  reservationId: number;

  @IsArray()
  @ArrayNotEmpty()
  @ValidateNested({ each: true })
  @Type(() => MoveLineDto)
  items: MoveLineDto[];
}

export class KdsQueryDto extends HotelQueryDto {
  @IsEnum(PrepStation)
  station: PrepStation;

  @IsOptional()
  @IsIn(['true', 'false'])
  printing?: string;
}

const PRINTING_SCREEN_TTL = 30_000;

export class KdsReadyDto {
  @IsArray()
  @ArrayNotEmpty()
  @IsInt({ each: true })
  itemIds: number[];

  @IsOptional()
  @IsIn([true, false])
  undo?: boolean;
}

export class OrderQueryDto extends HotelQueryDto {
  @IsOptional()
  @IsEnum(OrderStatus)
  status?: OrderStatus;

  @IsOptional()
  @IsEnum(Outlet)
  outlet?: Outlet;
}

const orderInclude = {
  items: {
    orderBy: { createdAt: 'asc' },
    include: {
      product: { select: { category: { select: { prepStation: true, printerId: true, parent: { select: { printerId: true } } } } } },
      voidedBy: { select: { name: true } },
      taxRateRef: { select: { rate: true } },
      options: { select: { id: true, optionId: true, groupName: true, name: true, priceDelta: true, ingredientId: true, quantity: true } },
    },
  },
  reservation: { select: { id: true, code: true, room: { select: { number: true } } } },
  openedBy: { select: { name: true } },
  payments: { select: { id: true, method: true, amount: true, invoiceId: true } },
  charges: { select: { id: true, invoice: { select: { id: true, fullNumber: true } } } },
} satisfies Prisma.OrderInclude;

@Injectable()
export class PosService {
  private readonly printingScreens = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly folio: FolioService,
    private readonly invoices: InvoicesService,
    private readonly stock: StockService,
    private readonly tickets: TicketPdfService,
    private readonly audit: AuditService,
    private readonly cards: EventCardsService,
  ) {}

  findAll(query: OrderQueryDto, user: JwtPayload) {
    return this.prisma.order.findMany({
      where: { hotelId: resolveHotelScope(user, query.hotelId), status: query.status, outlet: query.outlet },
      include: orderInclude,
      orderBy: { openedAt: 'desc' },
      take: 200,
    });
  }

  async findOne(id: number, user: JwtPayload) {
    const order = await this.prisma.order.findUnique({ where: { id }, include: orderInclude });
    if (!order || !canAccessHotel(user, order.hotelId)) {
      throw new NotFoundException('Pedido nao encontrado');
    }
    return order;
  }

  async open({ hotelId, tableId, ...data }: OpenOrderDto, user: JwtPayload) {
    const scoped = resolveHotelScope(user, hotelId);
    if (!scoped) {
      throw new BadRequestException('hotelId e obrigatorio');
    }
    if (!tableId) {
      return this.prisma.order.create({ data: { ...data, hotelId: scoped, openedById: user.sub }, include: orderInclude });
    }
    return this.prisma.$transaction(async (tx) => {
      const [table] = await tx.$queryRaw<{ id: number; hotelId: number; outlet: Outlet; number: number; name: string | null; active: number | boolean }[]>`
        SELECT id, hotelId, outlet, number, name, active FROM dining_tables ${lockHint()} WHERE id = ${tableId} ${forUpdate()}`;
      if (!table || table.hotelId !== scoped || !table.active) {
        throw new BadRequestException('Mesa invalida ou inativa');
      }
      if (table.outlet !== data.outlet) {
        throw new BadRequestException('Esta mesa pertence a outro ponto de venda');
      }
      const existing = await tx.order.findFirst({ where: { tableId, status: OrderStatus.OPEN }, include: orderInclude, orderBy: { openedAt: 'asc' } });
      if (existing) {
        return existing;
      }
      return tx.order.create({
        data: { ...data, tableId, tableLabel: tableLabel(table), hotelId: scoped, openedById: user.sub },
        include: orderInclude,
      });
    });
  }

  async addItem(orderId: number, dto: OrderItemDto, user: JwtPayload) {
    const order = await this.openOrder(orderId, user);
    const product = await this.prisma.product.findUnique({ where: { id: dto.productId } });
    if (!product || product.hotelId !== order.hotelId || !product.active || !product.sellable) {
      throw new BadRequestException('Produto indisponivel');
    }
    const chosen = await resolveOptions(this.prisma, product.id, dto.options ?? []);
    const unitPrice = Prisma.Decimal.max(chosen.reduce((sum, option) => sum.add(option.priceDelta), new Prisma.Decimal(product.price)), 0);
    const description = chosen.length ? `${product.name} (${chosen.map((option) => option.name).join(', ')})`.slice(0, 120) : product.name;
    return this.prisma.$transaction(async (tx) => {
      await this.lockOrder(tx, orderId);
      if (!chosen.length && !dto.notes) {
        const line = await tx.orderItem.findFirst({ where: { orderId, productId: product.id, sentAt: null, voidedAt: null, notes: null, unitPrice, options: { none: {} } }, orderBy: { id: 'asc' } });
        if (line) {
          const quantity = new Prisma.Decimal(line.quantity).add(dto.quantity);
          await tx.orderItem.update({ where: { id: line.id }, data: { quantity, total: toMoney(quantity.mul(line.unitPrice)) } });
          return this.recalculate(tx, orderId);
        }
      }
      await tx.orderItem.create({
        data: {
          orderId,
          productId: product.id,
          description,
          quantity: dto.quantity,
          unitPrice,
          taxRateId: product.taxRateId,
          total: toMoney(new Prisma.Decimal(dto.quantity).mul(unitPrice)),
          notes: dto.notes,
          ...(chosen.length
            ? {
                options: {
                  create: chosen.map((option) => ({
                    optionId: option.optionId,
                    groupName: option.groupName,
                    name: option.name,
                    priceDelta: option.priceDelta,
                    ingredientId: option.ingredientId,
                    quantity: option.quantity,
                  })),
                },
              }
            : {}),
        },
      });
      return this.recalculate(tx, orderId);
    });
  }

  async updateItemQuantity(orderId: number, itemId: number, quantity: number, user: JwtPayload) {
    const order = await this.openOrder(orderId, user);
    const item = order.items.find((line) => line.id === itemId);
    if (!item) {
      throw new NotFoundException('Linha nao encontrada');
    }
    return this.prisma.$transaction(async (tx) => {
      await this.lockOrder(tx, orderId);
      const { count } = await tx.orderItem.updateMany({
        where: { id: itemId, orderId, sentAt: null, voidedAt: null },
        data: { quantity, total: toMoney(new Prisma.Decimal(quantity).mul(item.unitPrice)) },
      });
      if (!count) {
        throw new ConflictException('Esta linha ja foi enviada para preparacao: tem de ser anulada');
      }
      return this.recalculate(tx, orderId);
    });
  }

  async removeItem(orderId: number, itemId: number, user: JwtPayload) {
    const order = await this.openOrder(orderId, user);
    const item = order.items.find((line) => line.id === itemId);
    if (!item) {
      throw new NotFoundException('Linha nao encontrada');
    }
    if (item.sentAt) {
      throw new ConflictException('Esta linha ja foi enviada para preparacao: tem de ser anulada');
    }
    return this.prisma.$transaction(async (tx) => {
      await this.lockOrder(tx, orderId);
      await tx.orderItem.delete({ where: { id: itemId } });
      return this.recalculate(tx, orderId);
    });
  }

  async voidItem(orderId: number, itemId: number, reason: string, user: JwtPayload) {
    const order = await this.openOrder(orderId, user);
    if (!isManagerRole(user.role)) {
      throw new ForbiddenException('So um gestor pode anular linhas enviadas para preparacao');
    }
    return this.prisma.$transaction(async (tx) => {
      await this.lockOrder(tx, order.id);
      const { count } = await tx.orderItem.updateMany({
        where: { id: itemId, orderId: order.id, voidedAt: null },
        data: { voidedAt: new Date(), voidReason: reason, voidedById: user.sub },
      });
      if (!count) {
        throw new ConflictException('Esta linha nao existe ou ja foi anulada');
      }
      const item = order.items.find((line) => line.id === itemId);
      await this.audit.log(
        {
          hotelId: order.hotelId,
          userId: user.sub,
          action: 'ORDER_ITEM_VOID',
          entity: 'order',
          entityId: order.id,
          summary: `${order.tableLabel ?? `Pedido #${order.id}`}: ${item ? `${item.quantity.toString()} x ${item.description} (${item.total.toFixed(2)})` : `linha ${itemId}`} anulado - ${reason}`,
          data: { itemId, reason },
        },
        tx,
      );
      return this.recalculate(tx, orderId);
    });
  }

  async send(orderId: number, user: JwtPayload) {
    const order = await this.openOrder(orderId, user);
    const pending = order.items.filter((item) => !item.sentAt && !item.voidedAt);
    if (!pending.length) {
      throw new BadRequestException('Nao ha linhas novas para enviar');
    }
    const sentAt = new Date();
    await this.prisma.orderItem.updateMany({ where: { id: { in: pending.map((item) => item.id) } }, data: { sentAt } });
    const targets = new Map<string, { station: PrepStation; printerId: number | null }>();
    for (const item of pending) {
      const target = this.targetOf(order, item);
      if (target.station !== PrepStation.NONE || target.printerId) targets.set(`${target.station}:${target.printerId ?? ''}`, target);
    }
    return {
      sentAt,
      targets: [...targets.values()],
      stations: [...new Set([...targets.values()].map((target) => target.station))],
    };
  }

  async buildTicket(orderId: number, station: PrepStation, printerId: number | null | undefined, sentAt: string | undefined, user: JwtPayload) {
    const order = await this.findOne(orderId, user);
    const sent = order.items.filter((item) => {
      if (!item.sentAt) return false;
      const target = this.targetOf(order, item);
      return target.station === station && (printerId === undefined || target.printerId === printerId);
    });
    const batch = sentAt ? new Date(sentAt).getTime() : Math.max(0, ...sent.map((item) => item.sentAt!.getTime()));
    const items = sent.filter((item) => item.sentAt!.getTime() === batch);
    if (!items.length) {
      throw new NotFoundException('Nao ha linhas enviadas para este posto');
    }
    const ticket = new Ticket();
    ticket.text(station === PrepStation.BAR ? 'PEDIDO BAR' : station === PrepStation.KITCHEN ? 'PEDIDO COZINHA' : 'PEDIDO', { bold: true, size: 14, align: 'center' });
    ticket.text(`${order.tableLabel ?? `Pedido #${order.id}`}`, { bold: true, size: 14, align: 'center' });
    ticket.text(`${Ticket.when(new Date(batch))} · ${order.openedBy?.name ?? ''}`, { size: 8, align: 'center' });
    if (sent.some((item) => item.sentAt!.getTime() < batch)) ticket.text('(pedido adicional)', { size: 9, align: 'center', bold: true });
    ticket.rule();
    ticket.lines(items.map((item) => ({ quantity: item.quantity, description: item.description, notes: item.notes, struck: Boolean(item.voidedAt) })), false);
    ticket.rule();
    ticket.text(`${items.reduce((sum, item) => sum + Number(item.quantity), 0)} artigos`, { size: 8, align: 'right' });
    return { ticket, hotelId: order.hotelId, station, printerId: printerId ?? this.targetOf(order, items[0]).printerId };
  }

  async ticket(orderId: number, station: PrepStation, sentAt: string | undefined, user: JwtPayload) {
    return this.tickets.render((await this.buildTicket(orderId, station, undefined, sentAt, user)).ticket);
  }

  async buildVoidTicket(orderId: number, itemId: number, user: JwtPayload) {
    const order = await this.findOne(orderId, user);
    const item = order.items.find((line) => line.id === itemId && line.voidedAt);
    if (!item) {
      throw new NotFoundException('Linha anulada nao encontrada');
    }
    const target = this.targetOf(order, item);
    const ticket = new Ticket();
    ticket.text('*** ANULAR ***', { bold: true, size: 14, align: 'center' });
    ticket.text(target.station === PrepStation.BAR ? 'BAR' : 'COZINHA', { bold: true, align: 'center' });
    ticket.text(`${order.tableLabel ?? `Pedido #${order.id}`}`, { bold: true, size: 14, align: 'center' });
    ticket.text(Ticket.when(item.voidedAt!), { size: 8, align: 'center' });
    ticket.rule();
    ticket.lines([{ quantity: item.quantity, description: item.description }], false);
    ticket.text(`Motivo: ${item.voidReason ?? ''}`, { size: 10, bold: true });
    if (item.voidedBy) ticket.text(`Por: ${item.voidedBy.name}`, { size: 8 });
    return { ticket, hotelId: order.hotelId, station: target.station, printerId: target.printerId };
  }

  async voidTicket(orderId: number, itemId: number, user: JwtPayload) {
    return this.tickets.render((await this.buildVoidTicket(orderId, itemId, user)).ticket);
  }

  async buildPrebill(orderId: number, user: JwtPayload) {
    const order = await this.findOne(orderId, user);
    const hotel = await this.prisma.hotel.findUniqueOrThrow({ where: { id: order.hotelId } });
    const operator = await this.prisma.user.findUnique({ where: { id: user.sub }, select: { name: true } });
    const items = order.items.filter((item) => !item.voidedAt);
    const ticket = new Ticket(hotel.currency).header(hotel);
    ticket.text('CONSULTA DE MESA', { bold: true, size: 12, align: 'center' });
    ticket.text(`${order.tableLabel ?? `Pedido #${order.id}`} · ${Ticket.when(new Date())}`, { size: 8, align: 'center' });
    if (order.reservation) ticket.text(`Lancado no quarto ${order.reservation.room.number}`, { size: 8, align: 'center' });
    ticket.rule();
    ticket.lines(items.map((item) => ({ quantity: item.quantity, description: `${item.description}${item.taxRateRef ? ` (${Number(item.taxRateRef.rate)}%)` : ''}`, unitPrice: item.unitPrice, total: item.total })));
    ticket.rule();
    ticket.cols(`${items.reduce((sum, item) => sum + Number(item.quantity), 0)} artigos`, '', { size: 8 });
    ticket.cols('TOTAL (IVA incluido)', ticket.money(order.total), { bold: true, size: 13 });
    ticket.space();
    ticket.text('Este documento nao serve de fatura. Peca a fatura no pagamento.', { size: 7, align: 'center' });
    ticket.footer(hotel, operator?.name);
    return { ticket, hotelId: order.hotelId };
  }

  async prebill(orderId: number, user: JwtPayload) {
    return this.tickets.render((await this.buildPrebill(orderId, user)).ticket);
  }

  private targetOf(
    order: { outlet: Outlet },
    item: { product: { category: { prepStation: PrepStation; printerId: number | null; parent: { printerId: number | null } | null } | null } },
  ) {
    return {
      station: item.product.category?.prepStation ?? (order.outlet === Outlet.BAR ? PrepStation.BAR : PrepStation.KITCHEN),
      printerId: item.product.category?.printerId ?? item.product.category?.parent?.printerId ?? null,
    };
  }

  async moveItems(orderId: number, dto: MoveItemsDto, user: JwtPayload) {
    const source = await this.openOrder(orderId, user);
    if (dto.toOrderId && dto.toTableId) {
      throw new BadRequestException('Escolhe so a conta ou a mesa de destino');
    }
    const ids = dto.items.map((line) => line.itemId);
    if (new Set(ids).size !== ids.length) {
      throw new BadRequestException('Cada linha so pode aparecer uma vez');
    }
    return this.prisma.$transaction(async (tx) => {
      let targetId = dto.toOrderId ?? null;
      if (dto.toTableId) {
        const [table] = await tx.$queryRaw<{ id: number; hotelId: number; outlet: Outlet; number: number; name: string | null; active: number | boolean }[]>`
          SELECT id, hotelId, outlet, number, name, active FROM dining_tables ${lockHint()} WHERE id = ${dto.toTableId} ${forUpdate()}`;
        if (!table || table.hotelId !== source.hotelId || !table.active) {
          throw new BadRequestException('Mesa de destino invalida');
        }
        if (table.id === source.tableId) {
          throw new BadRequestException('Escolhe outra mesa');
        }
        const existing = await tx.order.findFirst({ where: { tableId: table.id, status: OrderStatus.OPEN }, orderBy: { openedAt: 'asc' } });
        targetId =
          existing?.id ??
          (await tx.order.create({ data: { hotelId: source.hotelId, outlet: table.outlet, tableId: table.id, tableLabel: tableLabel(table), openedById: user.sub } })).id;
      } else if (!targetId) {
        const count = source.tableId ? await tx.order.count({ where: { tableId: source.tableId, status: OrderStatus.OPEN } }) : 1;
        const base = source.tableLabel ?? `Pedido #${source.id}`;
        targetId = (
          await tx.order.create({
            data: { hotelId: source.hotelId, outlet: source.outlet, tableId: source.tableId, tableLabel: `${base.replace(/ \(conta \d+\)$/, '')} (conta ${count + 1})`.slice(0, 30), openedById: user.sub },
          })
        ).id;
      }
      if (targetId === orderId) {
        throw new BadRequestException('A conta de destino tem de ser outra');
      }
      const locked = await tx.$queryRaw<{ id: number; hotelId: number; status: OrderStatus }[]>`
        SELECT id, hotelId, status FROM orders ${lockHint()} WHERE id IN (${Prisma.join([orderId, targetId])}) ORDER BY id ${forUpdate()}`;
      if (locked.length !== 2 || locked.some((order) => order.status !== OrderStatus.OPEN || order.hotelId !== source.hotelId)) {
        throw new ConflictException('As duas contas tem de estar abertas e ser do mesmo hotel');
      }
      const lines = await tx.orderItem.findMany({ where: { id: { in: ids }, orderId }, include: { options: true } });
      for (const request of dto.items) {
        const line = lines.find((item) => item.id === request.itemId);
        if (!line || line.voidedAt) {
          throw new BadRequestException('Linha invalida ou anulada');
        }
        const quantity = new Prisma.Decimal(request.quantity);
        if (quantity.greaterThan(line.quantity)) {
          throw new BadRequestException(`So ha ${line.quantity.toString()} de ${line.description}`);
        }
        if (quantity.equals(line.quantity)) {
          await tx.orderItem.update({ where: { id: line.id }, data: { orderId: targetId } });
          continue;
        }
        const rest = line.quantity.sub(quantity);
        await tx.orderItem.update({ where: { id: line.id }, data: { quantity: rest, total: toMoney(rest.mul(line.unitPrice)) } });
        const { id: _id, orderId: _from, createdAt: _created, options, ...copy } = line;
        await tx.orderItem.create({
          data: {
            ...copy,
            orderId: targetId,
            quantity,
            total: toMoney(quantity.mul(line.unitPrice)),
            options: { create: options.map(({ id: _option, orderItemId: _item, ...option }) => option) },
          },
        });
      }
      const remaining = await tx.orderItem.count({ where: { orderId, voidedAt: null } });
      if (!remaining) {
        await tx.order.update({ where: { id: orderId }, data: { status: OrderStatus.CANCELLED, closedAt: new Date(), notes: `Artigos transferidos para o pedido #${targetId}` } });
      }
      const [from, to] = [await this.recalculate(tx, orderId), await this.recalculate(tx, targetId)];
      return { from, to };
    });
  }

  async chargeToRoom(orderId: number, dto: ChargeToRoomDto, user: JwtPayload) {
    const source = await this.openOrder(orderId, user);
    const reservation = await this.prisma.reservation.findUnique({ where: { id: dto.reservationId } });
    if (!reservation || reservation.hotelId !== source.hotelId || reservation.status !== ReservationStatus.CHECKED_IN) {
      throw new BadRequestException('Escolhe um hospede em casa para lancar no quarto');
    }
    await requireOpenCash(this.prisma, source.hotelId, user.sub);
    const { to } = await this.moveItems(orderId, { items: dto.items }, user);
    await this.prisma.order.update({ where: { id: to.id }, data: { tableLabel: source.tableLabel } });
    const charged = await this.close(to.id, { mode: 'ROOM', reservationId: reservation.id }, user);
    const from = await this.findOne(orderId, user);
    return { from, charged };
  }

  printingStations(hotelId: number) {
    const now = Date.now();
    return Object.values(PrepStation).filter((station) => (this.printingScreens.get(`${hotelId}:${station}`) ?? 0) > now - PRINTING_SCREEN_TTL);
  }

  async kds(query: KdsQueryDto, user: JwtPayload) {
    const hotelId = resolveHotelScope(user, query.hotelId);
    if (hotelId && query.printing === 'true') {
      this.printingScreens.set(`${hotelId}:${query.station}`, Date.now());
    } else if (hotelId && query.printing === 'false') {
      this.printingScreens.delete(`${hotelId}:${query.station}`);
    }
    const since = new Date(Date.now() - 12 * 3600 * 1000);
    const orders = await this.prisma.order.findMany({
      where: {
        hotelId,
        OR: [{ status: OrderStatus.OPEN }, { status: OrderStatus.CLOSED, closedAt: { gte: since } }],
        items: { some: { sentAt: { not: null }, OR: [{ readyAt: null }, { readyAt: { gte: new Date(Date.now() - 30 * 60 * 1000) } }] } },
      },
      include: orderInclude,
      orderBy: { openedAt: 'asc' },
    });
    const cards = new Map<string, { key: string; orderId: number; table: string; outlet: Outlet; waiter: string | null; sentAt: Date; readyAt: Date | null; items: unknown[] }>();
    for (const order of orders) {
      for (const item of order.items) {
        if (!item.sentAt || this.targetOf(order, item).station !== query.station) continue;
        const key = `${order.id}:${item.sentAt.getTime()}`;
        const card = cards.get(key) ?? {
          key,
          orderId: order.id,
          table: order.tableLabel ?? `Pedido #${order.id}`,
          outlet: order.outlet,
          waiter: order.openedBy?.name ?? null,
          sentAt: item.sentAt,
          readyAt: null,
          items: [],
        };
        card.items.push({ id: item.id, quantity: item.quantity, description: item.description, notes: item.notes, voided: Boolean(item.voidedAt), readyAt: item.readyAt });
        cards.set(key, card);
      }
    }
    const all = [...cards.values()].map((card) => {
      const items = card.items as { readyAt: Date | null; voided: boolean }[];
      const pending = items.filter((item) => !item.readyAt && !item.voided);
      return { ...card, readyAt: pending.length ? null : items.reduce<Date | null>((max, item) => (item.readyAt && (!max || item.readyAt > max) ? item.readyAt : max), null) };
    });
    return {
      pending: all.filter((card) => !card.readyAt).sort((a, b) => a.sentAt.getTime() - b.sentAt.getTime()),
      done: all
        .filter((card) => card.readyAt)
        .sort((a, b) => b.readyAt!.getTime() - a.readyAt!.getTime())
        .slice(0, 12),
    };
  }

  async markReady(dto: KdsReadyDto, user: JwtPayload) {
    const items = await this.prisma.orderItem.findMany({ where: { id: { in: dto.itemIds } }, select: { id: true, sentAt: true, order: { select: { hotelId: true } } } });
    if (items.length !== dto.itemIds.length || items.some((item) => !canAccessHotel(user, item.order.hotelId) || !item.sentAt)) {
      throw new NotFoundException('Linhas nao encontradas');
    }
    const { count } = await this.prisma.orderItem.updateMany({ where: { id: { in: dto.itemIds } }, data: { readyAt: dto.undo ? null : new Date() } });
    return { updated: count };
  }

  async cancel(orderId: number, user: JwtPayload) {
    const order = await this.openOrder(orderId, user);
    if (order.items.some((item) => !item.voidedAt) && !isManagerRole(user.role)) {
      throw new ForbiddenException('So um gestor pode anular pedidos com produtos');
    }
    await this.prisma.order.update({ where: { id: orderId }, data: { status: OrderStatus.CANCELLED, closedAt: new Date() } });
    const active = order.items.filter((item) => !item.voidedAt);
    if (active.length) {
      await this.audit.log({
        hotelId: order.hotelId,
        userId: user.sub,
        action: 'ORDER_CANCEL',
        entity: 'order',
        entityId: order.id,
        summary: `${order.tableLabel ?? `Pedido #${order.id}`} anulado com ${active.length} artigo(s), total ${order.total.toFixed(2)}`,
        data: { items: active.map((item) => ({ description: item.description, quantity: item.quantity.toString(), total: item.total.toFixed(2) })) },
      });
    }
    return this.findOne(orderId, user);
  }

  async close(orderId: number, dto: CloseOrderDto, user: JwtPayload) {
    const order = await this.openOrder(orderId, user);
    const items = order.items.filter((item) => !item.voidedAt);
    if (!items.length) {
      throw new BadRequestException('O pedido nao tem produtos');
    }
    const chargeType = order.outlet === Outlet.BAR ? ChargeType.BAR : ChargeType.RESTAURANT;
    const label = order.outlet === Outlet.BAR ? 'Bar' : 'Restaurante';
    await requireOpenCash(this.prisma, order.hotelId, user.sub);
    if (dto.mode === 'PAY') {
      await this.invoices.ensureSeries(order.hotelId, InvoiceType.INVOICE_RECEIPT);
    }

    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.order.updateMany({
        where: { id: orderId, status: OrderStatus.OPEN },
        data: { status: OrderStatus.CLOSED, closedAt: new Date() },
      });
      if (!count) {
        throw new ConflictException('Este pedido ja foi fechado');
      }

      let reservationId: number | null = null;
      if (dto.mode === 'ROOM') {
        const reservation = dto.reservationId ? await tx.reservation.findUnique({ where: { id: dto.reservationId } }) : null;
        if (!reservation || reservation.hotelId !== order.hotelId || reservation.status !== ReservationStatus.CHECKED_IN) {
          throw new BadRequestException('Escolhe um hospede em casa para lancar no quarto');
        }
        reservationId = reservation.id;
        await tx.order.update({ where: { id: orderId }, data: { reservationId } });
      }

      const charges = [];
      for (const item of items) {
        charges.push(
          await this.folio.createCharge(tx, {
            hotelId: order.hotelId,
            reservationId,
            type: chargeType,
            description: `${label}${order.tableLabel ? ` ${order.tableLabel}` : ''}: ${item.description}`,
            quantity: item.quantity,
            unitPrice: item.unitPrice,
            taxRateId: item.taxRateId,
            sourceRef: `order:${order.id}`,
            productCode: `P${item.productId}`,
            createdById: user.sub,
          }),
        );
      }
      await tx.charge.updateMany({ where: { id: { in: charges.map((c) => c.id) } }, data: { orderId } });

      if (dto.mode === 'PAY') {
        const payments = dto.payments ?? [];
        const paid = sumMoney(payments.map((p) => p.amount));
        if (!paid.equals(toMoney(order.total))) {
          throw new BadRequestException(`Os pagamentos (${paid.toFixed(2)}) tem de igualar o total (${toMoney(order.total).toFixed(2)})`);
        }
        const withRates = await tx.charge.findMany({ where: { id: { in: charges.map((c) => c.id) } }, include: { taxRateRef: true } });
        const invoice = await this.invoices.issue(tx, {
          hotelId: order.hotelId,
          type: InvoiceType.INVOICE_RECEIPT,
          charges: withRates,
          customerName: dto.customerName,
          customerTaxId: dto.customerTaxId,
          createdById: user.sub,
        });
        for (const payment of payments) {
          const created = await this.folio.recordPayment(
            tx,
            {
              hotelId: order.hotelId,
              invoiceId: invoice.id,
              amount: payment.amount,
              method: payment.method,
              paymentTypeId: payment.paymentTypeId,
              cashSessionId: payment.cashSessionId,
              reference: payment.reference,
              createdById: user.sub,
              allowEventCard: true,
            },
            user,
          );
          await tx.payment.update({ where: { id: created.id }, data: { orderId } });
          const type = created.paymentTypeId ? await tx.paymentType.findUnique({ where: { id: created.paymentTypeId }, select: { isEventCard: true } }) : null;
          if (type?.isEventCard) {
            if (!payment.eventCardNumber?.trim()) {
              throw new BadRequestException('Leia ou escreva o numero do cartao evento');
            }
            await this.cards.charge(tx, { hotelId: order.hotelId, number: payment.eventCardNumber, amount: toMoney(payment.amount), paymentId: created.id, orderId, userId: user.sub });
          }
        }
      }

      await tx.orderItem.updateMany({ where: { orderId, sentAt: null, voidedAt: null }, data: { sentAt: new Date() } });
      await this.deductStock(tx, order.hotelId, order.id, items, user.sub);
    });
    return this.findOne(orderId, user);
  }

  private async deductStock(
    tx: Prisma.TransactionClient,
    hotelId: number,
    orderId: number,
    items: { productId: number; quantity: Prisma.Decimal; options?: { ingredientId: number | null; quantity: Prisma.Decimal; name: string }[] }[],
    createdById: number,
  ) {
    const products = await tx.product.findMany({
      where: { id: { in: items.map((item) => item.productId) } },
      select: {
        id: true,
        name: true,
        trackStock: true,
        category: { select: { warehouse: { select: { id: true, active: true } }, parent: { select: { warehouse: { select: { id: true, active: true } } } } } },
        recipeItems: { select: { ingredientId: true, quantity: true } },
      },
    });
    const consumption = new Map<string, { warehouseId: number | null; productId: number; quantity: Prisma.Decimal; reasons: Set<string> }>();
    const consume = (warehouseId: number | null, productId: number, quantity: Prisma.Decimal, reason: string) => {
      const key = `${warehouseId ?? 0}:${productId}`;
      const current = consumption.get(key) ?? { warehouseId, productId, quantity: new Prisma.Decimal(0), reasons: new Set<string>() };
      current.quantity = current.quantity.add(quantity);
      current.reasons.add(reason);
      consumption.set(key, current);
    };
    for (const item of items) {
      const product = products.find((p) => p.id === item.productId);
      if (!product) continue;
      const warehouse = product.category?.warehouse ?? product.category?.parent?.warehouse;
      const source = warehouse?.active ? warehouse.id : null;
      if (product.recipeItems.length) {
        for (const line of product.recipeItems) {
          consume(source, line.ingredientId, line.quantity.mul(item.quantity), product.name);
        }
      } else if (product.trackStock) {
        consume(source, product.id, item.quantity, product.name);
      }
      for (const option of item.options ?? []) {
        if (option.ingredientId && option.quantity.greaterThan(0)) consume(source, option.ingredientId, option.quantity.mul(item.quantity), `${product.name}: ${option.name}`);
      }
    }
    if (!consumption.size) {
      return;
    }
    const main = [...consumption.values()].some((entry) => entry.warehouseId === null) ? await this.stock.defaultWarehouse(tx, hotelId) : null;
    for (const { warehouseId, productId, quantity, reasons } of consumption.values()) {
      await this.stock.move(tx, {
        warehouseId: warehouseId ?? main!.id,
        productId,
        type: StockMovementType.SALE,
        quantity: quantity.neg(),
        reason: `Pedido #${orderId} (${[...reasons].join(', ')})`.slice(0, 200),
        orderId,
        createdById,
      });
    }
  }

  private async lockOrder(tx: Prisma.TransactionClient, orderId: number) {
    const [row] = await tx.$queryRaw<{ status: OrderStatus }[]>`SELECT status FROM orders ${lockHint()} WHERE id = ${orderId} ${forUpdate()}`;
    if (!row || row.status !== OrderStatus.OPEN) {
      throw new ConflictException('Este pedido ja nao esta aberto');
    }
  }

  private async recalculate(tx: Prisma.TransactionClient, orderId: number) {
    const { _sum } = await tx.orderItem.aggregate({ where: { orderId, voidedAt: null }, _sum: { total: true } });
    return tx.order.update({ where: { id: orderId }, data: { total: _sum.total ?? 0 }, include: orderInclude });
  }

  private async openOrder(id: number, user: JwtPayload) {
    const order = await this.findOne(id, user);
    if (order.status !== OrderStatus.OPEN) {
      throw new ConflictException('Este pedido ja nao esta aberto');
    }
    return order;
  }
}

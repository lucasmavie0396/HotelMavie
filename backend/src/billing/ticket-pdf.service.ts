import { Injectable } from '@nestjs/common';
import { Hotel, PaperWidth } from '@prisma/client';
import PDFDocument from 'pdfkit';
import sharp from 'sharp';
import { formatCurrency } from '../common/money';
import { UploadsService } from '../uploads/uploads';
import { band, COLORS, drawFooter, loadLogo, PROCESSED_BY, showsLogo } from './a4-layout';

const PAPER: Record<PaperWidth, { width: number; margin: number; right: number; chars: number }> = {
  MM58: { width: 164.41, margin: 6, right: 52, chars: 32 },
  MM80: { width: 226.77, margin: 10, right: 62, chars: 48 },
  A4: { width: 595.28, margin: 50, right: 110, chars: 90 },
};
const A4_HEIGHT = 841.89;
const A4_COLUMN = 400;
const TIME_ZONE = process.env.AT_TIMEZONE ?? 'Europe/Lisbon';

type Row =
  | { kind: 'text'; text: string; size?: number; bold?: boolean; align?: 'left' | 'center' | 'right' }
  | { kind: 'cols'; left: string; right: string; size?: number; bold?: boolean }
  | { kind: 'rule' }
  | { kind: 'space'; height?: number }
  | { kind: 'image'; data: Buffer; width: number };

export interface TicketLine {
  quantity: { toString(): string };
  description: string;
  unitPrice?: { toString(): string };
  total?: { toString(): string };
  notes?: string | null;
  struck?: boolean;
}

export class Ticket {
  readonly rows: Row[] = [];
  hotel: Hotel | null = null;

  constructor(readonly currency = 'EUR') {}

  money(value: { toString(): string } | number) {
    return formatCurrency(value, this.currency);
  }

  text(text: string, options: { size?: number; bold?: boolean; align?: 'left' | 'center' | 'right' } = {}) {
    this.rows.push({ kind: 'text', text, ...options });
    return this;
  }

  cols(left: string, right: string, options: { size?: number; bold?: boolean } = {}) {
    this.rows.push({ kind: 'cols', left, right, ...options });
    return this;
  }

  rule() {
    this.rows.push({ kind: 'rule' });
    return this;
  }

  space(height = 6) {
    this.rows.push({ kind: 'space', height });
    return this;
  }

  image(data: Buffer, width = 90) {
    this.rows.push({ kind: 'image', data, width });
    return this;
  }

  header(hotel: Hotel) {
    this.hotel = hotel;
    this.text(hotel.name, { bold: true, size: 12, align: 'center' });
    if (hotel.legalName && hotel.legalName !== hotel.name) this.text(hotel.legalName, { align: 'center', size: 8 });
    if (hotel.taxId) this.text(`NUIT ${hotel.taxId}`, { align: 'center', size: 8 });
    const address = [hotel.address, [hotel.postalCode, hotel.city].filter(Boolean).join(' ')].filter(Boolean).join(', ');
    if (address) this.text(address, { align: 'center', size: 8 });
    const contacts = [hotel.phone && `Tel. ${hotel.phone}`, hotel.email].filter(Boolean).join(' · ');
    if (contacts) this.text(contacts, { align: 'center', size: 8 });
    return this.rule();
  }

  footer(hotel: Hotel, operator?: string | null) {
    this.space();
    if (operator) this.text(`Atendido por: ${operator}`, { size: 8, align: 'center' });
    this.text(hotel.ticketFooter || 'Obrigado pela preferencia', { size: 8, align: 'center' });
    return this.processed();
  }

  processed() {
    return this.text(PROCESSED_BY, { size: 8, align: 'center' });
  }

  lines(items: TicketLine[], withPrices = true) {
    for (const item of items) {
      const quantity = Number(item.quantity.toString());
      const label = `${quantity} x ${item.description}${item.struck ? ' (ANULADO)' : ''}`;
      if (withPrices && item.total !== undefined) {
        this.cols(label, item.struck ? this.money(0) : this.money(item.total));
        if (item.unitPrice !== undefined && quantity !== 1) this.text(`   ${quantity} x ${this.money(item.unitPrice)}`, { size: 7 });
      } else {
        this.text(label, { size: 12, bold: true });
      }
      if (item.notes) this.text(`  > ${item.notes}`, { size: withPrices ? 8 : 10, bold: !withPrices });
    }
    return this;
  }

  static when(date: Date) {
    return date.toLocaleString('pt-PT', { timeZone: TIME_ZONE, dateStyle: 'short', timeStyle: 'short' });
  }

  static day(date: Date) {
    return date.toLocaleDateString('pt-PT', { timeZone: TIME_ZONE });
  }
}

function plain(text: string) {
  return text
    .replace(/€/g, 'EUR')
    .replace(/[  ]/g, ' ')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\x20-\x7e\n]/g, '?');
}

function wrap(text: string, width: number) {
  const lines: string[] = [];
  for (const paragraph of text.split('\n')) {
    let line = '';
    for (const word of paragraph.split(' ')) {
      if (!line) line = word;
      else if ((line + ' ' + word).length <= width) line += ' ' + word;
      else {
        lines.push(line);
        line = word;
      }
      while (line.length > width) {
        lines.push(line.slice(0, width));
        line = line.slice(width);
      }
    }
    lines.push(line);
  }
  return lines;
}

const LOGO_WIDTH: Record<PaperWidth, number> = { A4: 120, MM80: 110, MM58: 80 };
const LOGO_DOTS: Record<PaperWidth, { width: number; height: number }> = { A4: { width: 384, height: 200 }, MM80: { width: 384, height: 200 }, MM58: { width: 256, height: 160 } };

@Injectable()
export class TicketPdfService {
  constructor(private readonly uploads: UploadsService) {}

  async render(ticket: Ticket, paper: PaperWidth = PaperWidth.MM80) {
    const spec = PAPER[paper];
    const a4 = paper === PaperWidth.A4;
    const content = a4 ? ticket.rows.filter((row) => row.kind !== 'text' || row.text !== PROCESSED_BY) : ticket.rows;
    const logo = ticket.hotel && !content.some((row) => row.kind === 'image') ? await loadLogo(this.uploads, ticket.hotel, paper) : null;
    const rows: Row[] = logo ? [{ kind: 'image', data: logo, width: LOGO_WIDTH[paper] }, { kind: 'space', height: a4 ? 8 : 4 }, ...content] : content;
    const inner = a4 ? A4_COLUMN : spec.width - spec.margin * 2;
    const left = a4 ? (spec.width - inner) / 2 : spec.margin;
    const top = a4 ? 42 : spec.margin;
    const bottom = a4 ? 58 : spec.margin;
    const right = a4 ? 120 : spec.right;
    const scale = a4 ? 1.15 : 1;
    const probe = new PDFDocument({ size: [spec.width, 1000], margin: spec.margin });
    const heights = rows.map((row) => this.rowHeight(probe, row, inner, right, scale));
    probe.end();
    const total = heights.reduce((sum, h) => sum + h, spec.margin * 2) + 4;
    const pageHeight = a4 ? A4_HEIGHT : Math.ceil(total);

    return new Promise<Buffer>((resolve, reject) => {
      const doc = new PDFDocument({ size: [spec.width, pageHeight], margin: spec.margin });
      const chunks: Buffer[] = [];
      doc.on('data', (chunk: Buffer) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
      const decorate = () => {
        if (!a4) return;
        band(doc, 0, 0, spec.width, 8);
        drawFooter(doc, ticket.hotel ? [ticket.hotel.name, ticket.hotel.phone, ticket.hotel.email].filter(Boolean).join(' · ') : '');
      };
      decorate();
      let y = top;
      rows.forEach((row, index) => {
        if (y + heights[index] > pageHeight - bottom) {
          doc.addPage({ size: [spec.width, pageHeight], margin: spec.margin });
          decorate();
          y = top;
        }
        this.drawRow(doc, row, y, left, inner, right, scale, a4);
        y += heights[index];
      });
      doc.end();
    });
  }
  async escpos(ticket: Ticket, paper: PaperWidth = PaperWidth.MM80) {
    const logo = ticket.hotel && showsLogo(ticket.hotel, paper) ? await this.raster(ticket.hotel.logoFile!, paper).catch(() => null) : null;
    return this.escposBytes(ticket, paper, logo);
  }

  async raster(file: string, paper: PaperWidth) {
    const size = LOGO_DOTS[paper];
    const { data, info } = await sharp(await this.uploads.readForPdf(file))
      .flatten({ background: '#ffffff' })
      .resize({ width: size.width, height: size.height, fit: 'inside', withoutEnlargement: true })
      .grayscale()
      .threshold(160)
      .raw()
      .toBuffer({ resolveWithObject: true });
    const bytesPerRow = Math.ceil(info.width / 8);
    const bits = Buffer.alloc(bytesPerRow * info.height);
    for (let y = 0; y < info.height; y++) {
      for (let x = 0; x < info.width; x++) {
        if (data[(y * info.width + x) * info.channels] < 128) bits[y * bytesPerRow + (x >> 3)] |= 0x80 >> (x & 7);
      }
    }
    return Buffer.concat([
      Buffer.from([0x1b, 0x61, 1, 0x1d, 0x76, 0x30, 0, bytesPerRow & 0xff, bytesPerRow >> 8, info.height & 0xff, info.height >> 8]),
      bits,
      Buffer.from([0x0a]),
    ]);
  }

  escposBytes(ticket: Ticket, paper: PaperWidth = PaperWidth.MM80, logo: Buffer | null = null) {
    const width = paper === PaperWidth.MM58 ? 32 : 48;
    const out: number[] = [0x1b, 0x40];
    if (logo) out.push(...logo);
    const push = (...bytes: number[]) => out.push(...bytes);
    const write = (text: string) => {
      for (const char of plain(text)) out.push(char.charCodeAt(0));
    };
    for (const row of ticket.rows) {
      const big = (row.kind === 'text' || row.kind === 'cols') && (row.size ?? 9) >= 12;
      const chars = big ? Math.floor(width / 2) : width;
      switch (row.kind) {
        case 'text':
          push(0x1b, 0x61, row.align === 'center' ? 1 : row.align === 'right' ? 2 : 0);
          push(0x1b, 0x45, row.bold ? 1 : 0);
          push(0x1d, 0x21, big ? 0x11 : 0x00);
          for (const line of wrap(row.text, chars)) {
            write(line);
            push(0x0a);
          }
          break;
        case 'cols': {
          push(0x1b, 0x61, 0, 0x1b, 0x45, row.bold ? 1 : 0, 0x1d, 0x21, big ? 0x11 : 0x00);
          const right = plain(row.right);
          const leftLines = wrap(row.left, Math.max(chars - right.length - 1, 8));
          leftLines.forEach((line, index) => {
            const content = index === leftLines.length - 1 ? `${plain(line)}${' '.repeat(Math.max(chars - plain(line).length - right.length, 1))}${right}` : plain(line);
            write(content);
            push(0x0a);
          });
          break;
        }
        case 'rule':
          push(0x1b, 0x61, 0, 0x1b, 0x45, 0, 0x1d, 0x21, 0);
          write('-'.repeat(width));
          push(0x0a);
          break;
        case 'space':
          push(0x0a);
          break;
        case 'image':
          break;
      }
    }
    push(0x1b, 0x61, 0, 0x1d, 0x21, 0, 0x1b, 0x45, 0);
    push(0x0a, 0x0a, 0x0a, 0x1d, 0x56, 0x42, 0x00);
    return Buffer.from(out);
  }

  private rightWidth(doc: PDFKit.PDFDocument, text: string, inner: number, right: number) {
    return Math.min(Math.max(right, Math.ceil(doc.widthOfString(text)) + 2), inner - 30);
  }

  private colsHeight(doc: PDFKit.PDFDocument, row: { left: string; right: string }, inner: number, right: number) {
    const width = this.rightWidth(doc, row.right, inner, right);
    return Math.max(doc.heightOfString(row.left, { width: inner - width }), doc.heightOfString(row.right, { width })) + 2;
  }

  private rowHeight(doc: PDFKit.PDFDocument, row: Row, inner: number, right: number, scale: number) {
    switch (row.kind) {
      case 'rule':
        return 8;
      case 'space':
        return row.height ?? 6;
      case 'image': {
        const image = (doc as unknown as { openImage(data: Buffer): { width: number; height: number } }).openImage(row.data);
        return Math.round((Math.min(row.width, inner) * image.height) / image.width) + 6;
      }
      case 'text':
        doc.font(row.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize((row.size ?? 9) * scale);
        return doc.heightOfString(row.text, { width: inner }) + 2;
      case 'cols':
        doc.font(row.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize((row.size ?? 9) * scale);
        return this.colsHeight(doc, row, inner, right);
    }
  }

  private drawRow(doc: PDFKit.PDFDocument, row: Row, y: number, margin: number, inner: number, right: number, scale: number, a4: boolean) {
    if (a4 && (row.kind === 'text' || row.kind === 'cols')) {
      doc.fillColor(row.bold && (row.size ?? 9) >= 10 ? COLORS.accent : row.bold ? COLORS.ink : COLORS.text);
    } else {
      doc.fillColor('#000000');
    }
    switch (row.kind) {
      case 'rule':
        if (a4) doc.moveTo(margin, y + 3).lineTo(margin + inner, y + 3).lineWidth(0.6).stroke(COLORS.line);
        else doc.moveTo(margin, y + 3).lineTo(margin + inner, y + 3).dash(2, { space: 2 }).stroke('#000000').undash();
        break;
      case 'image': {
        const width = Math.min(row.width, inner);
        doc.image(row.data, margin + (inner - width) / 2, y, { width });
        break;
      }
      case 'text':
        doc.font(row.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize((row.size ?? 9) * scale);
        doc.text(row.text, margin, y, { width: inner, align: row.align ?? 'left' });
        break;
      case 'cols': {
        doc.font(row.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize((row.size ?? 9) * scale);
        const width = this.rightWidth(doc, row.right, inner, right);
        doc.text(row.left, margin, y, { width: inner - width });
        doc.text(row.right, margin + inner - width, y, { width, align: 'right' });
        break;
      }
      case 'space':
        break;
    }
  }
}

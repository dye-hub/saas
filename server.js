import express from 'express';
import cors from 'cors';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { mkdirSync, writeFileSync, existsSync } from 'fs';
import { NextpymeClient } from '@nextpyme/sdk';
import { XMLParser } from 'fast-xml-parser';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const DOWNLOADS_DIR = join(__dirname, 'descargas');
if (!existsSync(DOWNLOADS_DIR)) {
  mkdirSync(DOWNLOADS_DIR, { recursive: true });
}

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.static(join(__dirname, 'public')));
app.use('/descargas', express.static(DOWNLOADS_DIR));

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  parseAttributeValue: true,
  parseTagValue: true,
  trimValues: true
});

function validateToken(token) {
  return token && token.length >= 50;
}

function createNextpymeClient(token, options = {}) {
  if (!validateToken(token)) {
    throw new Error('Token inválido: debe tener al menos 50 caracteres');
  }

  const config = {
    token,
    environment: options.environment || 'production',
    debug: options.debug || false,
    timeoutMs: options.timeoutMs || 30000,
    maxRetries: options.maxRetries || 3,
    userAgent: options.userAgent || 'nextpyme-xml-downloader/1.0'
  };

  if (config.environment === 'custom' && options.baseUrl) {
    config.baseUrl = options.baseUrl;
  }

  return new NextpymeClient(config);
}

async function downloadXml(client, cufe) {
  const result = await client.downloads.xmlFromDian(cufe);
  console.log('SDK result keys:', Object.keys(result || {}));
  
  // El SDK puede devolver el XML en diferentes propiedades
  const xml = result?.xml || result?.data?.xml || result?.document?.xml || result?.content || result;
  
  if (!xml || typeof xml !== 'string') {
    console.error('Respuesta inesperada del SDK:', JSON.stringify(result).substring(0, 500));
    throw new Error(`El SDK no devolvió XML válido para CUFE ${cufe}. Respuesta: ${JSON.stringify(result).substring(0, 200)}`);
  }
  
  return xml;
}

function extractInnerXml(xmlString) {
  const parsed = parser.parse(xmlString);
  const rootKeys = Object.keys(parsed);
  
  for (const key of rootKeys) {
    const value = parsed[key];
    if (value && typeof value === 'object') {
      if (value['cbc:ID'] || value['cac:AccountingSupplierParty'] || value.Invoice || value.CreditNote || value.DebitNote) {
        return xmlString;
      }
      if (value.AttachedDocument || value['cac:AttachedDocument']) {
        const attached = value.AttachedDocument || value['cac:AttachedDocument'];
        if (attached.ExternalReference) {
          const extRef = attached.ExternalReference;
          if (extRef.Description && extRef.Description['#text']) {
            return extRef.Description['#text'];
          }
        }
        if (attached['cac:ExternalReference']) {
          const extRef = attached['cac:ExternalReference'];
          if (extRef['cbc:Description'] && extRef['cbc:Description']['#text']) {
            return extRef['cbc:Description']['#text'];
          }
        }
      }
    }
  }
  return xmlString;
}

function parseInvoiceView(xmlString) {
  const innerXml = extractInnerXml(xmlString);
  const parsed = parser.parse(innerXml);
  
  const doc = parsed.Invoice || parsed.CreditNote || parsed.DebitNote || parsed;
  const isCreditNote = !!parsed.CreditNote;
  const isDebitNote = !!parsed.DebitNote;
  
  const get = (obj, path, defaultValue = '') => {
    const parts = path.split('.');
    let current = obj;
    for (const part of parts) {
      if (!current) return defaultValue;
      current = current[part];
    }
    return current?.['#text'] ?? current ?? defaultValue;
  };

  const getAmount = (obj, path) => {
    const val = get(obj, path);
    if (!val) return { amount: 0, currency: 'COP' };
    const num = parseFloat(val);
    return { amount: isNaN(num) ? 0 : num, currency: get(obj, `${path}.@_currencyID`) || 'COP' };
  };

  const formatDate = (dateStr) => {
    if (!dateStr) return '';
    const d = new Date(dateStr);
    return d.toLocaleDateString('es-CO', { day: '2-digit', month: '2-digit', year: 'numeric' });
  };

  const formatTime = (timeStr) => {
    if (!timeStr) return '';
    return timeStr.substring(0, 5);
  };

  const issueDate = get(doc, 'cbc:IssueDate');
  const issueTime = get(doc, 'cbc:IssueTime');
  const docTypeCode = get(doc, 'cbc:InvoiceTypeCode.@_listID') || get(doc, 'cbc:InvoiceTypeCode') || '01';
  
  const typeLabels = {
    '01': 'Factura electrónica',
    '02': 'Factura de exportación',
    '03': 'Factura contingencia',
    '04': 'Nota de crédito electrónica',
    '05': 'Nota de débito electrónica',
    '06': 'Documento soporte'
  };
  const typeLabel = typeLabels[docTypeCode] || (isCreditNote ? 'Nota de crédito electrónica' : isDebitNote ? 'Nota de débito electrónica' : 'Factura electrónica');

  const supplier = doc['cac:AccountingSupplierParty']?.['cac:Party'] || {};
  const customer = doc['cac:AccountingCustomerParty']?.['cac:Party'] || {};
  
  const supplierParty = supplier['cac:PartyLegalEntity'] || supplier['cac:PartyIdentification']?.[0] || {};
  const customerParty = customer['cac:PartyLegalEntity'] || customer['cac:PartyIdentification']?.[0] || {};

  const supplierName = get(supplierParty, 'cbc:RegistrationName') || get(supplier, 'cac:PartyName.cbc:Name');
  const supplierNit = get(supplierParty, 'cbc:CompanyID') || get(supplier, 'cac:PartyIdentification.cbc:ID.@_schemeID') || get(supplier, 'cac:PartyIdentification.cbc:ID');
  const supplierAddress = get(supplier, 'cac:PostalAddress.cbc:StreetName') || get(supplier, 'cac:PostalAddress.cbc:CityName');
  const supplierCity = get(supplier, 'cac:PostalAddress.cbc:CityName');
  const supplierDepartment = get(supplier, 'cac:PostalAddress.cbc:CountrySubentity');
  const supplierPhone = get(supplier, 'cbc:Telephone');
  const supplierEmail = get(supplier, 'cbc:ElectronicMail');

  const customerName = get(customerParty, 'cbc:RegistrationName') || get(customer, 'cac:PartyName.cbc:Name');
  const customerNit = get(customerParty, 'cbc:CompanyID') || get(customer, 'cac:PartyIdentification.cbc:ID.@_schemeID') || get(customer, 'cac:PartyIdentification.cbc:ID');
  const customerAddress = get(customer, 'cac:PostalAddress.cbc:StreetName') || get(customer, 'cac:PostalAddress.cbc:CityName');
  const customerCity = get(customer, 'cac:PostalAddress.cbc:CityName');
  const customerDepartment = get(customer, 'cac:PostalAddress.cbc:CountrySubentity');
  const customerPhone = get(customer, 'cbc:Telephone');
  const customerEmail = get(customer, 'cbc:ElectronicMail');

  const docNumber = get(doc, 'cbc:ID');
  const cufe = get(doc, 'cbc:UUID') || get(doc, 'cac:Signature.cbc:ID') || '';
  
  const currency = get(doc, 'cbc:DocumentCurrencyCode') || 'COP';
  const paymentMeans = doc['cac:PaymentMeans']?.[0] || {};
  const paymentForm = get(paymentMeans, 'cbc:PaymentMeansCode') || '1';
  const paymentDueDate = get(paymentMeans, 'cbc:PaymentDueDate');
  
  const paymentForms = {
    '1': 'Contado',
    '2': 'Crédito',
    '3': 'Otros'
  };
  const paymentFormLabel = paymentForms[paymentForm] || paymentForm;

  const resolution = doc['cac:BillingReference']?.[0]?.['cac:InvoiceDocumentReference']?.[0] || {};
  const resolutionNumber = get(resolution, 'cbc:ID');
  const resolutionDate = get(resolution, 'cbc:IssueDate');

  const lines = doc['cac:InvoiceLine'] || [];
  const items = Array.isArray(lines) ? lines : [lines];

  const parsedItems = items.map((line, idx) => {
    const item = line['cac:Item'] || {};
    const price = line['cac:Price'] || {};
    const taxTotal = line['cac:TaxTotal']?.[0] || {};
    const taxSubtotal = taxTotal['cac:TaxSubtotal']?.[0] || {};
    
    return {
      index: idx + 1,
      description: get(item, 'cbc:Description') || get(item, 'cbc:Name') || 'Sin descripción',
      quantity: parseFloat(get(line, 'cbc:InvoicedQuantity') || '0'),
      unitPrice: getAmount(price, 'cbc:PriceAmount'),
      taxAmount: getAmount(taxSubtotal, 'cbc:TaxAmount'),
      taxPercent: parseFloat(get(taxSubtotal, 'cbc:Percent') || '0'),
      lineExtensionAmount: getAmount(line, 'cbc:LineExtensionAmount')
    };
  });

  const legalMonetaryTotal = doc['cac:LegalMonetaryTotal'] || {};
  const lineExtensionAmount = getAmount(legalMonetaryTotal, 'cbc:LineExtensionAmount');
  const taxExclusiveAmount = getAmount(legalMonetaryTotal, 'cbc:TaxExclusiveAmount');
  const taxInclusiveAmount = getAmount(legalMonetaryTotal, 'cbc:TaxInclusiveAmount');
  const payableAmount = getAmount(legalMonetaryTotal, 'cbc:PayableAmount');
  const allowanceTotalAmount = getAmount(legalMonetaryTotal, 'cbc:AllowanceTotalAmount');
  const chargeTotalAmount = getAmount(legalMonetaryTotal, 'cbc:ChargeTotalAmount');

  const taxTotals = doc['cac:TaxTotal'] || [];
  const taxes = Array.isArray(taxTotals) ? taxTotals : [taxTotals];
  const parsedTaxes = taxes.map(t => ({
    taxAmount: getAmount(t, 'cbc:TaxAmount'),
    taxSubtotal: (Array.isArray(t['cac:TaxSubtotal']) ? t['cac:TaxSubtotal'] : [t['cac:TaxSubtotal']]).map(st => ({
      amount: getAmount(st, 'cbc:TaxAmount'),
      percent: parseFloat(get(st, 'cbc:Percent') || '0'),
      category: get(st, 'cac:TaxCategory.cbc:ID') || 'IVA'
    }))
  }));

  return {
    typeLabel,
    typeCode: docTypeCode,
    isCreditNote,
    isDebitNote,
    number: docNumber,
    cufe,
    issueDate,
    issueTime,
    issueDateLabel: formatDate(issueDate),
    issueTimeLabel: formatTime(issueTime),
    currency,
    paymentForm: paymentFormLabel,
    paymentDueDate: formatDate(paymentDueDate),
    resolutionNumber,
    resolutionDate: formatDate(resolutionDate),
    supplier: {
      name: supplierName,
      nit: supplierNit,
      address: supplierAddress,
      city: supplierCity,
      department: supplierDepartment,
      phone: supplierPhone,
      email: supplierEmail
    },
    customer: {
      name: customerName,
      nit: customerNit,
      address: customerAddress,
      city: customerCity,
      department: customerDepartment,
      phone: customerPhone,
      email: customerEmail
    },
    items: parsedItems,
    totals: {
      subtotal: lineExtensionAmount,
      taxExclusive: taxExclusiveAmount,
      taxInclusive: taxInclusiveAmount,
      total: payableAmount,
      allowances: allowanceTotalAmount,
      charges: chargeTotalAmount
    },
    taxes: parsedTaxes
  };
}

async function generatePdf(view) {
  const { PDFDocument, StandardFonts, rgb } = await import('pdf-lib');
  
  const PRIMARY = rgb(15/255, 76/255, 129/255);
  const GRAY = rgb(107/255, 114/255, 128/255);
  const DARK = rgb(31/255, 41/255, 55/255);
  const LIGHT_BG = rgb(243/255, 246/255, 251/255);
  const WHITE = rgb(1, 1, 1);

  const pageWidth = 595.28;
  const pageHeight = 841.89;
  const margin = 40;
  const contentWidth = pageWidth - 2 * margin;
  let y = pageHeight - margin - 10;

  const pdfDoc = await PDFDocument.create();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const fontMono = await pdfDoc.embedFont(StandardFonts.Courier);

  const page = pdfDoc.addPage([pageWidth, pageHeight]);
  const drawText = (text, x, yPos, { font: f = font, size = 9, color = DARK, maxWidth, align = 'left' } = {}) => {
    if (maxWidth) {
      const words = text.split(' ');
      let line = '';
      let lineY = yPos;
      for (const word of words) {
        const testLine = line + (line ? ' ' : '') + word;
        const width = f.widthOfTextAtSize(testLine, size);
        if (width > maxWidth && line) {
          page.drawText(line, { x, y: lineY, size, font: f, color });
          line = word;
          lineY -= size * 1.3;
        } else {
          line = testLine;
        }
      }
      if (line) {
        page.drawText(line, { x, y: lineY, size, font: f, color });
      }
      return yPos - lineY + size * 1.3;
    } else {
      const width = f.widthOfTextAtSize(text, size);
      let drawX = x;
      if (align === 'right') drawX = x - width;
      if (align === 'center') drawX = x - width / 2;
      page.drawText(text, { x: drawX, y: yPos, size, font: f, color });
      return size * 1.3;
    }
  };

  const drawLine = (x1, y1, x2, y2, color = GRAY, thickness = 0.5) => {
    page.drawLine({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, thickness, color });
  };

  const drawRect = (x, yPos, w, h, color, fill = true) => {
    if (fill) {
      page.drawRectangle({ x, y: yPos, width: w, height: h, color });
    } else {
      page.drawRectangle({ x, y: yPos, width: w, height: h, borderColor: color, borderWidth: 0.5 });
    }
  };

  // 1) CABECERA
  const headerY = y;
  const leftX = margin;
  const rightX = pageWidth - margin;

  drawText(view.typeLabel, leftX, y, { font: fontBold, size: 14, color: PRIMARY });
  y -= 18;
  drawText(view.supplier.name || 'EMISOR', leftX, y, { font: fontBold, size: 10, color: DARK, maxWidth: contentWidth * 0.55 });
  y -= 13;
  drawText(`NIT: ${view.supplier.nit || '—'}`, leftX, y, { font, size: 9, color: GRAY });

  y = headerY;
  drawText('DOCUMENTO ELECTRÓNICO', rightX, y, { font: fontBold, size: 10, color: PRIMARY, align: 'right' });
  y -= 13;
  drawText(view.number || '—', rightX, y, { font: fontBold, size: 14, color: DARK, align: 'right' });
  y -= 18;
  drawText(`Fecha: ${view.issueDateLabel} ${view.issueTimeLabel}`, rightX, y, { font, size: 9, color: GRAY, align: 'right' });

  y = headerY - 42;
  drawLine(margin, y, pageWidth - margin, y, PRIMARY, 1.5);
  y -= 12;

  // 2) CAJA INFORMACIÓN GENERAL
  const boxH = 52;
  drawRect(margin, y - boxH, contentWidth, boxH, LIGHT_BG);
  
  const colW = contentWidth / 4;
  let boxX = margin + 8;
  let boxY = y - 14;
  
  drawText('FECHA DE EMISIÓN', boxX, boxY, { font: fontBold, size: 7, color: GRAY });
  drawText(view.issueDateLabel, boxX, boxY - 11, { font, size: 9, color: DARK });
  
  boxX += colW;
  drawText('MONEDA', boxX, boxY, { font: fontBold, size: 7, color: GRAY });
  drawText(view.currency, boxX, boxY - 11, { font, size: 9, color: DARK });
  
  boxX += colW;
  drawText('FORMA DE PAGO', boxX, boxY, { font: fontBold, size: 7, color: GRAY });
  drawText(view.paymentForm, boxX, boxY - 11, { font, size: 9, color: DARK });
  
  boxX += colW;
  drawText('CUFE', boxX, boxY, { font: fontBold, size: 7, color: GRAY });
  const cufeDisplay = view.cufe.length > 80 ? view.cufe.substring(0, 77) + '...' : view.cufe;
  drawText(cufeDisplay, boxX, boxY - 11, { font: fontMono, size: 7, color: DARK, maxWidth: colW - 16 });
  
  y -= boxH + 10;

  // 3) CAJAS EMISOR / ADQUIRIENTE
  const partyBoxW = (contentWidth - 10) / 2;
  const partyBoxH = 110;
  
  const drawPartyBox = (title, party, x, yPos) => {
    drawRect(x, yPos - partyBoxH, partyBoxW, partyBoxH, LIGHT_BG);
    drawText(title, x + 8, yPos - 14, { font: fontBold, size: 8, color: PRIMARY });
    
    let py = yPos - 28;
    const fields = [
      { label: 'Nombre:', value: party.name || '—' },
      { label: 'NIT:', value: party.nit || '—' },
      { label: 'Dirección:', value: party.address || '—' },
      { label: 'Ciudad/Depto:', value: `${party.city || '—'}${party.department ? ` / ${party.department}` : ''}` },
      { label: 'Teléfono:', value: party.phone || '—' },
      { label: 'Email:', value: party.email || '—' }
    ];
    
    for (const f of fields) {
      drawText(f.label, x + 8, py, { font: fontBold, size: 7, color: GRAY });
      drawText(f.value, x + 60, py, { font, size: 7, color: DARK, maxWidth: partyBoxW - 70 });
      py -= 13;
    }
  };

  drawPartyBox('EMISOR', view.supplier, margin, y);
  drawPartyBox('ADQUIRIENTE', view.customer, margin + partyBoxW + 10, y);
  y -= partyBoxH + 10;

  // 4) RESOLUCIÓN Y CONDICIONES DE PAGO
  const resBoxW = contentWidth * 0.65 - 5;
  const condBoxW = contentWidth * 0.35 - 5;
  const resBoxH = 45;
  
  drawRect(margin, y - resBoxH, resBoxW, resBoxH, LIGHT_BG);
  drawText('RESOLUCIÓN DE FACTURACIÓN DIAN', margin + 8, y - 14, { font: fontBold, size: 8, color: PRIMARY });
  drawText(`Número: ${view.resolutionNumber || '—'}`, margin + 8, y - 28, { font, size: 8, color: DARK });
  drawText(`Vigencia: ${view.resolutionDate || '—'}`, margin + 8, y - 40, { font, size: 8, color: DARK });
  
  const condX = margin + resBoxW + 10;
  drawRect(condX, y - resBoxH, condBoxW, resBoxH, LIGHT_BG);
  drawText('CONDICIONES DE PAGO', condX + 8, y - 14, { font: fontBold, size: 8, color: PRIMARY });
  drawText(`Medio: ${view.paymentForm}`, condX + 8, y - 28, { font, size: 8, color: DARK });
  if (view.paymentDueDate) {
    drawText(`Vence: ${view.paymentDueDate}`, condX + 8, y - 40, { font, size: 8, color: DARK });
  }
  y -= resBoxH + 12;

  // 5) TABLA DE ÍTEMS
  const tableHeaderH = 22;
  const rowHeight = 20;
  const colWidths = [30, contentWidth * 0.4, 55, 80, 55, 80];
  const colStarts = [margin];
  for (let i = 1; i < colWidths.length; i++) {
    colStarts[i] = colStarts[i-1] + colWidths[i-1];
  }
  const tableEndX = margin + contentWidth;

  // Header
  drawRect(margin, y - tableHeaderH, contentWidth, tableHeaderH, PRIMARY);
  const headers = ['#', 'DESCRIPCIÓN', 'CANT.', 'VR. UNITARIO', 'IVA', 'SUBTOTAL'];
  for (let i = 0; i < headers.length; i++) {
    drawText(headers[i], colStarts[i] + 4, y - 15, { font: fontBold, size: 8, color: WHITE });
  }
  y -= tableHeaderH;

  for (const item of view.items) {
    if (y < 120) {
      const newPage = pdfDoc.addPage([pageWidth, pageHeight]);
    }
    
    const rowY = y;
    const bgColor = view.items.indexOf(item) % 2 === 0 ? LIGHT_BG : WHITE;
    drawRect(margin, y - rowHeight, contentWidth, rowHeight, bgColor);
    
    drawText(String(item.index), colStarts[0] + 4, y - 14, { font, size: 8, color: DARK });
    
    const descMaxWidth = colWidths[1] - 8;
    drawText(item.description, colStarts[1] + 4, y - 14, { font, size: 7, color: DARK, maxWidth: descMaxWidth });
    
    drawText(item.quantity.toLocaleString('es-CO', { minimumFractionDigits: 2 }), colStarts[2] + 4, y - 14, { font, size: 8, color: DARK, align: 'right' });
    drawText(item.unitPrice.amount.toLocaleString('es-CO', { minimumFractionDigits: 2 }), colStarts[3] + 4, y - 14, { font, size: 8, color: DARK, align: 'right' });
    drawText(`${item.taxPercent}%`, colStarts[4] + 4, y - 14, { font, size: 8, color: DARK, align: 'center' });
    drawText(item.lineExtensionAmount.amount.toLocaleString('es-CO', { minimumFractionDigits: 2 }), colStarts[5] + 4, y - 14, { font, size: 8, color: DARK, align: 'right' });
    
    drawLine(margin, y - rowHeight, tableEndX, y - rowHeight, GRAY, 0.3);
    y -= rowHeight;
  }
  drawLine(margin, y, tableEndX, y, PRIMARY, 1);
  y -= 10;

  // 6) TOTALES
  const totalsX = pageWidth - margin - 180;
  const totalsY = y;
  let ty = totalsY;
  
  const drawTotalRow = (label, amount, isTotal = false) => {
    drawText(label, totalsX, ty, { font: isTotal ? fontBold : font, size: isTotal ? 11 : 9, color: isTotal ? PRIMARY : DARK });
    const amountStr = amount.amount.toLocaleString('es-CO', { minimumFractionDigits: 2 }) + ' ' + amount.currency;
    drawText(amountStr, totalsX + 175, ty, { font: isTotal ? fontBold : font, size: isTotal ? 11 : 9, color: isTotal ? PRIMARY : DARK, align: 'right' });
    ty -= isTotal ? 18 : 14;
  };

  drawTotalRow('Subtotal', view.totals.subtotal);
  
  for (const taxGroup of view.taxes) {
    for (const st of taxGroup.taxSubtotal) {
      if (st.amount.amount !== 0) {
        drawTotalRow(`${st.category} (${st.percent}%)`, st.amount);
      }
    }
  }
  
  if (view.totals.allowances.amount !== 0) {
    drawTotalRow('Descuentos', { amount: -view.totals.allowances.amount, currency: view.totals.allowances.currency });
  }
  if (view.totals.charges.amount !== 0) {
    drawTotalRow('Cargos', view.totals.charges);
  }
  
  drawLine(totalsX, ty + 4, totalsX + 175, ty + 4, PRIMARY, 1.5);
  ty -= 6;
  drawTotalRow('TOTAL', view.totals.total, true);
  y = ty - 10;

  // 7) QR Y PIE LEGAL
  const qrSize = 100;
  const qrX = margin;
  const qrY = y - qrSize;
  
  drawRect(qrX, qrY, qrSize, qrSize, LIGHT_BG, false);
  drawText('QR', qrX + qrSize/2 - 10, qrY + qrSize/2, { font: fontBold, size: 12, color: GRAY, align: 'center' });
  drawText('Código de', qrX + qrSize/2, qrY - 14, { font, size: 7, color: GRAY, align: 'center' });
  drawText('verificación', qrX + qrSize/2, qrY - 22, { font, size: 7, color: GRAY, align: 'center' });

  const legalX = qrX + qrSize + 15;
  const legalMaxW = contentWidth - qrSize - 15;
  
  drawText('Este documento es la representación gráfica de un documento electrónico válido.', legalX, y - 14, { font, size: 7, color: GRAY, maxWidth: legalMaxW });
  drawText(`Resolución DIAN: ${view.resolutionNumber || '—'} | Verifique en www.dian.gov.co con el CUFE: ${view.cufe}`, legalX, y - 30, { font, size: 7, color: GRAY, maxWidth: legalMaxW });

  const pdfBytes = await pdfDoc.save();
  return Buffer.from(pdfBytes);
}

function parseBatchInput(text) {
  const lines = text.trim().split(/\r?\n/);
  const results = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // Separador: tab, |, o múltiples espacios
    const parts = trimmed.split(/[\t|]+/).map(p => p.trim());
    if (parts.length >= 2) {
      results.push({ type: parts[0], cufe: parts[1] });
    } else if (parts.length === 1) {
      // Si solo hay una columna, asumir que es CUFE y usar tipo genérico
      results.push({ type: 'Factura electrónica', cufe: parts[0] });
    }
  }
  return results;
}

app.post('/api/download', async (req, res) => {
  try {
    const { token, environment, cufe, documentType, convertToPdf, batchInput, options } = req.body;
    
    if (!validateToken(token)) {
      return res.status(400).json({ error: 'Token inválido (mínimo 50 caracteres)' });
    }

    const client = createNextpymeClient(token, { environment, ...options });
    const downloads = [];

    const processCufe = async (cufeVal, typeVal) => {
      try {
        const xml = await downloadXml(client, cufeVal);
        const safeCufe = cufeVal.replace(/[^a-zA-Z0-9]/g, '_');
        // Sanitizar tipo para nombre de archivo
        const safeType = typeVal.replace(/[^a-zA-Z0-9áéíóúÁÉÍÓÚñÑ\s]/g, '').replace(/\s+/g, '_').substring(0, 30);
        const xmlFilename = `${safeType}_${safeCufe}.xml`;
        const xmlPath = join(DOWNLOADS_DIR, xmlFilename);
        writeFileSync(xmlPath, xml);
        
        let pdfPath = null;
        if (convertToPdf) {
          try {
            const view = parseInvoiceView(xml);
            const pdfBuffer = await generatePdf(view);
            const pdfFilename = `${safeType}_${safeCufe}.pdf`;
            pdfPath = join(DOWNLOADS_DIR, pdfFilename);
            writeFileSync(pdfPath, pdfBuffer);
          } catch (pdfErr) {
            console.error('Error generando PDF:', pdfErr);
          }
        }
        
        return { cufe: cufeVal, type: typeVal, xml: xmlFilename, pdf: pdfPath ? pdfPath.split('/').pop() : null, error: null };
      } catch (err) {
        console.error(`Error procesando CUFE ${cufeVal}:`, err);
        return { cufe: cufeVal, type: typeVal, xml: null, pdf: null, error: err.message };
      }
    };

    if (batchInput && batchInput.trim()) {
      const items = parseBatchInput(batchInput);
      console.log(`Procesando lote de ${items.length} documentos`);
      for (const item of items) {
        downloads.push(await processCufe(item.cufe, item.type));
      }
    } else if (cufe) {
      downloads.push(await processCufe(cufe, documentType));
    } else {
      return res.status(400).json({ error: 'Debe proporcionar CUFE o lote' });
    }

    res.json({ success: true, downloads });
  } catch (err) {
    console.error('Error:', err);
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Servidor corriendo en http://localhost:${PORT}`);
  console.log(`Archivos se guardan en: ${DOWNLOADS_DIR}`);
});
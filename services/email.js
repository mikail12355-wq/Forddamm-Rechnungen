const fs = require('fs');
const path = require('path');
const ejs = require('ejs');
const nodemailer = require('nodemailer');
const { PassThrough } = require('stream');
const generatePDF = require('./pdf');

const TEMPLATES = {
  invoice:  { file: 'invoice',  subject: inv => `Rechnung Nr. ${inv.invoice_number}` },
  reminder: { file: 'reminder', subject: inv => `Zahlungserinnerung – Rechnung Nr. ${inv.invoice_number}` },
  dunning:  { file: 'dunning',  subject: inv => `Mahnung – Rechnung Nr. ${inv.invoice_number}` },
};

const PREVIEW_DIR = path.join(__dirname, '..', 'data', 'email-previews');

const fmtEUR  = n => Number(n).toFixed(2).replace('.', ',') + ' €';
const fmtDate = d => d ? new Date(d).toLocaleDateString('de-DE') : '';

function isDryRun() {
  return !process.env.RESEND_API_KEY && !process.env.SMTP_HOST;
}

let transport = null;
function getTransport() {
  if (!transport) {
    transport = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT) || 465,
      secure: Number(process.env.SMTP_PORT) !== 587,
      auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
    });
  }
  return transport;
}

// Versand über Resends HTTP-API (statt SMTP). Manche PaaS-Hoster (u.a. Render
// Free-Tier, siehe README/Commit-Historie) blockieren ausgehendes SMTP auf
// Port 465/587 stillschweigend (die Verbindung hängt, statt einen Fehler zu
// werfen) — reines HTTPS auf Port 443 ist davon nicht betroffen. Wird
// verwendet, sobald RESEND_API_KEY gesetzt ist; SMTP bleibt als Alternative
// für andere Provider/Umgebungen erhalten.
async function sendViaResendApi({ to, from, replyTo, subject, html, pdfBuffer, filename }) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from, to: [to], reply_to: replyTo || undefined, subject, html,
      attachments: [{ filename, content: pdfBuffer.toString('base64') }],
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.message || `Resend-API-Fehler (HTTP ${res.status})`);
  return data;
}

// PDF-Erzeugung folgt exakt dem Muster aus routes/invoices.js (ZIP-Export):
// generatePDF schreibt in einen Stream, hier per PassThrough zu einem Buffer gesammelt.
function buildPdfBuffer(invoice, items, company) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const pt = new PassThrough();
    pt.on('data', chunk => chunks.push(chunk));
    pt.on('end', () => resolve(Buffer.concat(chunks)));
    pt.on('error', reject);
    generatePDF(invoice, items, pt, company);
  });
}

function buildTemplateData({ invoice, items, customer, company, reminderSent }) {
  const paymentTermDays = Number(process.env.PAYMENT_TERM_DAYS) || 30;
  const dueDate = new Date(new Date(invoice.date).getTime() + paymentTermDays * 86400000);
  const dunningFee = Number(process.env.DUNNING_FEE) || 0;

  const totalNetto  = items.reduce((s, i) => s + Number(i.quantity) * Number(i.unit_price), 0);
  const vatRate     = company?.vat_rate ?? 0.07;
  const totalBrutto = totalNetto * (1 + vatRate);

  return {
    invoice, customer, company, items,
    customerName: invoice.billing_name || invoice.customer_name || customer?.name || 'Kunde',
    totalNetto, totalBrutto, vatRate,
    paymentTermDays, dueDate, dunningFee, reminderSent: !!reminderSent,
    fmtEUR, fmtDate,
  };
}

async function renderEmail(type, templateData) {
  const tpl = TEMPLATES[type];
  if (!tpl) throw new Error(`Unbekannter E-Mail-Typ: ${type}`);
  const filePath = path.join(__dirname, '..', 'views', 'emails', `${tpl.file}.ejs`);
  const html = await ejs.renderFile(filePath, templateData);
  return { subject: tpl.subject(templateData.invoice), html };
}

// Für den Vorschau-Dialog: rendert Betreff + HTML, ohne PDF zu erzeugen oder zu senden.
async function previewInvoiceEmail({ type, invoice, items, customer, company, reminderSent }) {
  const templateData = buildTemplateData({ invoice, items, customer, company, reminderSent });
  const { subject, html } = await renderEmail(type, templateData);
  return { to: customer?.email || '', subject, html };
}

function writeDryRunFiles({ type, invoice, subject, html, pdfBuffer }) {
  fs.mkdirSync(PREVIEW_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const base = `${stamp}_${type}_rechnung-${invoice.invoice_number}`;
  const htmlPath = path.join(PREVIEW_DIR, `${base}.html`);
  const pdfPath  = path.join(PREVIEW_DIR, `${base}.pdf`);
  fs.writeFileSync(htmlPath, html, 'utf8');
  fs.writeFileSync(pdfPath, pdfBuffer);
  console.log(`[E-Mail-Versand] Dry-Run — "${subject}" nicht wirklich gesendet, gespeichert unter:\n  ${htmlPath}\n  ${pdfPath}`);
  return { htmlPath, pdfPath };
}

// Rendert, hängt die Rechnungs-PDF an und versendet (oder simuliert im Dry-Run).
// Gibt { status: 'sent'|'failed', to, subject, error? } zurück — nie eine Exception,
// damit der Aufrufer den invoice_emails-Eintrag immer konsistent schreiben kann.
async function sendInvoiceEmail({ type, invoice, items, customer, company, reminderSent }) {
  const to = customer?.email?.trim();
  if (!to) {
    return { status: 'failed', to: '', subject: '', error: 'Kunde hat keine E-Mail-Adresse hinterlegt.' };
  }

  const templateData = buildTemplateData({ invoice, items, customer, company, reminderSent });
  let rendered;
  try {
    rendered = await renderEmail(type, templateData);
  } catch (err) {
    return { status: 'failed', to, subject: '', error: 'E-Mail-Vorlage konnte nicht gerendert werden: ' + err.message };
  }

  let pdfBuffer;
  try {
    pdfBuffer = await buildPdfBuffer(invoice, items, company);
  } catch (err) {
    return { status: 'failed', to, subject: rendered.subject, error: 'Rechnungs-PDF konnte nicht erzeugt werden: ' + err.message };
  }

  if (isDryRun()) {
    writeDryRunFiles({ type, invoice, subject: rendered.subject, html: rendered.html, pdfBuffer });
    return { status: 'sent', to, subject: rendered.subject };
  }

  const from = `"${process.env.EMAIL_FROM_NAME || company?.name || 'Rechnungsversand'}" <${process.env.EMAIL_FROM_ADDRESS}>`;
  const filename = `Rechnung-${invoice.invoice_number}.pdf`;

  try {
    if (process.env.RESEND_API_KEY) {
      await sendViaResendApi({
        to, from, replyTo: process.env.EMAIL_REPLY_TO,
        subject: rendered.subject, html: rendered.html, pdfBuffer, filename,
      });
    } else {
      await getTransport().sendMail({
        from, to,
        replyTo: process.env.EMAIL_REPLY_TO || undefined,
        subject: rendered.subject,
        html: rendered.html,
        attachments: [{ filename, content: pdfBuffer }],
      });
    }
    return { status: 'sent', to, subject: rendered.subject };
  } catch (err) {
    return { status: 'failed', to, subject: rendered.subject, error: err.message };
  }
}

module.exports = { sendInvoiceEmail, previewInvoiceEmail, isDryRun };

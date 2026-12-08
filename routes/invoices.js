const express = require('express');
const router = express.Router();
const { PassThrough } = require('stream');
const archiver = require('archiver');
const generatePDF = require('../services/pdf');
const { sendInvoiceEmail, previewInvoiceEmail, isDryRun } = require('../services/email');

const EMAIL_TYPES = ['invoice', 'reminder', 'dunning'];

const w = fn => (req, res, next) => fn(req, res, next).catch(next);

// ─── LISTE ────────────────────────────────────────────────────────────────────
router.get('/', w(async (req, res) => {
  const db = req.db;
  const { search, sort = 'desc', status = 'all', year = 'all', period = 'all' } = req.query;
  const [result, yearsRes] = await Promise.all([
    queryInvoices(db, { search, sort, status, year, period }),
    db.execute("SELECT DISTINCT strftime('%Y', date) as y FROM invoices ORDER BY y DESC")
  ]);
  const years = yearsRes.rows.map(r => r.y).filter(Boolean);
  res.render('invoices/index', {
    title: 'Rechnungen', invoices: result.rows,
    search: search || '', sort, status, year, period, years
  });
}));

// ─── ZIP-EXPORT ───────────────────────────────────────────────────────────────
router.get('/export', w(async (req, res) => {
  const db = req.db;
  const { search, sort = 'desc', status = 'all', year = 'all', period = 'all' } = req.query;
  const listResult = await queryInvoices(db, { search, sort, status, year, period });
  const invRows = listResult.rows;

  if (invRows.length === 0) {
    req.flash('error', 'Keine Rechnungen für den gewählten Filter gefunden.');
    return res.redirect('/rechnungen');
  }

  const ids = invRows.map(r => r.id);
  const ph  = ids.map(() => '?').join(',');
  const [fullRes, itemsRes] = await Promise.all([
    db.execute(`
      SELECT i.*, c.name as customer_name, c.billing_name, c.billing_street, c.billing_zip, c.billing_city,
        c.delivery_name, c.delivery_street, c.delivery_zip, c.delivery_city
      FROM invoices i LEFT JOIN customers c ON c.id = i.customer_id
      WHERE i.id IN (${ph}) ORDER BY i.invoice_number ASC
    `, ids),
    db.execute(`
      SELECT * FROM invoice_items WHERE invoice_id IN (${ph}) ORDER BY invoice_id, sort_order
    `, ids)
  ]);

  const itemsByInvoice = {};
  for (const item of itemsRes.rows) {
    if (!itemsByInvoice[item.invoice_id]) itemsByInvoice[item.invoice_id] = [];
    itemsByInvoice[item.invoice_id].push(item);
  }

  const mNames = ['Jan','Feb','Maer','Apr','Mai','Jun','Jul','Aug','Sep','Okt','Nov','Dez'];
  const qNames = { Q1:'Q1_Jan-Maer', Q2:'Q2_Apr-Jun', Q3:'Q3_Jul-Sep', Q4:'Q4_Okt-Dez' };
  const parts = ['Rechnungen'];
  if (year   !== 'all') parts.push(year);
  if (period !== 'all') parts.push(period.startsWith('Q') ? qNames[period] : mNames[parseInt(period,10)-1]);
  if (status === 'paid') parts.push('Bezahlt');
  if (status === 'open') parts.push('Offen');
  const zipName = parts.join('-') + '.zip';

  const company = req.session.user?.company;
  const pdfBuffers = [];
  for (const invoice of fullRes.rows) {
    const items = itemsByInvoice[invoice.id] || [];
    const buf = await new Promise((resolve, reject) => {
      const chunks = [];
      const pt = new PassThrough();
      pt.on('data',  chunk => chunks.push(chunk));
      pt.on('end',   () => resolve(Buffer.concat(chunks)));
      pt.on('error', reject);
      generatePDF(invoice, items, pt, company);
    });
    pdfBuffers.push({ name: `Rechnung-${invoice.invoice_number}.pdf`, buf });
  }

  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${zipName}"`);

  const archive = archiver('zip', { zlib: { level: 6 } });
  archive.on('error', err => { console.error('Archiver error:', err); });
  archive.pipe(res);
  for (const { name, buf } of pdfBuffers) archive.append(buf, { name });
  archive.finalize();
}));

// ─── NEUE RECHNUNG ────────────────────────────────────────────────────────────
router.get('/neu', w(async (req, res) => {
  const db = req.db;
  const vatRate = req.session.user?.company?.vat_rate ?? 0.07;
  const [custRes, artRes, lastRes, pricesRes] = await Promise.all([
    db.execute('SELECT * FROM customers ORDER BY name'),
    db.execute('SELECT * FROM articles WHERE active = 1 ORDER BY name'),
    db.execute('SELECT MAX(invoice_number) as max FROM invoices'),
    db.execute('SELECT customer_id, article_id, unit_price FROM customer_prices')
  ]);
  const nextNumber = (Number(lastRes.rows[0].max) || 0) + 1;
  const today = new Date().toISOString().split('T')[0];
  res.render('invoices/new', {
    title: 'Neue Rechnung', customers: custRes.rows, articles: artRes.rows,
    nextNumber, today, editInvoice: null, editItems: [],
    customerPricesMap: buildPricesMap(pricesRes.rows), vatRate
  });
}));

router.post('/neu', w(async (req, res) => {
  const db = req.db;
  const { invoice_number, date, delivery_from, delivery_to,
          order_number, notes, delivery_contact, cost_center, item_name, item_qty, item_price,
          payment_method, customer_mode,
          manual_name, manual_street, manual_zip, manual_city } = req.body;
  let { customer_id } = req.body;

  if (!invoice_number || !date) {
    req.flash('error', 'Bitte alle Pflichtfelder ausfüllen.');
    return res.redirect('/rechnungen/neu');
  }

  // Manuell eingegebenen Kunden anlegen
  if (customer_mode === 'manual') {
    if (!manual_name?.trim()) {
      req.flash('error', 'Bitte einen Kundennamen eingeben.');
      return res.redirect('/rechnungen/neu');
    }
    const r = await db.execute(
      `INSERT INTO customers (name, billing_street, billing_zip, billing_city) VALUES (?, ?, ?, ?)`,
      [manual_name.trim(), manual_street?.trim() || '', manual_zip?.trim() || '', manual_city?.trim() || '']
    );
    customer_id = Number(r.lastInsertRowid);
  }

  if (!customer_id) {
    req.flash('error', 'Bitte einen Kunden auswählen oder manuell eingeben.');
    return res.redirect('/rechnungen/neu');
  }
  const existing = await db.execute('SELECT id FROM invoices WHERE invoice_number = ?', [+invoice_number]);
  if (existing.rows[0]) {
    req.flash('error', `Rechnung Nr. ${invoice_number} existiert bereits.`);
    return res.redirect('/rechnungen/neu');
  }
  const validItems = parseItems(item_name, item_qty, item_price);
  if (!validItems.length) {
    req.flash('error', 'Mindestens ein Artikel mit Menge und Preis erforderlich.');
    return res.redirect('/rechnungen/neu');
  }

  const invRes = await db.execute(
    `INSERT INTO invoices (invoice_number, date, delivery_from, delivery_to, customer_id, order_number, notes, delivery_contact, cost_center, payment_method)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [+invoice_number, date, delivery_from||'', delivery_to||'', +customer_id, order_number||'', notes||'', delivery_contact||'', cost_center||'', payment_method === 'cash' ? 'cash' : 'transfer']
  );
  const invoiceId = Number(invRes.lastInsertRowid);

  for (let i = 0; i < validItems.length; i++) {
    const it = validItems[i];
    await db.execute(
      'INSERT INTO invoice_items (invoice_id, article_name, quantity, unit_price, sort_order) VALUES (?, ?, ?, ?, ?)',
      [invoiceId, it.name, it.qty, it.price, i]
    );
  }
  req.flash('success', `Rechnung Nr. ${invoice_number} wurde erstellt.`);
  res.redirect(`/rechnungen/${invoiceId}`);
}));

// ─── EINZELNE RECHNUNG ────────────────────────────────────────────────────────
router.get('/:id', w(async (req, res) => {
  const db = req.db;
  const vatRate = req.session.user?.company?.vat_rate ?? 0.07;
  const [invRes, emailsRes] = await Promise.all([
    db.execute(`
      SELECT i.*, c.name as customer_name, c.email as customer_email, c.billing_name, c.billing_street, c.billing_zip, c.billing_city,
        c.delivery_name, c.delivery_street, c.delivery_zip, c.delivery_city
      FROM invoices i LEFT JOIN customers c ON c.id = i.customer_id WHERE i.id = ?
    `, [+req.params.id]),
    db.execute('SELECT * FROM invoice_emails WHERE invoice_id = ? ORDER BY sent_at DESC', [+req.params.id])
  ]);
  const invoice = invRes.rows[0];
  if (!invoice) { req.flash('error', 'Rechnung nicht gefunden.'); return res.redirect('/rechnungen'); }

  const itemsRes = await db.execute('SELECT * FROM invoice_items WHERE invoice_id = ? ORDER BY sort_order', [invoice.id]);
  const items = itemsRes.rows;
  const totalNetto = items.reduce((s, i) => s + Number(i.quantity) * Number(i.unit_price), 0);
  const ust = totalNetto * vatRate;
  res.render('invoices/view', {
    title: `Rechnung Nr. ${invoice.invoice_number}`, invoice, items,
    totalNetto, ust, totalBrutto: totalNetto + ust, vatRate,
    emails: emailsRes.rows, emailDryRun: isDryRun(),
    reminderSent: emailsRes.rows.some(e => e.type === 'reminder' && e.status === 'sent')
  });
}));

router.get('/:id/pdf', w(async (req, res) => {
  const db = req.db;
  const invRes = await db.execute(`
    SELECT i.*, c.name as customer_name, c.billing_name, c.billing_street, c.billing_zip, c.billing_city,
      c.delivery_name, c.delivery_street, c.delivery_zip, c.delivery_city
    FROM invoices i LEFT JOIN customers c ON c.id = i.customer_id WHERE i.id = ?
  `, [+req.params.id]);
  const invoice = invRes.rows[0];
  if (!invoice) return res.status(404).send('Rechnung nicht gefunden');

  const itemsRes = await db.execute('SELECT * FROM invoice_items WHERE invoice_id = ? ORDER BY sort_order', [invoice.id]);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename=Rechnung-${invoice.invoice_number}.pdf`);
  generatePDF(invoice, itemsRes.rows, res, req.session.user?.company);
}));

// ─── E-MAIL-VORSCHAU (Vorschau-Dialog vor dem Versand) ─────────────────────────
router.get('/:id/email-vorschau', w(async (req, res) => {
  const db = req.db;
  const { type } = req.query;
  if (!EMAIL_TYPES.includes(type)) return res.status(400).json({ error: 'Unbekannter E-Mail-Typ.' });

  const { invoice, items } = await loadInvoiceForEmail(db, req.params.id);
  if (!invoice) return res.status(404).json({ error: 'Rechnung nicht gefunden.' });

  const customer = { name: invoice.customer_name, email: invoice.customer_email };
  const company = req.session.user?.company;
  const reminderSent = await hasReminderBeenSent(db, req.params.id);
  try {
    const preview = await previewInvoiceEmail({ type, invoice, items, customer, company, reminderSent });
    res.json(preview);
  } catch (err) {
    res.status(500).json({ error: 'Vorschau konnte nicht erzeugt werden: ' + err.message });
  }
}));

// ─── E-MAIL SENDEN (Rechnung / Erinnerung / Mahnung) ───────────────────────────
router.post('/:id/email/senden', w(async (req, res) => {
  const db = req.db;
  const { type } = req.body;
  if (!EMAIL_TYPES.includes(type)) {
    req.flash('error', 'Unbekannter E-Mail-Typ.');
    return res.redirect(`/rechnungen/${req.params.id}`);
  }

  const { invoice, items } = await loadInvoiceForEmail(db, req.params.id);
  if (!invoice) { req.flash('error', 'Rechnung nicht gefunden.'); return res.redirect('/rechnungen'); }

  const customer = { name: invoice.customer_name, email: invoice.customer_email };
  const company = req.session.user?.company;
  const reminderSent = await hasReminderBeenSent(db, req.params.id);
  const result = await sendInvoiceEmail({ type, invoice, items, customer, company, reminderSent });

  await db.execute(
    `INSERT INTO invoice_emails (invoice_id, type, recipient, subject, status, error_message)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [+req.params.id, type, result.to || '', result.subject || '', result.status, result.error || '']
  );

  const labels = { invoice: 'Rechnung', reminder: 'Zahlungserinnerung', dunning: 'Mahnung' };
  if (result.status === 'sent') {
    req.flash('success', `${labels[type]} wurde an ${result.to} versendet${isDryRun() ? ' (Dry-Run — siehe Konsole/data/email-previews/)' : ''}.`);
  } else {
    req.flash('error', `${labels[type]} konnte nicht versendet werden: ${result.error}`);
  }
  res.redirect(`/rechnungen/${req.params.id}`);
}));

router.get('/:id/bearbeiten', w(async (req, res) => {
  const db = req.db;
  const vatRate = req.session.user?.company?.vat_rate ?? 0.07;
  const invRes = await db.execute(`
    SELECT i.*, c.name as customer_name FROM invoices i
    LEFT JOIN customers c ON c.id = i.customer_id WHERE i.id = ?
  `, [+req.params.id]);
  const invoice = invRes.rows[0];
  if (!invoice) { req.flash('error', 'Rechnung nicht gefunden.'); return res.redirect('/rechnungen'); }

  const [custRes, artRes, itemsRes, pricesRes] = await Promise.all([
    db.execute('SELECT * FROM customers ORDER BY name'),
    db.execute('SELECT * FROM articles WHERE active = 1 ORDER BY name'),
    db.execute('SELECT * FROM invoice_items WHERE invoice_id = ? ORDER BY sort_order', [invoice.id]),
    db.execute('SELECT customer_id, article_id, unit_price FROM customer_prices')
  ]);
  res.render('invoices/new', {
    title: 'Rechnung bearbeiten', customers: custRes.rows, articles: artRes.rows,
    nextNumber: invoice.invoice_number, today: invoice.date,
    editInvoice: invoice, editItems: itemsRes.rows,
    customerPricesMap: buildPricesMap(pricesRes.rows), vatRate
  });
}));

router.post('/:id/bearbeiten', w(async (req, res) => {
  const db = req.db;
  const { invoice_number, date, delivery_from, delivery_to, customer_id,
          order_number, notes, delivery_contact, cost_center, item_name, item_qty, item_price,
          payment_method } = req.body;

  const validItems = parseItems(item_name, item_qty, item_price);
  if (!validItems.length) {
    req.flash('error', 'Mindestens ein Artikel mit Menge und Preis erforderlich.');
    return res.redirect(`/rechnungen/${req.params.id}/bearbeiten`);
  }
  await db.execute(
    `UPDATE invoices SET invoice_number=?, date=?, delivery_from=?, delivery_to=?,
     customer_id=?, order_number=?, notes=?, delivery_contact=?, cost_center=?, payment_method=? WHERE id=?`,
    [+invoice_number, date, delivery_from||'', delivery_to||'', +customer_id,
     order_number||'', notes||'', delivery_contact||'', cost_center||'', payment_method === 'cash' ? 'cash' : 'transfer', +req.params.id]
  );
  await db.execute('DELETE FROM invoice_items WHERE invoice_id = ?', [+req.params.id]);
  for (let i = 0; i < validItems.length; i++) {
    const it = validItems[i];
    await db.execute(
      'INSERT INTO invoice_items (invoice_id, article_name, quantity, unit_price, sort_order) VALUES (?, ?, ?, ?, ?)',
      [+req.params.id, it.name, it.qty, it.price, i]
    );
  }
  req.flash('success', `Rechnung Nr. ${invoice_number} aktualisiert.`);
  res.redirect(`/rechnungen/${req.params.id}`);
}));

router.post('/:id/zahlung', w(async (req, res) => {
  const db = req.db;
  const invRes = await db.execute('SELECT paid FROM invoices WHERE id = ?', [+req.params.id]);
  const invoice = invRes.rows[0];
  if (!invoice) { req.flash('error', 'Rechnung nicht gefunden.'); return res.redirect('/rechnungen'); }
  const nowPaid = invoice.paid ? 0 : 1;
  const paidAt  = nowPaid ? new Date().toISOString().split('T')[0] : '';
  await db.execute('UPDATE invoices SET paid = ?, paid_at = ? WHERE id = ?', [nowPaid, paidAt, +req.params.id]);
  res.redirect(req.body.back || '/rechnungen');
}));

router.post('/:id/loeschen', w(async (req, res) => {
  const db = req.db;
  const invRes = await db.execute('SELECT invoice_number FROM invoices WHERE id = ?', [+req.params.id]);
  const invoice = invRes.rows[0];
  if (!invoice) { req.flash('error', 'Rechnung nicht gefunden.'); return res.redirect('/rechnungen'); }
  await db.execute('DELETE FROM invoices WHERE id = ?', [+req.params.id]);
  req.flash('success', `Rechnung Nr. ${invoice.invoice_number} gelöscht.`);
  res.redirect('/rechnungen');
}));

// ─── HILFSFUNKTIONEN ──────────────────────────────────────────────────────────
// Lädt Rechnung + Positionen für den E-Mail-Versand (Vorschau und Senden
// brauchen exakt dieselben Daten wie GET /:id).
async function loadInvoiceForEmail(db, id) {
  const invRes = await db.execute(`
    SELECT i.*, c.name as customer_name, c.email as customer_email, c.billing_name, c.billing_street, c.billing_zip, c.billing_city,
      c.delivery_name, c.delivery_street, c.delivery_zip, c.delivery_city
    FROM invoices i LEFT JOIN customers c ON c.id = i.customer_id WHERE i.id = ?
  `, [+id]);
  const invoice = invRes.rows[0];
  if (!invoice) return { invoice: null, items: [] };
  const itemsRes = await db.execute('SELECT * FROM invoice_items WHERE invoice_id = ? ORDER BY sort_order', [invoice.id]);
  return { invoice, items: itemsRes.rows };
}

async function hasReminderBeenSent(db, invoiceId) {
  const r = await db.execute(
    "SELECT 1 FROM invoice_emails WHERE invoice_id = ? AND type = 'reminder' AND status = 'sent' LIMIT 1",
    [+invoiceId]
  );
  return !!r.rows[0];
}

function queryInvoices(db, { search, sort = 'desc', status = 'all', year = 'all', period = 'all' }) {
  const order = sort === 'asc' ? 'ASC' : 'DESC';
  let sql = `
    SELECT i.id, i.invoice_number, i.date, i.delivery_from, i.delivery_to, i.order_number,
      i.paid, i.paid_at, c.name as customer_name,
      (SELECT SUM(ii.quantity * ii.unit_price) FROM invoice_items ii WHERE ii.invoice_id = i.id) as total_netto
    FROM invoices i LEFT JOIN customers c ON c.id = i.customer_id
  `;
  const args = [];
  const where = [];

  if (search) {
    where.push('(CAST(i.invoice_number AS TEXT) LIKE ? OR c.name LIKE ? OR i.order_number LIKE ?)');
    args.push(`%${search}%`, `%${search}%`, `%${search}%`);
  }
  if (status === 'paid') { where.push('i.paid = 1'); }
  if (status === 'open') { where.push('(i.paid = 0 OR i.paid IS NULL)'); }
  if (year !== 'all')    { where.push("strftime('%Y', i.date) = ?"); args.push(year); }
  if (period !== 'all') {
    const qMap = { Q1:['01','02','03'], Q2:['04','05','06'], Q3:['07','08','09'], Q4:['10','11','12'] };
    if (qMap[period]) {
      where.push(`strftime('%m', i.date) IN (${qMap[period].map(()=>'?').join(',')})`);
      args.push(...qMap[period]);
    } else {
      where.push("strftime('%m', i.date) = ?");
      args.push(period.padStart(2, '0'));
    }
  }
  if (where.length) sql += ' WHERE ' + where.join(' AND ');
  sql += ` ORDER BY i.invoice_number ${order}`;
  return db.execute(sql, args);
}

function buildPricesMap(rows) {
  const map = {};
  rows.forEach(r => {
    const cid = String(r.customer_id);
    if (!map[cid]) map[cid] = {};
    map[cid][String(r.article_id)] = r.unit_price;
  });
  return map;
}

function parseItems(item_name, item_qty, item_price) {
  const names  = Array.isArray(item_name)  ? item_name  : [item_name];
  const qtys   = Array.isArray(item_qty)   ? item_qty   : [item_qty];
  const prices = Array.isArray(item_price) ? item_price : [item_price];
  return names.map((n, i) => ({
    name:  n?.trim(),
    qty:   parseFloat(qtys[i])  || 0,
    price: parseFloat(String(prices[i]).replace(',', '.')) || 0
  // Negative Mengen und Preise sind erlaubt (z. B. Gutschrift/Ausgleich für eine Vorrechnung)
  })).filter(it => it.name && it.qty !== 0 && it.price !== 0);
}

module.exports = router;

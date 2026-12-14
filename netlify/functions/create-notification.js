const https  = require('https');
const crypto = require('crypto');
const { getStore, connectLambda } = require('@netlify/blobs');
let buildMexalCsv = null;
try { buildMexalCsv = require('./mexal-csv').buildMexalCsv; } catch (e) { console.error('mexal-csv non caricato:', e.message); }

async function consumePromo(code) {
  if (!code) return;
  try {
    const store = getStore('promos');
    const promo = await store.get(code, { type: 'json' });
    if (!promo) return;
    promo.usesCount = (promo.usesCount || 0) + 1;
    if (promo.maxUses != null && promo.usesCount >= promo.maxUses) promo.active = false;
    await store.setJSON(code, promo);
  } catch (e) { console.error('Promo consume error:', e.message); }
}

// Durable record of every completed order, written BEFORE we attempt PDF
// generation or email sending. This is the safety net: even if Brevo is
// down, the MOS PDF throws, or the process crashes mid-way, the order data
// itself (customer, products, totals, amount) is never lost — it's sitting
// in Blobs under the Stripe session id and can be replayed/looked up later.
async function saveOrderRecord(sessionId, record) {
  try {
    const store = getStore('orders');
    await store.setJSON(sessionId, record);
  } catch (e) { console.error('Order save error:', e.message); }
}

// ---------------------------------------------------------------------------
// Dati strutturati dell'ordine (per il CSV Mexal): arrivano come JSON, in un solo
// valore (order_data: vendite tablet e preventivi) oppure spezzati in order_data_0,1...
// (pagamenti Stripe, limite 500 caratteri per valore di metadata).
// ---------------------------------------------------------------------------
function readOrderData(m) {
  try {
    if (m.order_data) return JSON.parse(m.order_data);
    let j = '';
    for (let k = 0; m['order_data_' + k] !== undefined; k++) j += m['order_data_' + k];
    return j ? JSON.parse(j) : null;
  } catch (e) {
    return { _error: 'order_data illeggibile: ' + e.message };
  }
}

// Controlli di coerenza sui dati strutturati. Restituisce l'elenco dei problemi (vuoto = tutto ok).
// Non blocca mai l'ordine: se ci sono problemi finiscono nel record e in una mail di avviso.
function checkOrderData(od, amountPaid, paymentMethod, isQuote) {
  if (!od) return ['dati strutturati mancanti (order_data assente)'];
  if (od._error) return [od._error];
  const p = [];
  const lines = Array.isArray(od.lines) ? od.lines : [];
  if (!lines.length) p.push('nessuna riga prodotto');
  lines.forEach(function(l) {
    if (!l.code) p.push('riga senza codice Mexal: ' + (l.name || l.id));
    if (!(l.qty > 0)) p.push('quantita non valida: ' + (l.code || l.name || l.id));
  });
  const sum = lines.reduce(function(t, l) { return t + (Number(l.qty) || 0) * (Number(l.unit) || 0); }, 0);
  if (Math.abs(sum - Number(od.prodTotal)) > 0.02) p.push('somma righe ' + sum.toFixed(2) + ' diversa da prodTotal ' + od.prodTotal);
  if (!isQuote) {
    const calc = Number(od.prodTotal) - Number(od.discount || 0) + Number(od.duties || 0) + Number(od.shipping || 0);
    if (Math.abs(calc - Number(od.total)) > 0.02) p.push('prodotti-sconto+dazi+spedizione = ' + calc.toFixed(2) + ' diverso da total ' + od.total);
    const expectedPaid = paymentMethod === 'paypal' ? Math.round(Number(od.total) * 1.05 * 100) / 100 : Number(od.total);
    if (Math.abs(expectedPaid - Number(amountPaid)) > 0.02) p.push('totale atteso ' + expectedPaid.toFixed(2) + ' diverso dall importo incassato ' + amountPaid);
  }
  if (!od.customer || !od.customer.name || !od.customer.email) p.push('dati cliente incompleti');
  if (od.customer && od.customer.countryCode === 'IT' && !/^[A-Z0-9]{16}$/.test(od.customer.taxCode || '')) p.push('cliente italiano senza Codice Fiscale valido');
  if (od.customer && !od.customer.fiscalId) p.push('identificativo fiscale (fiscalId) mancante');
  [['cliente', od.customer], ['destinatario', od.shipTo]].forEach(function(x) {
    if (x[1] && x[1].countryCode === 'US' && !/^[A-Z]{2}$/.test(x[1].stateCode || '')) p.push('sigla stato USA mancante per ' + x[0] + ' (stato: ' + (x[1].state || 'vuoto') + ')');
  });
  return p;
}

// ---------------------------------------------------------------------------
// Numero ordine progressivo dell'app (per Mexal/CSV). NON e' il numero dello shop
// online (Passweb, #1469...): ha una sua numerazione, con lettera davanti:
//   T = ordine fatto dal tablet (direct_sale, "Paid at Farm")
//   A = ordine fatto dal cliente dall'app (carta di credito / PayPal)
// Un solo contatore per entrambe le lettere, parte da ORDER_SEQ_START.
// Protezioni contro i doppioni:
//   1. idempotenza: se l'ordine (stessa chiave) ha gia' un numero, si riusa quello;
//   2. ogni numero viene "prenotato" nello store order-numbers (numero -> ordine) PRIMA
//      di essere usato; se e' gia' prenotato da un altro ordine si passa al successivo;
//   3. la prenotazione e' condizionale (onlyIfNew, se la libreria lo supporta) e comunque, dopo,
//      si rilegge per verificare che sia proprio la nostra;
//   4. store a lettura "strong" (niente letture in ritardo);
//   5. se qualcosa va storto l'ordine NON si blocca: numero vuoto e mail di allarme.
// ---------------------------------------------------------------------------
const ORDER_SEQ_START = 1555; // 19/10/26: 1505-1554 bruciati da un ordine (rilettura Blobs vuota), si riparte da 1555

// Lettura "strong" richiede 'uncachedEdgeURL' nel contesto Blobs: su alcuni ambienti Netlify manca e la
// PRIMA lettura fallisce (16/10/26: 3 ordini senza numero). In quel caso si ripiega sullo store normale.
let strongReads = true;
function openStore(name) {
  if (!strongReads) return getStore(name);
  try { return getStore({ name: name, consistency: 'strong' }); }
  catch (e) { return getStore(name); }
}

async function allocateOrderNumber(orderKey, letter) {
  try { return await allocateOrderNumberOnce(orderKey, letter); }
  catch (e) {
    if (strongReads && /uncachedEdgeURL|strong consistency/i.test(String(e && e.message))) {
      console.error('Blobs: lettura strong non disponibile, riprovo con lettura normale');
      strongReads = false;
      return await allocateOrderNumberOnce(orderKey, letter);
    }
    throw e;
  }
}

async function allocateOrderNumberOnce(orderKey, letter) {
  const orders   = openStore('orders');
  const counters = openStore('counters');
  const claims   = openStore('order-numbers');

  const existing = await orders.get(orderKey, { type: 'json' });
  if (existing && existing.orderNumber) return existing.orderNumber;

  const seq = await counters.get('order-seq', { type: 'json' });
  let n = Math.max((seq && Number(seq.next)) || 0, ORDER_SEQ_START);
  let claimed = false;
  for (let i = 0; i < 300 && !claimed; i++, n++) {
    const prev = await claims.get(String(n));
    if (prev === orderKey) { claimed = true; break; }     // prenotato da noi in un tentativo precedente
    if (prev != null) continue;                           // occupato da un altro ordine
    // onlyIfNew: scrittura condizionale (libreria Blobs >= 10): se un altro ordine ha appena preso
    // lo stesso numero la scrittura viene rifiutata. Con la libreria 8.x l'opzione viene ignorata
    // e resta il solo controllo di rilettura qui sotto.
    const w = await claims.set(String(n), orderKey, { onlyIfNew: true });
    if (w && w.modified === false) continue;
    const check = await claims.get(String(n));
    // 19/10/26: con la lettura normale (fallback senza 'strong') la rilettura subito dopo la scrittura puo' tornare
    // vuota (cache): prima ogni numero veniva scartato e dopo 50 giri l'ordine restava senza numero. Ora si scarta
    // solo se la rilettura mostra un ALTRO ordine; se e' vuota si considera il numero nostro.
    if (check === orderKey || check == null) { claimed = true; break; }
  }
  if (!claimed) throw new Error('nessun numero libero trovato a partire da ' + (n - 300));
  await counters.setJSON('order-seq', { next: n + 1, updatedAt: new Date().toISOString() });
  return letter + n;
}

// ---------------------------------------------------------------------------
// CSV per l'import in Mexal (generatore: mexal-csv.js). Vengono allegati SOLO alle mail interne,
// insieme al MOS. In questa fase i CSV si controllano a mano: l'ordine non dipende mai da loro.
// ---------------------------------------------------------------------------
function romeDate() {
  try { return new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Rome' }); }
  catch (e) { return new Date().toISOString().slice(0, 10); }
}

// Nota mostrata nella mail interna. Attenzione: il CRM legge queste mail con delle espressioni regolari,
// quindi niente righe che comincino con Name/Email/Phone/Address e niente "Shipping (", "FINAL TOTAL", "3x ...".
// Avviso per chi inserisce l'ordine in Mexal: i pezzi appartengono a una Ciliegio Selection (sconto sulle righe).
function bundleNoteHtml(b) {
  if (!b) return '';
  const esc = function(x) { return String(x).replace(/[&<>]/g, function(c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]; }); };
  return '<div style="margin-top:16px;padding:10px 12px;background:#fff8e1;border:1px solid #e0b200;color:#7a5c00;font-size:12px;line-height:1.5">' +
    '<strong>OFFERTA ' + esc(b.name) + '</strong>: le righe di questo ordine sono i prodotti della Ciliegio Selection, ' +
    'venduti a prezzo speciale di ' + Number(b.price).toFixed(2) + ' EUR invece di ' + Number(b.listPrice).toFixed(2) + ' EUR ' +
    '(lo sconto e gia applicato su ogni riga). Niente altri sconti, omaggi o spedizione gratuita.</div>';
}

function mexalNoteHtml(mx) {
  return bundleNoteHtml(mx && mx.bundle) + mexalNoteHtmlBase(mx);
}

function mexalNoteHtmlBase(mx) {
  const box = function(bg, border, color, inner) {
    return '<div style="margin-top:16px;padding:10px 12px;background:' + bg + ';border:1px solid ' + border + ';color:' + color + ';font-size:12px;line-height:1.5">' + inner + '</div>';
  };
  if (!mx) return box('#fff8e1', '#e0b200', '#7a5c00', '<strong>CSV Mexal non generati</strong>: dati strutturati dell ordine mancanti.');
  if (mx.skipped) return '';
  const esc = function(t) { return String(t).replace(/[&<>]/g, function(c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]; }); };
  const sm = mx.summary || {};
  const fmt = function(n) { return (n === undefined || n === null || Number.isNaN(n)) ? 'n.d.' : (n > 0 ? '+' : '') + Number(n).toFixed(2); };
  const info = 'Zona fiscale ' + esc(sm.zone || '?') + ', listino ' + esc(sm.priceList || '?') + ', canale ' + esc(sm.channel || '?') +
    '. Abbuono prodotti ' + fmt(sm.abbuonoProducts) + ' EUR, abbuono spese ' + fmt(sm.abbuonoExpenses) + ' EUR.';
  if (mx.problems && mx.problems.length) {
    return box('#fdecea', '#d93025', '#8a1c14', '<strong>CSV Mexal con PROBLEMI</strong> (' + (mx.files || []).length + ' file allegati, da controllare a mano)<br>' +
      mx.problems.map(function(x) { return '&bull; ' + esc(x); }).join('<br>') + '<br>' + info);
  }
  return box('#e8f5e9', '#2e7d32', '#1b5e20', '<strong>CSV Mexal allegati</strong> (' + (mx.files || []).length + ' file). ' + info);
}

// Last-resort alert so a broken webhook doesn't fail silently. Deliberately
// minimal (no PDF, no template) so it has as few failure points as possible.
async function alertFailure(brevoKey, subject, details) {
  if (!brevoKey) return;
  try {
    const html = '<div style="font-family:Arial,sans-serif;max-width:600px">' +
      '<h2 style="color:#D4AF37">⚠️ CiliegioShop webhook error</h2>' +
      '<pre style="background:#f5f5f5;padding:12px;border-radius:4px;white-space:pre-wrap;font-size:12px">' +
      String(details).slice(0, 4000).replace(/[&<>]/g, function(c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]; }) +
      '</pre></div>';
    await sendEmail('shop@ilciliegio.com', 'Il Ciliegio', subject, html, brevoKey);
  } catch (e) { console.error('Alert send error:', e.message); }
}

// Guards against two customers producing the same shipment code (e.g. two
// "Sala" family members): appends 2, 3, ... until a free code is found, and
// persists the choice so later orders keep avoiding it.
async function uniqueShipmentCode(baseCode) {
  try {
    const store = getStore('shipment-codes');
    let code = baseCode;
    let n = 2;
    while (await store.get(code) != null) {
      code = baseCode + n;
      n++;
    }
    await store.set(code, new Date().toISOString());
    return code;
  } catch (e) {
    console.error('Shipment code dedup error:', e.message);
    return baseCode;
  }
}

function verifyStripeSignature(payload, sig, secret) {
  try {
    const parts = sig.split(',');
    let timestamp = '';
    const signatures = [];
    parts.forEach(function(p) {
      const kv = p.split('=');
      if (kv[0] === 't') timestamp = kv[1];
      if (kv[0] === 'v1') signatures.push(kv[1]);
    });
    const expected = crypto.createHmac('sha256', secret)
      .update(timestamp + '.' + payload).digest('hex');
    return signatures.some(function(s) { return s === expected; });
  } catch(e) { return false; }
}

// ---------------------------------------------------------------------------
// Mail al CLIENTE nella lingua scelta in fase d'ordine (orderData.lang: en/it/de/fr/es).
// La mail interna (shop@ / gmail) resta SEMPRE in inglese: il CRM la legge con espressioni regolari.
// ---------------------------------------------------------------------------
const MAIL_I18N = {
  en: {
    thanks: function(n) { return '\uD83C\uDF77 Thank you, ' + n + '!'; },
    paid: function(a, c, p) { return 'Your payment of <strong>' + a + ' ' + c + '</strong> via <strong>' + p + '</strong> has been confirmed. We will contact you shortly to arrange shipping.'; },
    quote: 'We received your order request. <strong>No payment has been taken.</strong> We will check whether we can ship to your address and contact you shortly with a shipping quote and a payment link.',
    customer: 'Customer', products: 'Products', orderNo: 'Order No.', name: 'Name', email: 'Email', phone: 'Phone',
    taxCode: 'Codice Fiscale', address: 'Address', payment: 'Payment', gift: 'FREE GIFT',
    payCard: 'Credit Card', payDirect: 'Direct Sale (Paid at Farm)', payQuote: 'Quote Requested (Not Paid)',
    tProducts: 'Products Total', tDiscount: 'Discount', tDuties: 'Import Duties', tExtra: 'Additional charges', tShipping: 'Shipping', tFinal: 'FINAL TOTAL',
    subjPaid: '\uD83C\uDF77 Order confirmed \u2014 Il Ciliegio Shop', subjQuote: '\uD83C\uDF77 Order request received \u2014 Il Ciliegio Shop'
  },
  it: {
    thanks: function(n) { return '\uD83C\uDF77 Grazie, ' + n + '!'; },
    paid: function(a, c, p) { return 'Il tuo pagamento di <strong>' + a + ' ' + c + '</strong> tramite <strong>' + p + '</strong> \u00E8 stato confermato. Ti contatteremo a breve per organizzare la spedizione.'; },
    quote: 'Abbiamo ricevuto la tua richiesta d\'ordine. <strong>Nessun pagamento \u00E8 stato effettuato.</strong> Verificheremo se possiamo spedire al tuo indirizzo e ti contatteremo a breve con un preventivo di spedizione e un link di pagamento.',
    customer: 'Cliente', products: 'Prodotti', orderNo: 'N. ordine', name: 'Nome', email: 'Email', phone: 'Telefono',
    taxCode: 'Codice Fiscale', address: 'Indirizzo', payment: 'Pagamento', gift: 'OMAGGIO',
    payCard: 'Carta di credito', payDirect: 'Vendita diretta (pagato in azienda)', payQuote: 'Preventivo richiesto (non pagato)',
    tProducts: 'Totale prodotti', tDiscount: 'Sconto', tDuties: 'Dazi di importazione', tExtra: 'Spese aggiuntive', tShipping: 'Spedizione', tFinal: 'TOTALE FINALE',
    subjPaid: '\uD83C\uDF77 Ordine confermato \u2014 Il Ciliegio Shop', subjQuote: '\uD83C\uDF77 Richiesta d\'ordine ricevuta \u2014 Il Ciliegio Shop'
  },
  de: {
    thanks: function(n) { return '\uD83C\uDF77 Vielen Dank, ' + n + '!'; },
    paid: function(a, c, p) { return 'Ihre Zahlung von <strong>' + a + ' ' + c + '</strong> per <strong>' + p + '</strong> wurde best\u00E4tigt. Wir melden uns in K\u00FCrze, um den Versand zu organisieren.'; },
    quote: 'Wir haben Ihre Bestellanfrage erhalten. <strong>Es wurde noch keine Zahlung abgebucht.</strong> Wir pr\u00FCfen, ob wir an Ihre Adresse liefern k\u00F6nnen, und melden uns in K\u00FCrze mit einem Versandangebot und einem Zahlungslink.',
    customer: 'Kunde', products: 'Produkte', orderNo: 'Bestellnr.', name: 'Name', email: 'E-Mail', phone: 'Telefon',
    taxCode: 'Codice Fiscale', address: 'Adresse', payment: 'Zahlung', gift: 'GESCHENK',
    payCard: 'Kreditkarte', payDirect: 'Direktverkauf (im Betrieb bezahlt)', payQuote: 'Angebot angefragt (nicht bezahlt)',
    tProducts: 'Produkte gesamt', tDiscount: 'Rabatt', tDuties: 'Einfuhrzoll', tExtra: 'Zus\u00E4tzliche Geb\u00FChren', tShipping: 'Versand', tFinal: 'GESAMTSUMME',
    subjPaid: '\uD83C\uDF77 Bestellung best\u00E4tigt \u2014 Il Ciliegio Shop', subjQuote: '\uD83C\uDF77 Bestellanfrage erhalten \u2014 Il Ciliegio Shop'
  },
  fr: {
    thanks: function(n) { return '\uD83C\uDF77 Merci, ' + n + ' !'; },
    paid: function(a, c, p) { return 'Votre paiement de <strong>' + a + ' ' + c + '</strong> par <strong>' + p + '</strong> a bien \u00E9t\u00E9 confirm\u00E9. Nous vous contacterons sous peu pour organiser l\'exp\u00E9dition.'; },
    quote: 'Nous avons bien re\u00E7u votre demande de commande. <strong>Aucun paiement n\'a \u00E9t\u00E9 effectu\u00E9.</strong> Nous v\u00E9rifierons si nous pouvons exp\u00E9dier \u00E0 votre adresse et vous contacterons sous peu avec un devis d\'exp\u00E9dition et un lien de paiement.',
    customer: 'Client', products: 'Produits', orderNo: 'N\u00B0 de commande', name: 'Nom', email: 'E-mail', phone: 'T\u00E9l\u00E9phone',
    taxCode: 'Codice Fiscale', address: 'Adresse', payment: 'Paiement', gift: 'CADEAU',
    payCard: 'Carte de cr\u00E9dit', payDirect: 'Vente directe (pay\u00E9 \u00E0 l\'exploitation)', payQuote: 'Devis demand\u00E9 (non pay\u00E9)',
    tProducts: 'Total produits', tDiscount: 'Remise', tDuties: 'Droits d\'importation', tExtra: 'Frais supplémentaires', tShipping: 'Exp\u00E9dition', tFinal: 'TOTAL FINAL',
    subjPaid: '\uD83C\uDF77 Commande confirm\u00E9e \u2014 Il Ciliegio Shop', subjQuote: '\uD83C\uDF77 Demande de commande re\u00E7ue \u2014 Il Ciliegio Shop'
  },
  es: {
    thanks: function(n) { return '\uD83C\uDF77 \u00A1Gracias, ' + n + '!'; },
    paid: function(a, c, p) { return 'Su pago de <strong>' + a + ' ' + c + '</strong> mediante <strong>' + p + '</strong> ha sido confirmado. Nos pondremos en contacto con usted en breve para organizar el env\u00EDo.'; },
    quote: 'Hemos recibido su solicitud de pedido. <strong>No se ha realizado ning\u00FAn pago.</strong> Comprobaremos si podemos enviar a su direcci\u00F3n y nos pondremos en contacto con usted en breve con un presupuesto de env\u00EDo y un enlace de pago.',
    customer: 'Cliente', products: 'Productos', orderNo: 'N.\u00BA de pedido', name: 'Nombre', email: 'Correo electr\u00F3nico', phone: 'Tel\u00E9fono',
    taxCode: 'Codice Fiscale', address: 'Direcci\u00F3n', payment: 'Pago', gift: 'REGALO',
    payCard: 'Tarjeta de cr\u00E9dito', payDirect: 'Venta directa (pagado en la finca)', payQuote: 'Presupuesto solicitado (no pagado)',
    tProducts: 'Total productos', tDiscount: 'Descuento', tDuties: 'Aranceles de importaci\u00F3n', tExtra: 'Gastos adicionales', tShipping: 'Env\u00EDo', tFinal: 'TOTAL FINAL',
    subjPaid: '\uD83C\uDF77 Pedido confirmado \u2014 Il Ciliegio Shop', subjQuote: '\uD83C\uDF77 Solicitud de pedido recibida \u2014 Il Ciliegio Shop'
  }
};

function mailLangOf(od) {
  return od && !od._error && MAIL_I18N[od.lang] ? od.lang : 'en';
}

// Righe prodotto per il cliente: stesso testo della riga inglese ("3x NOME (EUR 12.00)") ma con il nome tradotto
// (campo nl di ogni riga di orderData, scritto dallo shop) e "FREE GIFT" nella lingua scelta.
// Se qualcosa non torna (numero di righe o quantita') resta la riga inglese originale.
function localizeProductLines(products, od, lang) {
  if (lang === 'en' || !od || od._error || !Array.isArray(od.lines) || od.lines.length !== products.length) return products;
  const L = MAIL_I18N[lang];
  return products.map(function(row, i) {
    const m = /^(\d+)x\s([\s\S]*?)\s\(([^()]*)\)$/.exec(row);
    const line = od.lines[i];
    if (!m || !line || Number(m[1]) !== Number(line.qty)) return row;
    const name = line.nl || m[2];
    return m[1] + 'x ' + name + ' (' + (m[3] === 'FREE GIFT' ? L.gift : m[3]) + ')';
  });
}

function localizeTotalRow(t, L) {
  return t.replace(/^Products Total:/, L.tProducts + ':')
    .replace(/^Discount \(/, L.tDiscount + ' (')
    .replace(/^Import Duties \(/, L.tDuties + ' (')
    .replace(/^Additional charges:/, (L.tExtra || 'Additional charges') + ':')
    .replace(/^Shipping \(/, L.tShipping + ' (')
    .replace(/^FINAL TOTAL:/, L.tFinal + ':');
}

// Commissione PayPal (+5%): il cliente paga piu' del totale mostrato nello shop. Nei totali della mail
// aggiungiamo la riga neutra "Additional charges" (mai la parola PayPal ne' la percentuale: la mail e' identica
// per noi e per il cliente) e il FINAL TOTAL diventa l'importo realmente incassato.
function addPaypalFeeToTotals(totals, fee, paid) {
  if (!totals || !(fee > 0)) return totals;
  const rows = totals.split('|');
  const out = [];
  rows.forEach(function(r) {
    if (r.indexOf('FINAL TOTAL') >= 0) {
      out.push('Additional charges: \u20AC' + fee.toFixed(2));
      out.push('FINAL TOTAL: \u20AC' + Number(paid).toFixed(2));
    } else out.push(r);
  });
  return out.join('|');
}

// Indirizzo per le mail degli ordini USA: via, CAP, citta', stato, sigla, paese (senza la contea).
// Per gli altri paesi si lascia l'indirizzo com'era.
function emailAddressOf(od, fallback) {
  try {
    const a = od && !od._error ? (od.shipTo || od.customer) : null;
    if (!a || a.countryCode !== 'US') return fallback;
    const parts = [a.address, a.zip, a.city, a.state, a.stateCode, a.country].map(function(x) { return String(x || '').trim().toUpperCase(); }).filter(Boolean);
    return parts.length >= 5 ? parts.join(', ') : fallback;
  } catch (e) { return fallback; }
}

function buildEmailHtml(isShop, customerName, customerEmail, customerPhone, customerAddress, paymentLabel, amount, currency, orderProducts, orderTotals, isQuote, customerTaxCode, orderNumber, mexalNote, lang, marketingConsent) {
  var gold = '#D4AF37';
  var L = (!isShop && MAIL_I18N[lang]) || MAIL_I18N.en;

  var products = orderProducts ? orderProducts.split('|').map(function(p){ return p.trim(); }).filter(Boolean) : [];
  var totals = orderTotals ? orderTotals.split('|').map(function(t){ return t.trim(); }).filter(Boolean) : [];

  var header = '<div style="background:#111;padding:24px 20px;text-align:center">' +
    '<div style="color:' + gold + ';font-size:24px;font-weight:bold;letter-spacing:3px;font-family:Georgia,serif">IL CILIEGIO</div>' +
    '<div style="color:#888;font-size:11px;letter-spacing:4px;margin-top:4px">AZIENDA AGRICOLA</div>' +
    '</div>';

  var title = isQuote
    ? (isShop
        ? '<h2 style="color:' + gold + ';font-size:18px;margin:0 0 4px 0">🔔 New Order Request — No Payment Yet</h2>' +
          '<p style="color:#666;font-size:12px;margin:0 0 20px 0">We have no shipping rate for this country. Check feasibility, then contact the customer with a quote and a payment link.</p>'
        : '<h2 style="color:' + gold + ';font-size:18px;margin:0 0 8px 0">' + L.thanks(customerName) + '</h2>' +
          '<p style="color:#555;font-size:13px;margin:0 0 20px 0">' + L.quote + '</p>')
    : isShop
      ? '<h2 style="color:' + gold + ';font-size:18px;margin:0 0 4px 0">🍷 New Paid Order</h2>' +
        '<p style="color:#666;font-size:12px;margin:0 0 20px 0">This order has been paid — please prepare and ship it.</p>'
      : '<h2 style="color:' + gold + ';font-size:18px;margin:0 0 8px 0">' + L.thanks(customerName) + '</h2>' +
        '<p style="color:#555;font-size:13px;margin:0 0 20px 0">' + L.paid(amount, currency, paymentLabel) + '</p>';

  var customerRows =
    (isShop && orderNumber ? '<tr><td style="padding:6px 12px;font-size:13px;border-bottom:1px solid #eee;width:120px"><strong>' + L.orderNo + '</strong></td><td style="padding:6px 12px;font-size:13px;border-bottom:1px solid #eee"><strong>' + orderNumber + '</strong></td></tr>' : '') +
    '<tr><td style="padding:6px 12px;font-size:13px;border-bottom:1px solid #eee;width:120px"><strong>' + L.name + '</strong></td><td style="padding:6px 12px;font-size:13px;border-bottom:1px solid #eee">' + customerName + '</td></tr>' +
    '<tr><td style="padding:6px 12px;font-size:13px;border-bottom:1px solid #eee"><strong>' + L.email + '</strong></td><td style="padding:6px 12px;font-size:13px;border-bottom:1px solid #eee">' + customerEmail + '</td></tr>' +
    (customerPhone ? '<tr><td style="padding:6px 12px;font-size:13px;border-bottom:1px solid #eee"><strong>' + L.phone + '</strong></td><td style="padding:6px 12px;font-size:13px;border-bottom:1px solid #eee">' + customerPhone + '</td></tr>' : '') +
    (customerTaxCode ? '<tr><td style="padding:6px 12px;font-size:13px;border-bottom:1px solid #eee"><strong>' + L.taxCode + '</strong></td><td style="padding:6px 12px;font-size:13px;border-bottom:1px solid #eee">' + customerTaxCode + '</td></tr>' : '') +
    (customerAddress ? '<tr><td style="padding:6px 12px;font-size:13px;border-bottom:1px solid #eee"><strong>' + L.address + '</strong></td><td style="padding:6px 12px;font-size:13px;border-bottom:1px solid #eee">' + customerAddress + '</td></tr>' : '') +
    '<tr><td style="padding:6px 12px;font-size:13px"><strong>' + L.payment + '</strong></td><td style="padding:6px 12px;font-size:13px">' + (isQuote ? '⏳ ' : '✅ ') + paymentLabel + '</td></tr>' +
    // Solo nella mail interna: il CRM la legge (v136). Riga in coda, etichetta senza parole che le regex del CRM cercano.
    (isShop ? '<tr><td style="padding:6px 12px;font-size:13px;border-top:1px solid #eee"><strong>Marketing consent</strong></td><td style="padding:6px 12px;font-size:13px;border-top:1px solid #eee">' + (/^yes\|/.test(marketingConsent || '') ? 'YES | ' + String(marketingConsent).split('|').slice(1).join(' | ') : 'NO') + '</td></tr>' : '');

  var productRows = products.map(function(p) {
    return '<tr><td style="padding:7px 12px;font-size:13px;border-bottom:1px solid #f5f5f5">' + p + '</td></tr>';
  }).join('');

  var totalRows = totals.map(function(t) {
    var isFinal = t.indexOf('FINAL TOTAL') >= 0;
    return '<tr><td style="padding:6px 12px;font-size:' + (isFinal ? '15' : '13') + 'px;' +
      (isFinal ? 'font-weight:bold;color:' + gold : 'color:#444') + '">' + localizeTotalRow(t.replace(/\*/g, ''), L) + '</td></tr>';
  }).join('');

  var body = '<div style="padding:24px 20px;font-family:Arial,sans-serif">' +
    title +
    '<div style="margin-bottom:20px">' +
    '<div style="background:' + gold + ';color:#000;font-size:11px;font-weight:bold;padding:6px 12px;letter-spacing:1px;text-transform:uppercase">' + L.customer + '</div>' +
    '<table style="width:100%;border-collapse:collapse;border:1px solid #eee">' + customerRows + '</table>' +
    '</div>' +
    '<div style="margin-bottom:16px">' +
    '<div style="background:' + gold + ';color:#000;font-size:11px;font-weight:bold;padding:6px 12px;letter-spacing:1px;text-transform:uppercase">' + L.products + '</div>' +
    '<table style="width:100%;border-collapse:collapse;border:1px solid #eee">' + productRows + '</table>' +
    '</div>' +
    (totalRows ? '<div><table style="width:100%;border-collapse:collapse;border:1px solid #eee">' + totalRows + '</table></div>' : '') +
    (isShop && mexalNote ? mexalNote : '') +
    '</div>';

  var footer = '<div style="background:#f5f5f5;padding:12px;text-align:center;font-size:11px;color:#888;border-top:2px solid ' + gold + '">' +
    'Il Ciliegio — Azienda Agricola | <a href="mailto:shop@ilciliegio.com" style="color:' + gold + '">shop@ilciliegio.com</a></div>';

  return '<div style="max-width:600px;margin:0 auto;border:1px solid #ddd;border-radius:4px;overflow:hidden">' +
    header + body + footer + '</div>';
}

function buildClubEventHtml(title, facts) {
  var gold = '#D4AF37';
  var rows = Object.keys(facts).map(function(k) {
    return '<tr><td style="padding:6px 12px;font-size:13px;border-bottom:1px solid #eee;width:140px"><strong>' + k + '</strong></td>' +
      '<td style="padding:6px 12px;font-size:13px;border-bottom:1px solid #eee">' + (facts[k] || '—') + '</td></tr>';
  }).join('');
  return '<div style="max-width:600px;margin:0 auto;border:1px solid #ddd;border-radius:4px;overflow:hidden;font-family:Arial,sans-serif">' +
    '<div style="background:#111;padding:24px 20px;text-align:center">' +
    '<div style="color:' + gold + ';font-size:24px;font-weight:bold;letter-spacing:3px;font-family:Georgia,serif">IL CILIEGIO</div>' +
    '<div style="color:#888;font-size:11px;letter-spacing:4px;margin-top:4px">WINE CLUB</div></div>' +
    '<div style="padding:24px 20px">' +
    '<h2 style="color:' + gold + ';font-size:17px;margin:0 0 16px 0">' + title + '</h2>' +
    '<table style="width:100%;border-collapse:collapse;border:1px solid #eee">' + rows + '</table></div>' +
    '<div style="background:#f5f5f5;padding:12px;text-align:center;font-size:11px;color:#888;border-top:2px solid ' + gold + '">' +
    'Il Ciliegio — Azienda Agricola | <a href="mailto:shop@ilciliegio.com" style="color:' + gold + '">shop@ilciliegio.com</a></div></div>';
}

function sendEmail(toEmail, toName, subject, html, brevoKey, attachment) {
  return new Promise(function(resolve) {
    const data = {
      sender:      { name: 'Il Ciliegio Shop', email: 'luca@sienawine.it' },
      to:          [{ email: toEmail, name: toName }],
      subject:     subject,
      htmlContent: html
    };
    const atts = (Array.isArray(attachment) ? attachment : [attachment]).filter(Boolean);
    if (atts.length) data.attachment = atts;
    const payload = JSON.stringify(data);
    const options = {
      hostname: 'api.brevo.com',
      path:     '/v3/smtp/email',
      method:   'POST',
      headers:  { 'api-key': brevoKey, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
    };
    const req = https.request(options, function(res) {
      let d = '';
      res.on('data', function(c) { d += c; });
      res.on('end', function() { console.log('Email to', toEmail, ':', res.statusCode); resolve(); });
    });
    req.on('error', function(e) { console.error('Email error:', e.message); resolve(); });
    req.write(payload);
    req.end();
  });
}

function safeText(s) {
  return String(s || '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\x20-\x7E€]/g, '?');
}

async function buildMosPdf(customerName, customerEmail, customerPhone, customerAddress, orderProducts, orderTotals) {
  const { PDFDocument, StandardFonts, PDFName } = require('pdf-lib');
  const mosTemplateBase64 = require('./mos-template');

  // Name → firstName, lastName, shipment code (PATTAROL)
  const nameParts = customerName.trim().split(/\s+/);
  const lastName  = nameParts.length > 1 ? nameParts[nameParts.length - 1] : nameParts[0];
  const firstName = nameParts.length > 1 ? nameParts.slice(0, -1).join(' ') : '';
  const baseShipmentCode = (lastName + (firstName ? firstName[0] : '')).toUpperCase().replace(/[^A-Z0-9]/g, '');
  const shipmentCode = await uniqueShipmentCode(baseShipmentCode);

  // Address: "Via Roma 1, 53100 Siena, Italy" or "Via Roma 1, 53100 Siena, Italy (SI)"
  let street = '', zip = '', city = '', stateCountry = '';
  if (customerAddress) {
    const parts = customerAddress.split(/,\s*/);
    street = parts[0] || '';
    if (parts.length >= 2) {
      const m = parts[1].trim().match(/^(\d[\d-]*\d|\d)\s+(.+)$/);
      if (m) { zip = m[1]; city = m[2]; }
      else   { city = parts[1].trim(); }
    }
    if (parts.length >= 3) stateCountry = parts.slice(2).join(', ').trim();
  }

  // Products: "3x Brunello 2018 (€87.00)|1x Rosso 2020 (€28.00)"
  const products = (orderProducts || '').split('|').map(function(p) {
    p = p.trim();
    const m = p.match(/^(\d+)x\s+(.*?)\s*\(([^)]*)\)\s*$/);
    if (!m) return null;
    const qty = parseInt(m[1]);
    const unitPrice = m[3].startsWith('€') ? parseFloat(m[3].slice(1)) || 0 : 0;
    return { qty: qty, name: m[2], price: m[3], lineValue: qty * unitPrice };
  }).filter(Boolean);
  // Lo stesso prodotto allo stesso prezzo (ad es. in due Ciliegio Selection diverse) e' una riga sola sul MOS:
  // il modulo ha 8 righe e questo evita di finire inutilmente nella riga "resto".
  const mergedProducts = [];
  products.forEach(function(p) {
    const m = mergedProducts.find(function(x) { return x.name === p.name && x.price === p.price; });
    if (m) { m.qty += p.qty; m.lineValue += p.lineValue; } else mergedProducts.push(Object.assign({}, p));
  });
  products.length = 0;
  mergedProducts.forEach(function(p) { products.push(p); });

  // Shipping type and cost from totals
  let shippingType = 'STANDARD', shippingCost = '0.00';
  (orderTotals || '').split('|').forEach(function(t) {
    if (!/shipping/i.test(t)) return;
    const tm = t.match(/Shipping\s*\(([^)]+)\)/i);
    if (tm) shippingType = /express/i.test(tm[1]) ? 'EXPRESS 30' : 'STANDARD';
    const pm = t.match(/€([\d.]+)/);
    if (pm) shippingCost = pm[1];
  });

  // Number of cartons: 6 bottles per carton
  const totalBottles = products.reduce(function(s, p) { return s + p.qty; }, 0);
  const cartons = Math.max(1, Math.ceil(totalBottles / 6));

  // Adjust shipping cost for MOS: -5€ for 3 or 6 bottles, -10€ for all other quantities
  const shippingDeduction = (totalBottles === 3 || totalBottles === 6) ? 5 : 10;
  shippingCost = Math.max(0, parseFloat(shippingCost) - shippingDeduction).toFixed(2);

  // Load the real Fieramente MOS form and fill its fields directly
  const pdfDoc  = await PDFDocument.load(Buffer.from(mosTemplateBase64, 'base64'));
  const measureFont = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const form    = pdfDoc.getForm();

  // Shrinks the font (down to a floor) so the value fits the field's own width,
  // since these single-line fields don't wrap and would otherwise overflow the box.
  const setTxt = function(fieldName, value, size) {
    const field = form.getTextField(fieldName);
    const text  = safeText(value || '');
    const maxW  = field.acroField.getWidgets()[0].getRectangle().width - 6;
    let fontSize = size || 9;
    while (fontSize > 5 && measureFont.widthOfTextAtSize(text, fontSize) > maxW) fontSize -= 0.5;
    field.setFontSize(fontSize);
    field.setText(text);
    // Widgets carry their own /DA (usually the original template's fixed size),
    // which otherwise wins over the field-level size we just set.
    field.acroField.getWidgets().forEach(function(w) { w.dict.delete(PDFName.of('DA')); });
  };
  const setChk = function(fieldName, checked) {
    const field = form.getCheckBox(fieldName);
    if (checked) field.check(); else field.uncheck();
  };

  setTxt('text_2othq', shipmentCode, 12);                                    // SHIPMENT CODE
  setTxt('text_4ezat', (firstName + ' ' + lastName).trim().toUpperCase());   // NAME
  setTxt('text_6daor', street.toUpperCase());                                // ADDRESS
  setTxt('text_7ktyf', city.toUpperCase());                                  // CITY
  setTxt('text_8iwze', zip);                                                 // ZIP CODE
  setTxt('text_9wqbl', stateCountry.toUpperCase());                          // STATE / COUNTRY
  setTxt('text_10cfnx', customerPhone);                                      // PHONE
  setTxt('text_11idhv', customerEmail);                                      // EMAIL

  // Product rows: template has 8 fixed rows (qty / description / value each)
  const rowFields = [
    ['text_12bmpo', 'text_13aijv', 'text_14tbmq'],
    ['text_15rbv',  'text_16uqhq', 'text_17hwko'],
    ['text_18oigy', 'text_19wznr', 'text_20cepq'],
    ['text_21mjuv', 'text_22sjlf', 'text_23ojur'],
    ['text_24koai', 'text_25nqpu', 'text_26ygjl'],
    ['text_27gutj', 'text_28gjvu', 'text_29tixe'],
    ['text_30tpqc', 'text_31fnze', 'text_32ayuh'],
    ['text_33otru', 'text_35udmd', 'text_36ktod']
  ];
  const rows = products.slice(0, rowFields.length - 1);
  if (products.length > rowFields.length - 1) {
    const overflow = products.slice(rowFields.length - 1);
    rows.push({
      qty: overflow.reduce(function(s, p) { return s + p.qty; }, 0),
      name: overflow.map(function(p) { return p.qty + 'x ' + p.name; }).join('; '),
      lineValue: overflow.reduce(function(s, p) { return s + p.lineValue; }, 0)
    });
  }
  rows.forEach(function(p, i) {
    const qf = rowFields[i][0], df = rowFields[i][1], vf = rowFields[i][2];
    setTxt(qf, String(p.qty));
    setTxt(df, p.name.toUpperCase());
    if (p.lineValue > 0) setTxt(vf, '€ ' + p.lineValue.toFixed(2));
  });

  setChk('checkbox_39nucj', true);                                 // INVOICE TO SENDER/WINERY
  setChk('checkbox_69dycu', shippingType === 'STANDARD');           // STANDARD
  setChk('checkbox_70pzpv', shippingType === 'EXPRESS 30');         // EXPRESS 30
  setTxt('text_75yffy', '€ ' + shippingCost);                       // TOTAL SHIPPING CHARGES
  setTxt('text_76wlyk', String(cartons));                          // NUMBER OF CARTONS

  const pdfBytes = await pdfDoc.save();
  return {
    content: Buffer.from(pdfBytes).toString('base64'),
    name: shipmentCode + '.pdf'
  };
}

exports._allocateOrderNumber = allocateOrderNumber; // solo per i test
exports._buildMosPdf = buildMosPdf;         // solo per i test
exports._checkOrderData = checkOrderData;
exports._readOrderData = readOrderData;
exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method Not Allowed' };
  }

  connectLambda(event);

  const brevoKey      = process.env.BREVO_API_KEY;
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  const sig           = event.headers['stripe-signature'];

  if (webhookSecret && sig && !verifyStripeSignature(event.body, sig, webhookSecret)) {
    await alertFailure(brevoKey, '⚠️ CiliegioShop — Stripe webhook signature rejected',
      'Signature check failed, event was NOT processed (no order saved, no emails sent).\n' +
      'This likely means STRIPE_WEBHOOK_SECRET in Netlify no longer matches the Stripe endpoint secret — check the Stripe Dashboard.\n\n' +
      String(event.body || '').slice(0, 3000));
    return { statusCode: 400, body: 'Invalid signature' };
  }

  let stripeEvent;
  try { stripeEvent = JSON.parse(event.body); }
  catch(e) { return { statusCode: 400, body: 'Bad JSON' }; }

  try {
  return await handleEvent(stripeEvent, brevoKey);
  } catch (e) {
    console.error('Unhandled webhook error:', e.message);
    await alertFailure(brevoKey, '⚠️ CiliegioShop — unhandled webhook error — ' + stripeEvent.type,
      e.stack + '\n\n' + JSON.stringify(stripeEvent.data && stripeEvent.data.object && stripeEvent.data.object.metadata, null, 2));
    // Acknowledge the event so Stripe stops retrying a payload that will just fail the
    // same way again — the alert above is now the record that a human needs to look at it.
    return { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ received: true, error: true }) };
  }
};

async function handleEvent(stripeEvent, brevoKey) {
  if (stripeEvent.type === 'checkout.session.completed' && stripeEvent.data.object.mode === 'subscription') {
    const s = stripeEvent.data.object;
    const m = s.metadata || {};
    const customerName    = m.customer_name    || 'Unknown';
    const customerEmail   = m.customer_email   || s.customer_email || '';
    const customerPhone   = m.customer_phone   || '';
    const customerAddress = m.customer_address || '';
    const tier             = m.wine_club_tier   || '';
    const amount           = (s.amount_total / 100).toFixed(2);
    const currency         = (s.currency || 'eur').toUpperCase();

    if (brevoKey) {
      const html = buildClubEventHtml('🍷 Nuovo abbonato Wine Club', {
        'Cliente': customerName, 'Email': customerEmail, 'Telefono': customerPhone,
        'Indirizzo': customerAddress, 'Tier': tier, 'Importo (ogni 4 mesi)': amount + ' ' + currency,
      });
      await sendEmail('shop@ilciliegio.com', 'Il Ciliegio', '🍷 Nuovo abbonato Wine Club — ' + customerName, html, brevoKey);
      await sendEmail('shop.ilciliegio@gmail.com', 'Il Ciliegio CRM', '🍷 Nuovo abbonato Wine Club — ' + customerName, html, brevoKey);
    }
    console.log('Wine Club subscription started:', customerName, tier);
    return { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ received: true }) };
  }

  if (stripeEvent.type === 'invoice.payment_succeeded') {
    const inv = stripeEvent.data.object;
    if (inv.billing_reason === 'subscription_cycle' || inv.billing_reason === 'subscription_create') {
      const lineMeta = (inv.lines && inv.lines.data[0] && inv.lines.data[0].metadata) || {};
      const isRenewal = inv.billing_reason === 'subscription_cycle';
      if (brevoKey) {
        const html = buildClubEventHtml(isRenewal ? '🔁 Rinnovo Wine Club — prepara la spedizione' : '🍷 Primo pagamento Wine Club confermato', {
          'Cliente': lineMeta.customer_name || inv.customer_email || 'N/A',
          'Email': inv.customer_email || '',
          'Tier': lineMeta.wine_club_tier || '',
          'Importo': (inv.amount_paid / 100).toFixed(2) + ' ' + (inv.currency || 'eur').toUpperCase(),
        });
        if (isRenewal) await sendEmail('shop@ilciliegio.com', 'Il Ciliegio', '🔁 Rinnovo Wine Club', html, brevoKey);
      }
    }
    return { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ received: true }) };
  }

  if (stripeEvent.type === 'invoice.payment_failed') {
    const inv = stripeEvent.data.object;
    if (brevoKey) {
      const html = buildClubEventHtml('⚠️ Pagamento Wine Club fallito', {
        'Email': inv.customer_email || '',
        'Importo': (inv.amount_due / 100).toFixed(2) + ' ' + (inv.currency || 'eur').toUpperCase(),
      });
      await sendEmail('shop@ilciliegio.com', 'Il Ciliegio', '⚠️ Pagamento Wine Club fallito', html, brevoKey);
    }
    return { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ received: true }) };
  }

  if (stripeEvent.type === 'customer.subscription.deleted') {
    const sub = stripeEvent.data.object;
    const m = sub.metadata || {};
    if (brevoKey) {
      const html = buildClubEventHtml('Abbonamento Wine Club cancellato', {
        'Cliente': m.customer_name || 'N/A', 'Indirizzo': m.customer_address || '', 'Tier': m.wine_club_tier || '',
      });
      await sendEmail('shop@ilciliegio.com', 'Il Ciliegio', 'Abbonamento Wine Club cancellato', html, brevoKey);
    }
    return { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ received: true }) };
  }

  if (stripeEvent.type === 'checkout.session.completed') {
    const s = stripeEvent.data.object;
    const m = s.metadata || {};

    const customerName    = m.customer_name    || 'Unknown';
    const customerEmail   = m.customer_email   || s.customer_email || '';
    const customerPhone   = m.customer_phone   || '';
    const customerAddress = m.customer_address || '';
    const customerTaxCode = m.customer_tax_code || '';
    const orderProducts   = m.order_products   || '';
    const orderTotals     = m.order_totals     || '';
    const paymentMethod   = m.payment_method   || 'card';
    const marketingConsent = m.marketing_consent || 'no';
    const promoCode       = m.promo_code       || '';
    const orderData       = readOrderData(m);
    const isQuoteRequest  = paymentMethod === 'quote_request';
    const amount          = (s.amount_total / 100).toFixed(2);
    const currency        = (s.currency || 'eur').toUpperCase();
    const paymentLabel    = paymentMethod === 'paypal' ? 'PayPal' : paymentMethod === 'direct_sale' ? 'Direct Sale (Paid at Farm)' : isQuoteRequest ? 'Quote Requested (Not Paid)' : 'Credit Card';

    // Le vendite dal tablet (direct_sale) arrivano senza id Stripe: gliene diamo uno nostro,
    // altrimenti il record non avrebbe chiave per essere salvato.
    const orderKey = s.id || ('direct_' + Date.now() + '_' + crypto.randomBytes(3).toString('hex'));

    // Numero ordine app (T/A + progressivo). Le richieste di preventivo non sono ordini
    // pagati: nessun numero finche' il cliente non paga.
    let orderNumber = '';
    if (!isQuoteRequest) {
      try {
        // T = tablet in azienda, W = sito web nel browser, A = app installata (e ordini senza canale, come prima)
        orderNumber = await allocateOrderNumber(orderKey, paymentMethod === 'direct_sale' ? 'T' : (m.channel === 'W' ? 'W' : 'A'));
      } catch (e) {
        console.error('Order number error:', e.message);
        await alertFailure(brevoKey, '⚠️ CiliegioShop — numero ordine NON assegnato — ' + customerName,
          'Impossibile assegnare il numero ordine (' + e.message + '). Ordine salvato, le mail partono senza numero: assegnarlo a mano.' + String.fromCharCode(10) + String.fromCharCode(10) +
          'Chiave ordine: ' + orderKey + String.fromCharCode(10) +
          'Cliente: ' + customerName + ' <' + customerEmail + '>' + String.fromCharCode(10) + 'Prodotti: ' + orderProducts);
      }
    }

    // Controlli di coerenza sui dati strutturati (non bloccanti)
    const orderDataProblems = checkOrderData(orderData, Number(amount), paymentMethod, isQuoteRequest);
    if (orderDataProblems.length) {
      console.error('order_data problems:', orderDataProblems.join(' | '));
      await alertFailure(brevoKey, '⚠️ CiliegioShop — dati strutturati ordine non coerenti — ' + customerName,
        'Problemi trovati nei dati strutturati (per il CSV Mexal). Ordine e mail procedono normalmente.' + String.fromCharCode(10) + String.fromCharCode(10) +
        orderDataProblems.map(function(x) { return '- ' + x; }).join(String.fromCharCode(10)) + String.fromCharCode(10) + String.fromCharCode(10) +
        'Chiave ordine: ' + orderKey + String.fromCharCode(10) + 'Numero: ' + (orderNumber || '(nessuno)') + String.fromCharCode(10) + 'Cliente: ' + customerName);
    }

    // Commissione PayPal: importo incassato - totale dello shop. Resta nei dati ordine (paypalFee) e
    // il CSV Mexal la somma ai dazi; nelle mail compare come riga a parte e il totale finale e' quello pagato.
    let orderTotalsOut = orderTotals;
    let emailAddress = customerAddress;
    if (!isQuoteRequest && orderData && !orderData._error) {
      emailAddress = emailAddressOf(orderData, customerAddress);
      if (paymentMethod === 'paypal') {
        const fee = Math.round((Number(amount) - Number(orderData.total)) * 100) / 100;
        if (fee > 0 && fee < Number(orderData.total) * 0.2) {
          orderData.paypalFee = fee;
          orderTotalsOut = addPaypalFeeToTotals(orderTotals, fee, Number(amount));
        }
      }
    }

    // Persisted immediately, before promo/PDF/email work below — so a paid
    // order is never lost even if everything after this point throws.
    await saveOrderRecord(orderKey, {
      receivedAt: new Date().toISOString(), isQuoteRequest: isQuoteRequest,
      customerName: customerName, customerEmail: customerEmail, customerPhone: customerPhone, customerAddress: customerAddress, customerTaxCode: customerTaxCode,
      orderProducts: orderProducts, orderTotals: orderTotalsOut, amount: amount, currency: currency,
      paymentMethod: paymentMethod, promoCode: promoCode, orderNumber: orderNumber, orderData: orderData, orderDataProblems: orderDataProblems, marketingConsent: marketingConsent, emailsSent: false
    });

    try {
      // Quote requests haven't been paid yet, so the promo isn't consumed here —
      // it will be consumed at actual checkout once we send the customer a payment link.
      if (!isQuoteRequest) await consumePromo(promoCode);

      const subjectShop     = isQuoteRequest
        ? '🔔 Order Request (no rate yet) — ' + customerName
        : '🍷 New Order ' + (orderNumber ? orderNumber + ' ' : '') + '— ' + customerName + ' — ' + amount + ' ' + currency;
      const mailLang        = mailLangOf(orderData);
      const subjectCustomer = isQuoteRequest ? MAIL_I18N[mailLang].subjQuote : MAIL_I18N[mailLang].subjPaid;

      // CSV Mexal (anagrafica / prodotti / spese): mai bloccanti
      let mexal = { skipped: true };
      let mexalAttachments = [];
      if (!isQuoteRequest) {
        try {
          if (!buildMexalCsv) throw new Error('generatore non caricato');
          if (!orderData || orderData._error) throw new Error('dati strutturati mancanti o illeggibili');
          const res = buildMexalCsv(orderData, { orderNumber: orderNumber, orderDate: romeDate(), paymentMethod: paymentLabel });
          mexal = { ok: res.ok, problems: res.problems, summary: res.summary, files: res.files.map(function(f) { return f.name; }) };
          mexalAttachments = res.files.map(function(f) { return { name: f.name, content: Buffer.from(f.content, 'utf8').toString('base64') }; });
          // copia di sicurezza dei CSV nei Blobs (si possono rigenerare/recuperare anche se la mail si perde)
          try {
            const csvStore = openStore('mexal-csv');
            await csvStore.setJSON(orderKey, { orderNumber: orderNumber, createdAt: new Date().toISOString(), files: res.files });
          } catch (e2) { console.error('CSV Mexal: salvataggio copia fallito:', e2.message); }
        } catch (e) {
          console.error('CSV Mexal error:', e.message);
          mexal = { ok: false, problems: ['generazione fallita: ' + e.message], files: [], summary: {} };
        }
      }

      if (orderData && orderData.bundle) mexal.bundle = orderData.bundle;
      const shopHtml     = buildEmailHtml(true,  customerName, customerEmail, customerPhone, emailAddress, paymentLabel, amount, currency, orderProducts, orderTotalsOut, isQuoteRequest, customerTaxCode, orderNumber, mexalNoteHtml(mexal), undefined, marketingConsent);
      const customerProducts = localizeProductLines(orderProducts ? orderProducts.split('|').map(function(p){ return p.trim(); }).filter(Boolean) : [], orderData, mailLang).join('|');
      const customerPayLabel = paymentMethod === 'paypal' ? paymentLabel : paymentMethod === 'direct_sale' ? MAIL_I18N[mailLang].payDirect : isQuoteRequest ? MAIL_I18N[mailLang].payQuote : MAIL_I18N[mailLang].payCard;
      const customerHtml = buildEmailHtml(false, customerName, customerEmail, customerPhone, emailAddress, customerPayLabel, amount, currency, customerProducts, orderTotalsOut, isQuoteRequest, customerTaxCode, orderNumber, '', mailLang);

      // Generate MOS Fieramente PDF attachment — skipped for quote requests since
      // shipping (and therefore the shipment paperwork) isn't confirmed yet.
      let mosAttachment = null;
      if (!isQuoteRequest) {
        try {
          mosAttachment = await buildMosPdf(customerName, customerEmail, customerPhone, customerAddress, orderProducts, orderTotals);
          console.log('MOS PDF generated:', mosAttachment.name);
        } catch(e) {
          console.error('MOS PDF error:', e.message);
        }
      }

      if (brevoKey) {
        await sendEmail('shop@ilciliegio.com', 'Il Ciliegio', subjectShop, shopHtml, brevoKey, [mosAttachment].concat(mexalAttachments));
        await sendEmail('shop.ilciliegio@gmail.com', 'Il Ciliegio CRM', subjectShop, shopHtml, brevoKey, [mosAttachment].concat(mexalAttachments));
        if (customerEmail) {
          await sendEmail(customerEmail, customerName, subjectCustomer, customerHtml, brevoKey);
        }
      }
      await saveOrderRecord(orderKey, {
        receivedAt: new Date().toISOString(), isQuoteRequest: isQuoteRequest,
        customerName: customerName, customerEmail: customerEmail, customerPhone: customerPhone, customerAddress: customerAddress, customerTaxCode: customerTaxCode,
        orderProducts: orderProducts, orderTotals: orderTotalsOut, amount: amount, currency: currency,
        paymentMethod: paymentMethod, promoCode: promoCode, orderNumber: orderNumber, orderData: orderData, orderDataProblems: orderDataProblems, mexalCsv: mexal, emailsSent: true
      });
      console.log('Done:', customerName, amount, currency);
    } catch (e) {
      console.error('Order processing error:', e.message);
      await alertFailure(brevoKey, '⚠️ CiliegioShop — order saved but processing failed — ' + customerName,
        'Order was saved (session ' + orderKey + ') but promo/PDF/email step threw:\n' + e.stack +
        '\n\nCustomer: ' + customerName + ' <' + customerEmail + '>\nProducts: ' + orderProducts + '\nTotals: ' + orderTotals);
    }
  }

  return { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ received: true }) };
}

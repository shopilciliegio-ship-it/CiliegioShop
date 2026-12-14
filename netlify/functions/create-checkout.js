const https = require('https');

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method Not Allowed' };
  }

  const secretKey = process.env.STRIPE_SECRET_KEY;
  if (!secretKey) {
    return {
      statusCode: 500,
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: JSON.stringify({ error: 'No secret key' })
    };
  }

  let body;
  try { body = JSON.parse(event.body); }
  catch(e) {
    return {
      statusCode: 400,
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: JSON.stringify({ error: 'Bad JSON' })
    };
  }

  const total = body.total;
  const method = body.method || 'card';
  const cur = body.currency || 'eur';
  const amount = Math.round(total * 100);
  const customerName    = (body.customerName    || 'Customer').substring(0, 100);
  const customerEmail   = body.customerEmail   || '';
  const customerPhone   = (body.customerPhone   || '').substring(0, 50);
  const customerAddress = (body.customerAddress || '').substring(0, 200);
  const customerTaxCode = (body.customerTaxCode || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase().substring(0, 16);
  const orderProducts   = (body.orderProducts   || '').substring(0, 500);
  const orderTotals     = (body.orderTotals     || '').substring(0, 200);
  const promoCode       = (body.promoCode       || '').substring(0, 24);
  // Consenso marketing facoltativo: 'no' oppure 'yes|data ISO|versione testo' (v136)
  const marketingConsent = /^yes\|[0-9TZ:.\-]{10,30}\|v[0-9]+$/.test(String(body.marketingConsent || '')) ? String(body.marketingConsent) : 'no';
  // Canale d'ordine: 'A' = app installata, 'W' = sito web nel browser (v123). Se manca, resta 'A' come prima.
  const channel         = body.channel === 'W' ? 'W' : 'A';
  // Dopo il pagamento il cliente torna sullo stesso indirizzo da cui e' partito (sito o app), non su un altro dominio.
  const ALLOWED_ORIGINS = ['https://wineclub.sienawine.it', 'https://ciliegio-shop.netlify.app'];
  const reqOrigin = String((event.headers && (event.headers.origin || event.headers.Origin)) || '').replace(/\/$/, '');
  const baseUrl = ALLOWED_ORIGINS.indexOf(reqOrigin) >= 0 ? reqOrigin : ALLOWED_ORIGINS[0];

  // Dati strutturati dell'ordine (righe con codice Mexal, totali, dazi, cliente separato...).
  // Stripe accetta max 500 caratteri per valore di metadata: il JSON viene spezzato in blocchi
  // order_data_0, order_data_1... che create-notification.js ricompone.
  const orderDataParts = [];
  if (body.orderData && typeof body.orderData === 'object') {
    let j = '';
    try { j = JSON.stringify(body.orderData); } catch (e) { j = ''; }
    for (let i = 0, k = 0; i < j.length && k < 30; i += 450, k++) {
      orderDataParts.push('metadata[order_data_' + k + ']=' + encodeURIComponent(j.substr(i, 450)));
    }
  }

  const formData = [
    'payment_method_types[]=' + (method === 'paypal' ? 'paypal' : 'card'),
    'line_items[0][price_data][currency]=' + encodeURIComponent(cur),
    'line_items[0][price_data][product_data][name]=Il+Ciliegio+-+Ordine',
    'line_items[0][price_data][product_data][description]=' + encodeURIComponent(customerName),
    'line_items[0][price_data][unit_amount]=' + amount,
    'line_items[0][quantity]=1',
    'mode=payment',
    'customer_email=' + encodeURIComponent(customerEmail),
    'metadata[customer_name]='    + encodeURIComponent(customerName),
    'metadata[customer_email]='   + encodeURIComponent(customerEmail),
    'metadata[customer_phone]='   + encodeURIComponent(customerPhone),
    'metadata[customer_address]=' + encodeURIComponent(customerAddress),
    'metadata[customer_tax_code]=' + encodeURIComponent(customerTaxCode),
    ...orderDataParts,
    'metadata[order_products]=' + encodeURIComponent(orderProducts),
    'metadata[order_totals]='   + encodeURIComponent(orderTotals),
    'metadata[payment_method]='   + encodeURIComponent(method),
    'metadata[promo_code]='       + encodeURIComponent(promoCode),
    'metadata[marketing_consent]=' + encodeURIComponent(marketingConsent),
    'metadata[channel]='          + channel,
    'success_url=' + encodeURIComponent(baseUrl + '/?payment=success&session_id=') + '{CHECKOUT_SESSION_ID}',
    'cancel_url=' + encodeURIComponent(baseUrl + '/?payment=cancel'),
  ].join('&');

  return new Promise(function(resolve) {
    const options = {
      hostname: 'api.stripe.com',
      path: '/v1/checkout/sessions',
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + secretKey,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': formData.length
      }
    };

    const req = https.request(options, function(res) {
      let data = '';
      res.on('data', function(c) { data += c; });
      res.on('end', function() {
        try {
          const session = JSON.parse(data);
          if (session.error) {
            resolve({
              statusCode: 500,
              headers: { 'Access-Control-Allow-Origin': '*' },
              body: JSON.stringify({ error: session.error.message })
            });
          } else {
            resolve({
              statusCode: 200,
              headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
              body: JSON.stringify({ url: session.url })
            });
          }
        } catch(e) {
          resolve({
            statusCode: 500,
            headers: { 'Access-Control-Allow-Origin': '*' },
            body: JSON.stringify({ error: 'Parse error: ' + data.substring(0, 200) })
          });
        }
      });
    });

    req.on('error', function(e) {
      resolve({
        statusCode: 500,
        headers: { 'Access-Control-Allow-Origin': '*' },
        body: JSON.stringify({ error: e.message })
      });
    });

    req.write(formData);
    req.end();
  });
};
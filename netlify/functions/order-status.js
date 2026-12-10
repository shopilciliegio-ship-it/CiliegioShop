// Dopo il pagamento la pagina chiede qui numero e importo dell'ordine (per il popup di ringraziamento).
// Si fida solo dell'identificativo di sessione Stripe (cs_live_...), che il cliente riceve al ritorno dal pagamento.
const { getStore, connectLambda } = require('@netlify/blobs');

const H = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: H, body: '' };
  const id = String((event.queryStringParameters && event.queryStringParameters.session_id) || '');
  if (!/^cs_(live|test)_[A-Za-z0-9]{10,200}$/.test(id)) return { statusCode: 400, headers: H, body: JSON.stringify({ found: false }) };
  try {
    connectLambda(event);
    const order = await getStore('orders').get(id, { type: 'json' });
    if (!order) return { statusCode: 200, headers: H, body: JSON.stringify({ found: false }) };
    return { statusCode: 200, headers: H, body: JSON.stringify({
      found: true, orderNumber: order.orderNumber || '', amount: order.amount || '', currency: order.currency || 'EUR',
    }) };
  } catch (e) {
    return { statusCode: 200, headers: H, body: JSON.stringify({ found: false }) };
  }
};

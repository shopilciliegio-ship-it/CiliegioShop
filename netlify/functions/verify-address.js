// Secondo controllo indirizzi per gli USA: interroga il geocoder gratuito dello US Census Bureau (nessuna chiave).
// Il browser non puo' chiamarlo direttamente (il servizio non permette CORS), quindi passa da qui.
// Non salva e non registra nulla: riceve l'indirizzo, lo gira al Census e restituisce solo trovato / non trovato.
const H = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const clean = (v, n) => String(v || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, n);

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return { statusCode: 405, headers: H, body: JSON.stringify({ error: 'method' }) };
  let b;
  try { b = JSON.parse(event.body || '{}'); } catch (e) { return { statusCode: 400, headers: H, body: JSON.stringify({ error: 'json' }) }; }
  const address = clean(b.address, 120), city = clean(b.city, 60), state = clean(b.state, 40), zip = clean(b.zip, 12);
  if (!address || !zip) return { statusCode: 400, headers: H, body: JSON.stringify({ error: 'missing' }) };
  const one = address + ', ' + city + ', ' + state + ' ' + zip;
  const url = 'https://geocoding.geo.census.gov/geocoder/geographies/onelineaddress?benchmark=Public_AR_Current&vintage=Current_Current&format=json&address=' + encodeURIComponent(one);
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 6000);
    const r = await fetch(url, { signal: ctl.signal });
    clearTimeout(t);
    if (!r.ok) return { statusCode: 502, headers: H, body: JSON.stringify({ error: 'upstream' }) };
    const j = await r.json();
    const m = (j && j.result && j.result.addressMatches) || [];
    const x = m[0] || null;
    const ac = (x && x.addressComponents) || {};
    const g = (x && x.geographies) || {};
    const first = (k) => ((g[k] && g[k][0] && g[k][0].NAME) || '');
    // Il Census trova la via anche con CAP/citta'/stato diversi da quelli scritti: restituiamo i dati ufficiali
    // (CAP, stato, contea) cosi' il browser puo' confrontarli con quelli del cliente.
    return { statusCode: 200, headers: H, body: JSON.stringify({
      matched: !!x, matchedAddress: x ? String(x.matchedAddress || '') : '',
      city: String(ac.city || ''), state: String(ac.state || ''), zip: String(ac.zip || ''),
      stateName: first('States'), county: first('Counties') }) };
  } catch (e) {
    return { statusCode: 502, headers: H, body: JSON.stringify({ error: 'unavailable' }) };
  }
};

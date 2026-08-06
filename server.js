const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const port = process.env.PORT || 3000;
const htmlFilePath = path.join(__dirname, 'ett  index.html');
const paymentRecords = new Map();

const providerCatalog = {
  wave: {
    label: 'Wave Pay',
    defaultUrl: process.env.WAVE_PAYMENT_URL || 'https://pay.wave.com/m/M_ci_dz_imprimerie_0151514326/',
    apiUrl: process.env.WAVE_API_URL || '',
    apiToken: process.env.WAVE_API_TOKEN || ''
  },
  orange: {
    label: 'Orange Money',
    defaultUrl: process.env.ORANGE_PAYMENT_URL || 'https://orangemoney.orange.ci/',
    apiUrl: process.env.ORANGE_API_URL || '',
    apiToken: process.env.ORANGE_API_TOKEN || ''
  },
  mtn: {
    label: 'MTN Money',
    defaultUrl: process.env.MTN_PAYMENT_URL || 'https://momopay.mtn.com/',
    apiUrl: process.env.MTN_API_URL || '',
    apiToken: process.env.MTN_API_TOKEN || ''
  }
};

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  });
  res.end(JSON.stringify(payload));
}

function sendText(res, statusCode, payload, contentType) {
  res.writeHead(statusCode, {
    'Content-Type': contentType || 'text/plain; charset=utf-8',
    'Access-Control-Allow-Origin': '*'
  });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
    });
    req.on('end', () => {
      if (!data) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(data));
      } catch (error) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function getBaseUrl(req) {
  return `http://${req.headers.host || 'localhost:3000'}`;
}

function isProviderConfigured(providerConfig) {
  return Boolean(providerConfig && providerConfig.apiUrl && providerConfig.apiToken);
}

function requestJson(method, url, headers, body) {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(url);
    const transport = parsedUrl.protocol === 'https:' ? https : http;
    const payload = JSON.stringify(body || {});
    const options = {
      method,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        ...(headers || {})
      }
    };

    const request = transport.request(parsedUrl, options, (response) => {
      let responseData = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        responseData += chunk;
      });
      response.on('end', () => {
        if (response.statusCode && response.statusCode >= 400) {
          reject(new Error(`Provider API returned ${response.statusCode}: ${responseData}`));
          return;
        }
        if (!responseData) {
          resolve({});
          return;
        }

        try {
          resolve(JSON.parse(responseData));
        } catch (error) {
          resolve({ raw: responseData });
        }
      });
    });

    request.on('error', reject);
    request.write(payload);
    request.end();
  });
}

async function createPaymentRecord(req, payload) {
  const provider = payload.provider && providerCatalog[payload.provider] ? payload.provider : 'wave';
  const providerConfig = providerCatalog[provider];
  const amount = Number(payload.amount || 0);
  const paymentId = `pay_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const baseUrl = getBaseUrl(req);
  const record = {
    id: paymentId,
    provider,
    providerLabel: providerConfig.label,
    amount: Number.isFinite(amount) ? amount : 0,
    customerName: payload.customerName || 'Client',
    phone: payload.phone || '',
    product: payload.product || 'Commande',
    status: 'pending',
    createdAt: new Date().toISOString()
  };

  if (isProviderConfigured(providerConfig)) {
    try {
      const externalPayload = {
        amount: record.amount,
        currency: 'XOF',
        reference: paymentId,
        customerName: record.customerName,
        phone: record.phone,
        product: record.product,
        callbackUrl: `${baseUrl}/api/payments/confirm`
      };

      const response = await requestJson('POST', providerConfig.apiUrl, {
        Authorization: `Bearer ${providerConfig.apiToken}`
      }, externalPayload);

      const redirectUrl = response.paymentUrl || response.redirectUrl || response.data?.paymentUrl || response.data?.redirectUrl || response.url || response.data?.url || providerConfig.defaultUrl;
      record.redirectUrl = redirectUrl;
      record.providerReference = response.reference || response.transactionId || response.id || paymentId;
      record.gatewayResponse = response;
      record.mode = 'api';
    } catch (error) {
      const redirectUrl = new URL(providerConfig.defaultUrl);
      redirectUrl.searchParams.set('payment_ref', paymentId);
      redirectUrl.searchParams.set('amount', String(record.amount));
      redirectUrl.searchParams.set('source', 'dz-imprimerie');

      record.redirectUrl = redirectUrl.toString();
      record.gatewayError = error.message;
      record.mode = 'fallback';
    }
  } else {
    const redirectUrl = new URL(providerConfig.defaultUrl);
    redirectUrl.searchParams.set('payment_ref', paymentId);
    redirectUrl.searchParams.set('amount', String(record.amount));
    redirectUrl.searchParams.set('source', 'dz-imprimerie');

    record.redirectUrl = redirectUrl.toString();
    record.mode = 'fallback';
  }

  paymentRecords.set(paymentId, record);
  return record;
}

function serveHtml(res) {
  fs.readFile(htmlFilePath, (error, content) => {
    if (error) {
      sendText(res, 500, 'Impossible de lire la page HTML', 'text/plain; charset=utf-8');
      return;
    }
    sendText(res, 200, content, 'text/html; charset=utf-8');
  });
}

const server = http.createServer(async (req, res) => {
  const requestUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(requestUrl.pathname);

  if (req.method === 'OPTIONS') {
    sendText(res, 204, '', 'text/plain; charset=utf-8');
    return;
  }

  if (pathname === '/health') {
    sendJson(res, 200, { status: 'ok' });
    return;
  }

  if (pathname === '/api/providers') {
    sendJson(res, 200, {
      providers: Object.entries(providerCatalog).map(([key, provider]) => ({
        key,
        label: provider.label,
        configured: isProviderConfigured(provider),
        hasApiUrl: Boolean(provider.apiUrl),
        hasApiToken: Boolean(provider.apiToken)
      }))
    });
    return;
  }

  if (pathname === '/api/payments/initiate' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      if (!body || typeof body !== 'object') {
        sendJson(res, 400, { error: 'Body invalide' });
        return;
      }

      const payment = await createPaymentRecord(req, body);
      sendJson(res, 200, payment);
    } catch (error) {
      sendJson(res, 400, { error: error.message || 'Échec de création du paiement' });
    }
    return;
  }

  if (pathname.startsWith('/api/payments/') && req.method === 'GET') {
    const parts = pathname.split('/').filter(Boolean);
    const paymentId = parts[2];
    if (!paymentId) {
      sendJson(res, 400, { error: 'Référence de paiement manquante' });
      return;
    }

    const payment = paymentRecords.get(paymentId);
    if (!payment) {
      sendJson(res, 404, { error: 'Paiement introuvable' });
      return;
    }

    sendJson(res, 200, payment);
    return;
  }

  if (pathname === '/api/payments/confirm' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const payment = paymentRecords.get(body.paymentId);
      if (!payment) {
        sendJson(res, 404, { error: 'Paiement introuvable' });
        return;
      }
      payment.status = body.status || 'confirmed';
      payment.confirmedAt = new Date().toISOString();
      sendJson(res, 200, payment);
    } catch (error) {
      sendJson(res, 400, { error: error.message || 'Échec de confirmation du paiement' });
    }
    return;
  }

  if (pathname === '/' || pathname === '/index.html') {
    serveHtml(res);
    return;
  }

  serveHtml(res);
});

server.listen(port, () => {
  console.log(`Serveur de paiement prêt sur http://localhost:${port}`);
});

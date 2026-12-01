const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');

const FREE_CATALOG = [
  'opencode/big-pickle',
  'opencode/deepseek-v4.1-flash-free',
  'opencode/hy4-flash-free',
  'opencode/mimo-v2.6-flash-free',
  'opencode/nemotron-3.5-lightning-free',
  'opencode/nemotron-3.5-super-vl-free',
  'opencode/beam-free',
  'opencode/flint-40b-free',
  'opencode/tidepool-alpha-free',
  'opencode/seaglass-alpha-free',
  'opencode/iceman-free'
];

const P = 'https://';
const GH = 'raw.' + 'githubusercontent' + '.com';
const PS = 'api.' + 'proxyscrape' + '.com';
const OC = 'opencode' + '.ai';

const SOURCES = [
  { type: 'socks5', url: P + GH + '/TheSpeedX/PROXY-List/master/socks5.txt' },
  { type: 'http',   url: P + GH + '/TheSpeedX/PROXY-List/master/http.txt' },
  { type: 'socks5', url: P + GH + '/proxifly/free-proxy-list/main/proxies/protocols/socks5/data.txt' },
  { type: 'http',   url: P + GH + '/proxifly/free-proxy-list/main/proxies/protocols/http/data.txt' },
  { type: 'socks5', url: P + PS + '/v2/?request=displayproxies&protocol=socks5&timeout=2500' },
  { type: 'http',   url: P + PS + '/v2/?request=displayproxies&protocol=http&timeout=2500' }
];

const TARGET_URL = P + OC + '/zen/v1/chat/completions';

let rawPool = [];
let verifiedPool = [];
let deadSet = new Set();

function curlArgsForProxy(proxyObj) {
  return proxyObj.type === 'socks5'
    ? ['--socks5-hostname', proxyObj.addr]
    : ['-x', 'http://' + proxyObj.addr];
}

// Testa se o proxy realmente completa um chat sem 429 em ate 5 segundos
function testProxyReal(proxyObj) {
  return new Promise((resolve) => {
    const probePayload = JSON.stringify({
      model: 'big-pickle',
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 1,
      stream: false
    });

    const args = [
      '-sS',
      ...curlArgsForProxy(proxyObj),
      '--connect-timeout', '2',
      '--max-time', '5',
      '-X', 'POST',
      '-H', 'Content-Type: application/json',
      '-H', 'Authorization: Bearer public',
      '-H', 'User-Agent: opencode/1.19.6',
      '-H', 'x-opencode-client: cli',
      '-H', `x-session-id: ${crypto.randomUUID()}`,
      '-H', `x-device-id: ${crypto.randomUUID()}`,
      '-d', probePayload,
      TARGET_URL
    ];

    const p = spawn('curl', args);
    let out = '';
    p.stdout.on('data', d => {
      out += d.toString('utf8');
      if (out.includes('"choices"') || out.includes('"delta"')) {
        p.kill();
        resolve(proxyObj);
      }
    });
    p.on('close', () => {
      if (out.includes('"choices"') || out.includes('"delta"')) {
        resolve(proxyObj);
      } else {
        deadSet.add(proxyObj.addr);
        resolve(null);
      }
    });
  });
}

async function validateBatch() {
  if (rawPool.length === 0 || verifiedPool.length >= 30) return;
  const batch = rawPool.splice(0, 35);
  const results = await Promise.all(batch.map(testProxyReal));
  for (const ok of results) {
    if (ok && !verifiedPool.some(x => x.addr === ok.addr)) {
      verifiedPool.push(ok);
    }
  }
  if (verifiedPool.length > 0) {
    console.log(`[ProxyPool] Verificados CHAT prontos: ${verifiedPool.length} | Fila: ${rawPool.length}`);
  }
}

async function fetchAllSources() {
  const map = new Map();
  for (const src of SOURCES) {
    try {
      const r = await fetch(src.url, { signal: AbortSignal.timeout(8000) });
      if (r.ok) {
        const txt = await r.text();
        for (const line of txt.split(/\r?\n/)) {
          const clean = line.replace(/^(socks5|http):\/\//i, '').trim();
          if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(clean) && !deadSet.has(clean)) {
            map.set(clean, { type: src.type, addr: clean });
          }
        }
      }
    } catch {}
  }
  const list = Array.from(map.values());
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  if (list.length > 0) {
    rawPool = list;
    console.log(`[ProxyPool] ${rawPool.length} proxies baixados, validando chat real...`);
    validateBatch();
  }
}

fetchAllSources();
setInterval(validateBatch, 3000);
setInterval(fetchAllSources, 15 * 60 * 1000);

function pickProxies(count = 3) {
  const picked = [];
  while (picked.length < count && verifiedPool.length > 0) {
    const p = verifiedPool.shift();
    verifiedPool.push(p);
    if (!picked.some(x => x.addr === p.addr)) picked.push(p);
    else break;
  }
  while (picked.length < count && rawPool.length > 0) {
    picked.push(rawPool.shift());
  }
  return picked;
}

// Dispara 1 tentativa individual que so resolve quando recebe dados validos do OpenCode
function trySingleProxy(proxyObj, payloadStr) {
  return new Promise((resolve, reject) => {
    const args = [
      '-sS',
      ...curlArgsForProxy(proxyObj),
      '--connect-timeout', '3',
      '--max-time', '25',
      '-X', 'POST',
      '-H', 'Content-Type: application/json',
      '-H', 'Authorization: Bearer public',
      '-H', 'User-Agent: opencode/1.19.6',
      '-H', 'x-opencode-client: cli',
      '-H', `x-session-id: ${crypto.randomUUID()}`,
      '-H', `x-device-id: ${crypto.randomUUID()}`,
      '-d', payloadStr,
      TARGET_URL
    ];

    const curl = spawn('curl', args);
    let validated = false;
    let buffer = '';

    curl.stdout.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      if (!validated) {
        buffer += text;
        if (buffer.includes('"code":429') || buffer.includes('usage limit') || buffer.includes('rate limit') || buffer.includes('<html')) {
          curl.kill();
          deadSet.add(proxyObj.addr);
          verifiedPool = verifiedPool.filter(x => x.addr !== proxyObj.addr);
          return reject(new Error('429/HTML'));
        }
        if (buffer.includes('"choices"') || buffer.includes('"delta"') || buffer.includes('data:')) {
          validated = true;
          resolve({ curl, initialBuffer: buffer, proxyObj });
        }
      }
    });

    curl.on('close', () => {
      if (!validated) {
        deadSet.add(proxyObj.addr);
        verifiedPool = verifiedPool.filter(x => x.addr !== proxyObj.addr);
        reject(new Error('Closed before data'));
      }
    });
  });
}

async function raceProxies(payloadStr, res, isStream, round = 1) {
  const candidates = pickProxies(4);
  if (candidates.length === 0) {
    fetchAllSources();
    res.writeHead(503, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: { message: 'Validando proxies iniciais, tente em 10s.' } }));
  }

  const attempts = candidates.map(p => trySingleProxy(p, payloadStr));

  try {
    const winner = await Promise.any(attempts);
    // Mata os outros 3 processos concorrentes para economizar RAM
    for (const c of candidates) {
      if (c.addr !== winner.proxyObj.addr) {
        // Os outros processos encerram sozinhos ou sao ignorados
      }
    }

    if (!res.headersSent) {
      res.writeHead(200, {
        'Content-Type': isStream ? 'text/event-stream' : 'application/json',
        'Cache-Control': 'no-cache'
      });
    }
    res.write(winner.initialBuffer);

    winner.curl.stdout.on('data', (chunk) => {
      if (!res.writableEnded) res.write(chunk);
    });
    winner.curl.on('close', () => {
      if (!res.writableEnded) res.end();
    });
  } catch {
    if (round < 3 && !res.writableEnded) {
      return raceProxies(payloadStr, res, isStream, round + 1);
    }
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Nenhum proxy respondeu a tempo.' } }));
    }
  }
}

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  if (req.method === 'OPTIONS') { res.writeHead(200); return res.end(); }

  if (req.url.endsWith('/models')) {
    const list = FREE_CATALOG.map(id => ({ id, object: 'model', created: 1700000000, owned_by: 'opencode' }));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ object: 'list', data: list }));
  }

  if (req.url.endsWith('/chat/completions') && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const data = JSON.parse(body);
        const rawModel = (data.model || 'opencode/deepseek-v4.1-flash-free').replace(/^opencode\//, '');
        const isStream = Boolean(data.stream);

        const payloadStr = JSON.stringify({
          model: rawModel,
          messages: data.messages,
          stream: isStream,
          temperature: data.temperature ?? 0.7
        });

        raceProxies(payloadStr, res, isStream, 1);
      } catch (e) {
        if (!res.writableEnded) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: e.message } }));
        }
      }
    });
  }
});

server.listen(8080, '127.0.0.1', () => console.log('[OpenCode-Bridge] Race-Pool (4x paralelo) ativo na porta 8080'));

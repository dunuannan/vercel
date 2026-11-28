/**
 * 腾讯云 EdgeOne Pages Function: /api/sync
 * 请将本文件放到您 GitHub 仓库根目录下的：functions/api/sync.js
 * EdgeOne Pages 会自动将其部署为 https://tjmc-dnn.top/api/sync
 *
 * 在 EdgeOne Pages 控制台 -> Settings 页面往下滚动找到 Environment Variables，配置以下环境变量：
 * - COS_SECRET_ID   : 腾讯云子账号 SecretId
 * - COS_SECRET_KEY  : 腾讯云子账号 SecretKey
 * - COS_BUCKET      : 存储桶名称（含 APPID），如 mybucket-1250000000
 * - COS_REGION      : 存储桶地域代号，如 ap-beijing / ap-shanghai / ap-guangzhou
 * - SYNC_TOKEN      : 自定义家庭同步口令，如 yaohua2027
 * - COS_OBJECT_KEY  : （可选）保存路径，默认 yaohua-progress/state.json
 */

const encoder = new TextEncoder();

function toHex(buffer) {
  return Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function sha1Hex(str) {
  const digest = await crypto.subtle.digest('SHA-1', encoder.encode(str));
  return toHex(digest);
}

async function hmacSha1Hex(keyStr, msgStr) {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(keyStr),
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(msgStr));
  return toHex(sig);
}

async function buildCosAuth({ secretId, secretKey, method, pathname, host }) {
  const now = Math.floor(Date.now() / 1000);
  const keyTime = `${now - 60};${now + 600}`;
  const signKey = await hmacSha1Hex(secretKey, keyTime);
  const httpString = `${method.toLowerCase()}\n${pathname}\n\nhost=${host}\n`;
  const stringToSign = `sha1\n${keyTime}\n${await sha1Hex(httpString)}\n`;
  const signature = await hmacSha1Hex(signKey, stringToSign);
  return [
    'q-sign-algorithm=sha1',
    `q-ak=${secretId}`,
    `q-sign-time=${keyTime}`,
    `q-key-time=${keyTime}`,
    'q-header-list=host',
    'q-url-param-list=',
    `q-signature=${signature}`,
  ].join('&');
}

function jsonResponse(data, status = 200, origin = '*') {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, PUT, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, x-sync-token',
    },
  });
}

export async function onRequest(context) {
  const { request, env } = context;
  const origin = request.headers.get('Origin') || '*';

  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'GET, PUT, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, x-sync-token',
      },
    });
  }

  const {
    COS_SECRET_ID,
    COS_SECRET_KEY,
    COS_BUCKET,
    COS_REGION,
    SYNC_TOKEN,
    COS_OBJECT_KEY = 'yaohua-progress/state.json',
  } = env || {};

  if (!COS_SECRET_ID || !COS_SECRET_KEY || !COS_BUCKET || !COS_REGION || !SYNC_TOKEN) {
    return jsonResponse({ error: 'EdgeOne 环境变量尚未配置完整' }, 500, origin);
  }

  const clientToken = request.headers.get('x-sync-token') || '';
  if (!clientToken || clientToken !== SYNC_TOKEN) {
    return jsonResponse({ error: '同步口令不正确' }, 401, origin);
  }

  const host = `${COS_BUCKET}.cos.${COS_REGION}.myqcloud.com`;
  const pathname = COS_OBJECT_KEY.startsWith('/') ? COS_OBJECT_KEY : `/${COS_OBJECT_KEY}`;
  const url = `https://${host}${pathname}`;

  try {
    if (request.method === 'GET') {
      const authorization = await buildCosAuth({
        secretId: COS_SECRET_ID,
        secretKey: COS_SECRET_KEY,
        method: 'GET',
        pathname,
        host,
      });

      const cosRes = await fetch(url, {
        method: 'GET',
        headers: { Host: host, Authorization: authorization },
      });

      if (cosRes.status === 404) {
        return jsonResponse({ exists: false, state: null }, 200, origin);
      }
      if (!cosRes.ok) {
        const text = await cosRes.text();
        return jsonResponse(
          { error: `读取 COS 失败 (${cosRes.status})`, detail: text.slice(0, 200) },
          502,
          origin
        );
      }

      const state = await cosRes.json();
      return jsonResponse({ exists: true, state }, 200, origin);
    }

    if (request.method === 'PUT') {
      const bodyStr = await request.text();
      if (!bodyStr || bodyStr.length > 2 * 1024 * 1024) {
        return jsonResponse({ error: '同步数据无效或超过 2MB 限制' }, 400, origin);
      }

      const authorization = await buildCosAuth({
        secretId: COS_SECRET_ID,
        secretKey: COS_SECRET_KEY,
        method: 'PUT',
        pathname,
        host,
      });

      const cosRes = await fetch(url, {
        method: 'PUT',
        headers: {
          Host: host,
          Authorization: authorization,
          'Content-Type': 'application/json; charset=utf-8',
        },
        body: bodyStr,
      });

      if (!cosRes.ok) {
        const text = await cosRes.text();
        return jsonResponse(
          { error: `写入 COS 失败 (${cosRes.status})`, detail: text.slice(0, 200) },
          502,
          origin
        );
      }

      return jsonResponse({ ok: true, syncedAt: Date.now() }, 200, origin);
    }

    return jsonResponse({ error: 'Method Not Allowed' }, 405, origin);
  } catch (err) {
    return jsonResponse(
      { error: '云同步请求异常', detail: err instanceof Error ? err.message : String(err) },
      500,
      origin
    );
  }
}

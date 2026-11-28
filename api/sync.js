import crypto from 'node:crypto';

/**
 * Vercel Serverless Function: /api/sync
 * 零外部依赖，直接读写腾讯云 COS（使用 COS XML API V5 签名）
 *
 * 请在 Vercel 项目 Settings -> Environment Variables 中配置以下环境变量：
 * - COS_SECRET_ID   : 腾讯云子账号 SecretId（仅授予目标桶读写权限）
 * - COS_SECRET_KEY  : 腾讯云子账号 SecretKey
 * - COS_BUCKET      : 存储桶名称，例如 my-bucket-1250000000
 * - COS_REGION      : 存储桶地域，例如 ap-beijing / ap-shanghai / ap-guangzhou
 * - SYNC_TOKEN      : 自定义家庭同步口令，例如 yaohua2027（手机和平板填同一个即可）
 * - COS_OBJECT_KEY  : （可选）保存路径，默认 yaohua-progress/state.json
 */

function sha1Hex(str) {
  return crypto.createHash('sha1').update(str).digest('hex');
}

function hmacSha1Hex(key, str) {
  return crypto.createHmac('sha1', key).update(str).digest('hex');
}

function buildCosAuth({ secretId, secretKey, method, pathname, host }) {
  const now = Math.floor(Date.now() / 1000);
  const keyTime = `${now - 60};${now + 600}`;
  const signKey = hmacSha1Hex(secretKey, keyTime);
  const httpString = `${method.toLowerCase()}\n${pathname}\n\nhost=${host}\n`;
  const stringToSign = `sha1\n${keyTime}\n${sha1Hex(httpString)}\n`;
  const signature = hmacSha1Hex(signKey, stringToSign);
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

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-sync-token');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  const {
    COS_SECRET_ID,
    COS_SECRET_KEY,
    COS_BUCKET,
    COS_REGION,
    SYNC_TOKEN,
    COS_OBJECT_KEY = 'yaohua-progress/state.json',
  } = process.env;

  if (!COS_SECRET_ID || !COS_SECRET_KEY || !COS_BUCKET || !COS_REGION || !SYNC_TOKEN) {
    return res.status(500).json({ error: '服务端未完成 COS 环境变量配置' });
  }

  const clientToken = String(req.headers['x-sync-token'] || '');
  if (!clientToken || clientToken !== SYNC_TOKEN) {
    return res.status(401).json({ error: '同步口令不正确' });
  }

  const host = `${COS_BUCKET}.cos.${COS_REGION}.myqcloud.com`;
  const pathname = COS_OBJECT_KEY.startsWith('/') ? COS_OBJECT_KEY : `/${COS_OBJECT_KEY}`;
  const url = `https://${host}${pathname}`;

  try {
    if (req.method === 'GET') {
      const authorization = buildCosAuth({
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
        return res.status(200).json({ exists: false, state: null });
      }
      if (!cosRes.ok) {
        const text = await cosRes.text();
        return res.status(502).json({ error: `读取 COS 失败 (${cosRes.status})`, detail: text.slice(0, 200) });
      }

      const state = await cosRes.json();
      return res.status(200).json({ exists: true, state });
    }

    if (req.method === 'PUT') {
      const bodyStr = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {});
      if (!bodyStr || bodyStr.length > 2 * 1024 * 1024) {
        return res.status(400).json({ error: '同步数据无效或超过 2MB 限制' });
      }

      const authorization = buildCosAuth({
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
        return res.status(502).json({ error: `写入 COS 失败 (${cosRes.status})`, detail: text.slice(0, 200) });
      }

      return res.status(200).json({ ok: true, syncedAt: Date.now() });
    }

    return res.status(405).json({ error: 'Method Not Allowed' });
  } catch (err) {
    return res.status(500).json({
      error: '云同步请求异常',
      detail: err instanceof Error ? err.message : String(err),
    });
  }
}

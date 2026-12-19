const fs = require('node:fs/promises');
const { setTimeout: delay } = require('node:timers/promises');
const { MicrosoftAuthenticator, MojangClient } = require('@xmcl/user');

const AUTHORITY = 'https://login.microsoftonline.com/consumers/oauth2/v2.0';
const SCOPE = 'XboxLive.signin';

async function readClientId(file) {
  let value = process.env.CATVISUALS_MICROSOFT_CLIENT_ID;
  if (!value) {
    try {
      value = JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, '')).microsoftClientId;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  if (!value) return null;
  if (typeof value !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) {
    throw new Error('Укажите Microsoft Application (client) ID в launcher-config.json.');
  }
  return value;
}

async function signIn(clientId, { fetchUrl, verifyDevice, signal }) {
  async function request(route, data) {
    const response = await fetchUrl(AUTHORITY + '/' + route, {
      method: 'POST',
      body: new URLSearchParams({ client_id: clientId, ...data }),
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
    });
    return response.json();
  }

  const device = await request('devicecode', { scope: SCOPE });
  if (typeof device.device_code !== 'string' || typeof device.user_code !== 'string'
      || !Number.isFinite(device.expires_in)) {
    throw new Error('Microsoft не выдал код входа. Проверьте настройки регистрации приложения.');
  }
  const verification = new URL(device.verification_uri);
  if (verification.protocol !== 'https:' || !['microsoft.com', 'www.microsoft.com', 'login.microsoftonline.com'].includes(verification.hostname)
      || verification.username || verification.password || verification.port
      || !/^\/(?:devicelogin|link)\/?$/i.test(verification.pathname)) {
    throw new Error('Microsoft вернул неподдерживаемый адрес подтверждения.');
  }
  if (!await verifyDevice(device.user_code, verification.href)) return null;

  const expires = Date.now() + device.expires_in * 1000;
  let interval = Math.max(5, Number(device.interval) || 5) * 1000;
  while (Date.now() < expires) {
    await delay(interval, undefined, { signal });
    const token = await request('token', {
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: device.device_code,
    });
    if (token.error === 'authorization_pending') continue;
    if (token.error === 'slow_down') {
      interval += 5000;
      continue;
    }
    if (typeof token.access_token !== 'string') throw new Error('Microsoft не подтвердил вход.');
    const xbox = new MicrosoftAuthenticator({ fetch: fetchUrl });
    const mojang = new MojangClient({ fetch: fetchUrl });
    try {
      const xbl = await xbox.authenticateXboxLive(token.access_token, signal);
      const xsts = await xbox.authorizeXboxLive(xbl.Token, 'rp://api.minecraftservices.com/', signal);
      const user = xsts.DisplayClaims.xui[0];
      const minecraft = await xbox.loginMinecraftWithXBox(user.uhs, xsts.Token, signal);
      const accessToken = minecraft.access_token;
      const ownership = await mojang.checkGameOwnership(accessToken, signal);
      if (!ownership.items?.length) throw new Error('Missing ownership');
      const { id, name } = await mojang.getProfile(accessToken, signal);
      if (!/^[a-f0-9]{32}$/i.test(id) || typeof name !== 'string' || !name) throw new Error('Missing profile');
      const expiresAt = Date.now() + Math.max(0, Number(minecraft.expires_in) - 60) * 1000;
      return { profile: { id, name }, accessToken, clientId, xuid: user.xid, expiresAt };
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (error.status === 403) throw new Error('Microsoft не разрешил этому приложению вход в Minecraft.');
      throw new Error('Не удалось подтвердить профиль Minecraft Java. Проверьте, что у этого аккаунта есть игра.');
    }
  }
  throw new Error('Код Microsoft истёк. Запустите вход заново.');
}

module.exports = { readClientId, signIn };

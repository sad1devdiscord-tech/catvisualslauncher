const fs = require('node:fs/promises');
const path = require('node:path');
const { atomicWrite } = require('./install.cjs');

const API = '/cgi-bin/auth.cgi/api/launcher';
const CLIENT_ID = 'catvisuals-launcher';
const DEFAULT_ORIGIN = 'https://catvisuals.ru';

class ServiceError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function validateOrigin(value) {
  const url = new URL(value);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:'))
      || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Укажите HTTPS-адрес сайта без пути в launcher-config.json.');
  }
  return url.origin;
}

async function readOrigin(file) {
  if (process.env.CATVISUALS_URL) return validateOrigin(process.env.CATVISUALS_URL);
  let bytes;
  try {
    bytes = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return DEFAULT_ORIGIN;
    throw error;
  }
  const { siteUrl } = JSON.parse(bytes.replace(/^\uFEFF/, ''));
  return siteUrl ? validateOrigin(siteUrl) : DEFAULT_ORIGIN;
}

function safeIdentity(login) {
  if (typeof login !== 'string' || !login.trim() || login.length > 128) {
    throw new Error('Сайт вернул некорректный профиль.');
  }
  return login;
}

function secret(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._~-]{22,4096}$/.test(value)) {
    throw new Error('Сайт вернул некорректные данные для входа.');
  }
  return value;
}

class Accounts {
  constructor({ origin, userData, safeStorage, openBrowser, fetchUrl = fetch }) {
    this.origin = origin;
    this.openBrowser = openBrowser;
    this.fetchUrl = fetchUrl;
    this.safeStorage = safeStorage;
    this.file = path.join(userData, 'catvisuals-account.enc');
    this.accessActive = false;
    this.token = null;
  }

  canStore() {
    return this.safeStorage.isEncryptionAvailable()
      && (process.platform !== 'linux' || this.safeStorage.getSelectedStorageBackend() !== 'basic_text');
  }

  async request(route, { method = 'GET', token, signal, json } = {}) {
    if (!this.origin) throw new Error('Сайт CatVisuals ещё не подключён.');
    const headers = { Accept: 'application/json' };
    if (json) headers['Content-Type'] = 'application/json';
    if (token) {
      headers.Authorization = `Bearer ${token}`;
      headers['X-CatVisuals-Authorization'] = headers.Authorization;
    }
    const timeout = AbortSignal.timeout(12_000);
    let response;
    try {
      response = await this.fetchUrl(this.origin + route, {
        method, headers, body: json ? JSON.stringify(json) : undefined, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      throw new ServiceError(0, 'Не удалось связаться с сайтом CatVisuals.');
    }
    if (!response.ok) {
      const messages = {
        401: 'Сессия истекла. Войдите через сайт снова.',
        404: 'Страница или запрос входа недоступны.',
        410: 'Время ожидания закончилось. Начните вход заново.',
        429: 'Слишком много попыток. Попробуйте через минуту.',
      };
      throw new ServiceError(response.status, messages[response.status] || `Сайт ответил HTTP ${response.status}.`);
    }
    return response.status === 204 ? {} : response.json();
  }

  async restore() {
    if (!this.origin || !this.canStore()) return null;
    let saved;
    try {
      saved = JSON.parse(this.safeStorage.decryptString(await fs.readFile(this.file)));
    } catch (error) {
      if (error.code !== 'ENOENT') await fs.rm(this.file, { force: true });
      return null;
    }
    if (saved.origin !== this.origin) return null;
    this.token = secret(saved.token);
    return this.verify();
  }

  async getClientAccount(token) {
    if (!token) return null;
    try {
      const profile = await this.request(API + '/me', { token });
      return profile.access_active === true ? safeIdentity(profile.username) : null;
    } catch (error) {
      if (error.status === 401) return null;
      throw error;
    }
  }

  async verify() {
    this.accessActive = false;
    if (!this.token) return null;
    try {
      const profile = await this.request(API + '/me', { token: this.token });
      const login = safeIdentity(profile.username);
      this.accessActive = profile.access_active === true;
      return login;
    } catch (error) {
      if (error.status !== 401) throw error;
      this.token = null;
      await fs.rm(this.file, { force: true });
      return null;
    }
  }

  async signIn(signal, awaitingBrowser) {
    const response = await this.request(API + '/device/start', {
      method: 'POST', json: { client_id: CLIENT_ID }, signal,
    });
    const deviceCode = secret(response.device_code);
    const verification = new URL(response.verification_url);
    if (verification.origin !== this.origin || verification.username || verification.password
        || !/^\/cgi-bin\/auth\.cgi\/launcher\/verify\/[A-Z2-9]+$/.test(verification.pathname)
        || verification.search || verification.hash) {
      throw new Error('Сайт вернул некорректную ссылку для входа.');
    }
    const interval = Math.max(3, Number(response.interval) || 3) * 1000;
    const deadline = Date.now() + Math.min(600, Number(response.expires_in) || 600) * 1000;
    signal.throwIfAborted();
    await this.openBrowser(verification.href);
    awaitingBrowser();

    const { setTimeout: delay } = require('node:timers/promises');
    while (Date.now() + interval <= deadline) {
      await delay(interval, undefined, { signal });
      const result = await this.request(API + '/device/poll', {
        method: 'POST', json: { client_id: CLIENT_ID, device_code: deviceCode }, signal,
      });
      if (result.status === 'pending') continue;
      if (result.status !== 'approved') throw new Error('Сайт не подтвердил вход.');

      const token = secret(result.token);
      const profile = await this.request(API + '/me', { token, signal });
      const login = safeIdentity(profile.username);
      signal.throwIfAborted();
      if (this.canStore()) {
        const bytes = this.safeStorage.encryptString(JSON.stringify({ origin: this.origin, token }));
        await atomicWrite(this.file, bytes);
      }
      this.token = token;
      return login;
    }
    throw new Error('Время ожидания закончилось. Начните вход заново.');
  }

  async signOut() {
    if (this.token) {
      try {
        await this.request(API + '/logout', { method: 'POST', token: this.token });
      } catch (error) {
        if (error.status !== 401) throw error;
      }
    }
    this.token = null;
    await fs.rm(this.file, { force: true });
  }
}

module.exports = { Accounts, readOrigin };

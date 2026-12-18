const fs = require('node:fs/promises');
const path = require('node:path');
const { atomicWrite } = require('./install.cjs');

const LOGIN_TIMEOUT = 300_000;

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
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const { siteUrl } = JSON.parse(bytes.replace(/^\uFEFF/, ''));
  return siteUrl ? validateOrigin(siteUrl) : null;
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
    this.file = path.join(userData, 'account.enc');
    this.token = null;
  }

  canStore() {
    return this.safeStorage.isEncryptionAvailable()
      && (process.platform !== 'linux' || this.safeStorage.getSelectedStorageBackend() !== 'basic_text');
  }

  async request(route, { method = 'GET', token, signal } = {}) {
    if (!this.origin) throw new Error('Сайт CatVisuals ещё не подключён.');
    const headers = { Accept: 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const timeout = AbortSignal.timeout(12_000);
    let response;
    try {
      response = await this.fetchUrl(this.origin + route, {
        method, headers, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      throw new ServiceError(0, 'Не удалось связаться с сайтом CatVisuals.');
    }
    if (!response.ok) {
      const messages = {
        401: 'Сессия истекла. Войдите через сайт снова.',
        404: 'Страница или запрос входа недоступны.',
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

  async verify() {
    if (!this.token) return null;
    try {
      const { login } = await this.request('/api/session', { token: this.token });
      return safeIdentity(login);
    } catch (error) {
      if (error.status !== 401) throw error;
      this.token = null;
      await fs.rm(this.file, { force: true });
      return null;
    }
  }

  async signIn(signal, awaitingBrowser) {
    const response = await this.request('/api/browser', { method: 'POST', signal });
    const id = secret(response.id);
    const pairingSecret = secret(response.secret);
    await this.openBrowser(`${this.origin}/browser/${encodeURIComponent(id)}`);
    awaitingBrowser();

    const deadline = Date.now() + LOGIN_TIMEOUT;
    const { setTimeout: delay } = require('node:timers/promises');
    while (Date.now() < deadline) {
      await delay(2500, undefined, { signal });
      const result = await this.request(`/api/browser/${encodeURIComponent(id)}`, {
        method: 'POST', token: pairingSecret, signal,
      });
      if (result.pending === true) continue;

      signal.throwIfAborted();
      const token = secret(result.token);
      const login = safeIdentity(result.login);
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
        await this.request('/api/logout', { method: 'POST', token: this.token });
      } catch (error) {
        if (error.status !== 401) throw error;
      }
    }
    this.token = null;
    await fs.rm(this.file, { force: true });
  }
}

module.exports = { Accounts, readOrigin };

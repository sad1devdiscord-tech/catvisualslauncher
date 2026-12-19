const { app, BrowserWindow, clipboard, dialog, ipcMain, net, safeStorage, shell } = require('electron');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Accounts, readOrigin } = require('./auth.cjs');
const { GAME, FABRIC, install, startGame, atomicWrite } = require('./install.cjs');
const { MEMORY_MAX, normalize, diskInfo } = require('./preferences.cjs');
const { readClientId, signIn: microsoftSignIn } = require('./microsoft.cjs');

let window;
let accounts;
let pairing;
let installing = false;
let settingsFile;
let microsoftClientId;
let game;
let gameIdentity;
let preferenceWrites = Promise.resolve();
let friendRequest = 0;
const state = {
  game: GAME, fabric: FABRIC, preferences: normalize(), memoryMax: MEMORY_MAX,
  disk: null, friends: [], friendState: 'idle', login: null, connected: false,
  status: '', phase: 'idle',
};

function update(changes) {
  Object.assign(state, changes);
  if (window && !window.isDestroyed()) window.webContents.send('state', { ...state });
}

function handler(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) {
      throw new Error('Недопустимый источник команды.');
    }
    try {
      return await fn(...args);
    } catch (error) {
      update({ status: error.message || 'Не удалось выполнить действие.' });
      return null;
    }
  });
}

async function refreshDisk() {
  const { directory } = state.preferences;
  const disk = await diskInfo(directory);
  if (state.preferences.directory === directory) update({ disk });
}

function savePreferences(changes) {
  const write = preferenceWrites.catch(() => {}).then(async () => {
    const preferences = normalize({ ...state.preferences, ...changes });
    const moved = preferences.directory !== state.preferences.directory;
    await atomicWrite(settingsFile, JSON.stringify(preferences));
    update({ preferences, ...(moved ? { disk: null } : {}) });
    if (moved) void refreshDisk();
  });
  preferenceWrites = write;
  return write;
}

function trackGame(child, behavior) {
  game = child;
  let hidden = false;
  let started = false;
  child.once('exit', code => {
    game = null;
    void refreshDisk();
    if (window && hidden) window.show();
    if (started) update({ status: code === 0 ? '' : 'Minecraft завершился с ошибкой. Проверьте logs/latest.log в папке игры.' });
  });
  child.once('error', () => { game = null; });
  return once(child, 'spawn').then(() => {
    child.unref();
    started = true;
    if (!window || game !== child) return;
    if (behavior === 'hide') {
      hidden = true;
      window.hide();
    } else if (behavior === 'minimize') {
      window.minimize();
    } else if (behavior === 'close') {
      setImmediate(() => window?.close());
    }
  });
}

async function verifyDevice(code, url) {
  const answer = await dialog.showMessageBox(window, {
    type: 'info',
    buttons: ['Скопировать и открыть Microsoft', 'Отмена'],
    defaultId: 0, cancelId: 1,
    message: `Код входа Microsoft: ${code}`,
    detail: 'Откройте страницу Microsoft и вставьте код. Используйте аккаунт с Minecraft Java Edition.',
  });
  if (answer.response !== 0) return false;
  clipboard.writeText(code);
  await shell.openExternal(url);
  update({ status: 'Подтвердите вход Microsoft в браузере.' });
  return true;
}

function registerHandlers() {
  handler('get-state', () => ({ ...state }));
  handler('minimize', () => window.minimize());
  handler('maximize', () => window.isMaximized() ? window.unmaximize() : window.maximize());
  handler('close', () => window.close());

  handler('choose-directory', async () => {
    if (installing) return;
    const choice = await dialog.showOpenDialog(window, {
      title: 'Выберите папку Minecraft', defaultPath: state.preferences.directory, properties: ['openDirectory'],
    });
    if (choice.canceled) return;
    const directory = choice.filePaths[0];
    await savePreferences({ directory });
  });

  handler('save-setting', (key, value) => {
    if (installing || !['memory', 'behavior', 'language'].includes(key)) return;
    return savePreferences({ [key]: value });
  });
  handler('refresh-disk', refreshDisk);
  handler('open-friends-site', () => {
    if (accounts?.origin && state.login) return shell.openExternal(accounts.origin + '/friends');
  });
  handler('refresh-friends', async () => {
    if (!state.login || !accounts?.token) return;
    const id = ++friendRequest;
    update({ friendState: 'loading' });
    try {
      const result = await accounts.request('/api/friends', { token: accounts.token });
      if (!Array.isArray(result.friends)) throw new Error('Invalid friends response');
      const friends = result.friends.slice(0, 1000).filter(friend => friend
        && typeof friend.login === 'string' && friend.login.trim() && friend.login.length <= 128)
        .map(friend => ({ login: friend.login, online: friend.online === true }));
      if (id === friendRequest) update({ friends, friendState: 'ready' });
    } catch (error) {
      if (id !== friendRequest) return;
      if (error.status === 401) {
        accounts.token = null;
        await fs.rm(accounts.file, { force: true });
        update({ login: null, friends: [], friendState: 'idle' });
      } else {
        update({ friendState: 'error' });
      }
    }
  });

  handler('sign-in', async () => {
    if (pairing || installing || state.login) return;
    if (!accounts?.origin) {
      update({ status: 'Сайт входа ещё не подключён к этой сборке.' });
      return;
    }

    pairing = new AbortController();
    const { signal } = pairing;
    update({ phase: 'connecting', status: 'Подготовка входа…' });
    try {
      const login = await accounts.signIn(signal, () => {
        update({ phase: 'browser', status: 'Завершите вход в браузере.' });
      });
      update({ login, status: '' });
    } catch (error) {
      if (!signal.aborted) throw error;
      update({ status: 'Вход отменён.' });
    } finally {
      pairing = null;
      update({ phase: 'idle' });
    }
  });

  handler('cancel-sign-in', () => {
    if (state.phase === 'browser' || state.phase === 'connecting') pairing?.abort();
  });

  handler('sign-out', async () => {
    if (state.phase !== 'idle' || !state.login) return;
    update({ phase: 'signing-out' });
    try {
      await accounts.signOut();
      friendRequest++;
      gameIdentity = null;
      update({ login: null, status: '', friends: [], friendState: 'idle' });
    } finally {
      update({ phase: 'idle' });
    }
  });

  handler('play', async () => {
    if (installing || state.phase !== 'idle') return;
    if (game) {
      update({ status: 'Minecraft уже запущен.' });
      return;
    }
    if (!state.login) {
      update({ status: accounts?.origin ? 'Войдите через сайт CatVisuals.' : 'Сайт входа ещё не подключён к этой сборке.' });
      return;
    }
    installing = true;
    update({ phase: 'installing', status: 'Проверка сессии…' });
    try {
      const login = await accounts.verify();
      if (!login) {
        friendRequest++;
        update({ login: null, friends: [], friendState: 'idle', status: 'Сессия истекла. Войдите через сайт снова.' });
        return;
      }
      if (!accounts.accessActive) {
        update({ status: 'Для запуска нужна активная подписка Cat Visuals.' });
        return;
      }
      const files = await install(state.preferences, status => update({ status }), net.fetch)
        .catch(error => {
          if (!(error instanceof AggregateError)) throw error;
          throw new Error('Не удалось загрузить часть игровых файлов. Проверьте соединение и повторите запуск.', { cause: error });
        });
      void refreshDisk();
      if (!microsoftClientId) {
        update({ status: 'Сборка установлена. Для запуска настройте Microsoft Application (client) ID.' });
        return;
      }
      if (!gameIdentity || gameIdentity.expiresAt <= Date.now()) {
        update({ status: 'Подготовка входа Microsoft…' });
        const identity = await microsoftSignIn(microsoftClientId, {
          fetchUrl: net.fetch, verifyDevice, signal: AbortSignal.timeout(18 * 60_000),
        });
        if (!identity) {
          update({ status: 'Вход Microsoft отменён.' });
          return;
        }
        gameIdentity = identity;
      }
      update({ status: 'Запуск Minecraft…' });
      const child = await startGame(files, state.preferences, gameIdentity);
      await trackGame(child, state.preferences.behavior);
    } finally {
      installing = false;
      update({ phase: 'idle' });
    }
  });
}

function createWindow() {
  window = new BrowserWindow({
    title: 'CatVisuals Launcher',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    width: 1160, height: 720, minWidth: 850, minHeight: 575,
    frame: false, backgroundColor: '#0a101d', show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      sandbox: true, contextIsolation: true, nodeIntegration: false,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.once('ready-to-show', () => window.show());
  window.on('close', event => {
    if (!installing) return;
    event.preventDefault();
    update({ status: 'Дождитесь завершения установки или закройте диалог.' });
  });
  window.on('closed', () => {
    pairing?.abort();
    window = null;
  });
  window.loadFile(path.join(__dirname, 'ui', 'index.html'));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!window) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  });
  app.whenReady().then(async () => {
    if (process.platform === 'win32') app.setAppUserModelId('ru.catvisuals.launcher');
    const userData = app.getPath('userData');
    settingsFile = path.join(userData, 'settings.json');
    try {
      const saved = JSON.parse(await fs.readFile(settingsFile, 'utf8'));
      // The old directory setting identified the official Minecraft Launcher, not the instance.
      if (saved.memory !== undefined) state.preferences = normalize(saved);
    } catch (error) {
      if (error.code !== 'ENOENT') state.status = 'Не удалось прочитать сохранённые настройки.';
    }

    try {
      const config = app.isPackaged ? path.join(path.dirname(process.execPath), 'launcher-config.json')
        : path.join(__dirname, 'launcher-config.json');
      const origin = await readOrigin(config);
      microsoftClientId = await readClientId(config);
      accounts = new Accounts({
        origin, userData, safeStorage, fetchUrl: net.fetch,
        openBrowser: url => shell.openExternal(url),
      });
      state.connected = Boolean(origin);
    } catch (error) {
      state.status = error.message;
    }

    if (accounts?.origin) state.phase = 'restoring';
    registerHandlers();
    createWindow();
    void refreshDisk();
    if (accounts?.origin) {
      try {
        update({ login: await accounts.restore() });
      } catch (error) {
        update({ status: error.message });
      } finally {
        update({ phase: 'idle' });
      }
    }
  }).catch(error => {
    dialog.showErrorBox('CatVisuals Launcher', error.message);
    app.quit();
  });

  app.on('window-all-closed', () => app.quit());
}

const { app, BrowserWindow, dialog, ipcMain, net, safeStorage, shell } = require('electron');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Accounts, readOrigin } = require('./auth.cjs');
const { GAME, FABRIC, install, syncClient, atomicWrite } = require('./install.cjs');
const { MEMORY_MAX, normalize, diskInfo } = require('./preferences.cjs');
const { issueTicket } = require('./launch-ticket.cjs');

let window;
let accounts;
let pairing;
let installing = false;
let settingsFile;
let game;
let revokeTicket;
let entitlementWork;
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

async function openMinecraft() {
  let program;
  let args = [];
  if (process.platform === 'win32') {
    for (const root of [process.env['ProgramFiles(x86)'], process.env.ProgramFiles].filter(Boolean)) {
      const executable = path.join(root, 'Minecraft Launcher', 'MinecraftLauncher.exe');
      if (await fs.access(executable).then(() => true, () => false)) {
        program = executable;
        break;
      }
    }
    if (!program) {
      program = 'explorer.exe';
      args = [String.raw`shell:AppsFolder\Microsoft.4297127D64EC6_8wekyb3d8bbwe!Minecraft`];
    }
  } else if (process.platform === 'darwin') {
    program = 'open';
    args = ['-a', 'Minecraft'];
  } else {
    program = 'minecraft-launcher';
  }
  const child = spawn(program, args, { detached: true, stdio: 'ignore', windowsHide: true });
  await once(child, 'spawn');
  child.unref();
}

function onGameLaunch(pid) {
  game = pid;
  update({ status: '' });
  const { behavior } = state.preferences;
  if (behavior === 'hide') window?.hide();
  else if (behavior === 'minimize') window?.minimize();
  else if (behavior === 'close') window?.close();

  const timer = setInterval(() => {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === 'EPERM') return;
      clearInterval(timer);
      game = null;
      if (behavior === 'hide') window?.show();
      void refreshEntitlement();
    }
  }, 2500);
  timer.unref();
}

async function refreshEntitlement(report = false) {
  if (entitlementWork) return entitlementWork;
  if (state.phase !== 'idle' || !state.login || !accounts?.token) return;
  const token = accounts.token;
  const directory = state.preferences.directory;
  entitlementWork = (async () => {
    const active = await accounts.getClientAccount(token);
    if (token !== accounts.token || directory !== state.preferences.directory) return;
    if (!active) await revokeTicket?.();
    await syncClient(directory, active, net.fetch);
    if (!active && report) update({ status: 'Для запуска нужна активная подписка Cat Visuals.' });
  })().catch(error => {
    if (report && token === accounts.token) update({ status: error.message });
  }).finally(() => { entitlementWork = null; });
  return entitlementWork;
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
    if (accounts?.origin && state.login) return shell.openExternal(accounts.origin + '/cgi-bin/auth.cgi/friends');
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
    } catch {
      if (id === friendRequest) update({ friendState: 'error' });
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
      void refreshEntitlement(true);
    }
  });

  handler('cancel-sign-in', () => {
    if (state.phase === 'browser' || state.phase === 'connecting') pairing?.abort();
  });

  handler('sign-out', async () => {
    if (state.phase !== 'idle' || !state.login) return;
    update({ phase: 'signing-out' });
    try {
      await entitlementWork;
      await accounts.signOut();
      await revokeTicket?.();
      friendRequest++;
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
      update({ status: accounts?.origin ? 'Войдите через сайт Cat Visuals.' : 'Сайт входа ещё не подключён к этой сборке.' });
      return;
    }
    installing = true;
    update({ phase: 'installing', status: 'Проверка сессии…' });
    try {
      await entitlementWork;
      const login = await accounts.verify();
      if (!login) {
        await revokeTicket?.();
        await syncClient(state.preferences.directory, false, net.fetch);
        friendRequest++;
        update({ login: null, friends: [], friendState: 'idle', status: 'Сессия истекла. Войдите через сайт снова.' });
        return;
      }
      if (!accounts.accessActive) {
        await revokeTicket?.();
        await syncClient(state.preferences.directory, false, net.fetch);
        update({ status: 'Для запуска нужна активная подписка Cat Visuals.' });
        return;
      }
      const { directory } = state.preferences;
      const token = accounts.token;
      await install(state.preferences, status => update({ status }), net.fetch)
        .catch(error => {
          if (!(error instanceof AggregateError)) throw error;
          throw new Error('Не удалось загрузить часть игровых файлов. Проверьте соединение и повторите запуск.', { cause: error });
        });
      const active = token === accounts.token && await accounts.getClientAccount(token);
      await syncClient(directory, active, net.fetch);
      if (!active) {
        update({ status: 'Для запуска нужна активная подписка Cat Visuals.' });
        return;
      }
      void refreshDisk();
      await revokeTicket?.();
      revokeTicket = await issueTicket(directory, async () => {
        if (token !== accounts.token || state.preferences.directory !== directory) return false;
        const allowed = await accounts.getClientAccount(token);
        if (!allowed) void syncClient(directory, false, net.fetch).catch(() => {});
        return allowed;
      }, onGameLaunch);
      const message = `В Minecraft Launcher запустите Fabric ${GAME} с папкой игры ${directory}.`;
      update({ status: message });
      await openMinecraft().catch(() => {});
    } finally {
      installing = false;
      update({ phase: 'idle' });
    }
  });
}

function createWindow() {
  window = new BrowserWindow({
    title: 'Cat Visuals Launcher',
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
        void refreshEntitlement(true);
      }
      setInterval(() => { void refreshEntitlement(); }, 60_000).unref();
    }
  }).catch(error => {
    dialog.showErrorBox('Cat Visuals Launcher', error.message);
    app.quit();
  });

  app.on('window-all-closed', () => app.quit());
}

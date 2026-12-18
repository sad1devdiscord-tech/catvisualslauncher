const { app, BrowserWindow, dialog, ipcMain, net, safeStorage, shell } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Accounts, readOrigin } = require('./auth.cjs');
const { GAME, FABRIC, defaultGameDirectory, install, atomicWrite } = require('./install.cjs');
const { MEMORY_MAX, normalize, diskInfo, gameRunning } = require('./preferences.cjs');

let window;
let accounts;
let pairing;
let installing = false;
let settingsFile;
let minecraftRoot;
let preferenceWrites = Promise.resolve();
let gameWatch;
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

function spawnApp(binary, args = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

async function openMinecraft() {
  if (process.platform === 'win32') {
    for (const dir of [process.env['ProgramFiles(x86)'], process.env.ProgramFiles].filter(Boolean)) {
      const binary = path.join(dir, 'Minecraft Launcher', 'MinecraftLauncher.exe');
      if (await fs.access(binary).then(() => true, () => false)) return spawnApp(binary);
    }
    return spawnApp('explorer.exe', [String.raw`shell:AppsFolder\Microsoft.4297127D64EC6_8wekyb3d8bbwe!Minecraft`]);
  }
  if (process.platform === 'darwin') return spawnApp('open', ['-a', 'Minecraft']);

  try {
    await spawnApp('minecraft-launcher');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (minecraftRoot.includes('/.var/app/com.mojang.Minecraft/')) {
      await spawnApp('flatpak', ['run', 'com.mojang.Minecraft']);
      return;
    }
    throw new Error('Откройте официальный Minecraft Launcher вручную.');
  }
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

function watchGame(behavior) {
  gameWatch?.abort();
  if (behavior === 'keep') return;
  const watcher = new AbortController();
  gameWatch = watcher;
  const { signal } = watcher;
  const { setTimeout: delay } = require('node:timers/promises');
  const deadline = Date.now() + 45 * 60_000;
  let hidden = false;
  void (async () => {
    while (!signal.aborted && window && (hidden || Date.now() < deadline)) {
      await delay(hidden ? 4000 : 2500, undefined, { signal });
      const running = await gameRunning().catch(() => null);
      if (signal.aborted || !window) return;
      if (hidden && running === false) {
        void refreshDisk();
        window.show();
        return;
      }
      if (!hidden && running === true && !installing) {
        if (behavior === 'close') window.close();
        else if (behavior === 'minimize') window.minimize();
        else {
          window.hide();
          hidden = true;
          continue;
        }
        return;
      }
    }
  })().catch(error => {
    if (!signal.aborted) update({ status: error.message });
  });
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
      update({ login: null, status: '', friends: [], friendState: 'idle' });
    } finally {
      update({ phase: 'idle' });
    }
  });

  handler('play', async () => {
    if (installing || state.phase !== 'idle') return;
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
      const result = await dialog.showMessageBox(window, {
        type: 'question', buttons: ['Продолжить', 'Отмена'], defaultId: 0, cancelId: 1,
        message: 'Закройте Minecraft Launcher перед установкой',
        detail: 'CatVisuals добавит профиль Fabric и откроет официальный Minecraft Launcher.',
      });
      if (result.response !== 0) {
        update({ status: '' });
        return;
      }
      await install(minecraftRoot, state.preferences, status => update({ status }), net.fetch);
      void refreshDisk();
      update({ status: `Профиль готов. Выберите CatVisuals ${GAME} в Minecraft Launcher.` });
      try {
        watchGame(state.preferences.behavior);
        await openMinecraft();
      } catch {
        update({ status: `Профиль готов. Откройте Minecraft Launcher и выберите CatVisuals ${GAME}.` });
      }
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
    gameWatch?.abort();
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
    minecraftRoot = await defaultGameDirectory();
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
      }
    }
  }).catch(error => {
    dialog.showErrorBox('CatVisuals Launcher', error.message);
    app.quit();
  });

  app.on('window-all-closed', () => app.quit());
}

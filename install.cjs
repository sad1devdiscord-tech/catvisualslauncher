const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const GAME = '1.21.4';
const FABRIC = '0.19.2';
const VERSION = `fabric-loader-${FABRIC}-${GAME}`;
const PROFILE = `catvisuals-${GAME}`;
const PROCESS_MARKER = '-Dcatvisuals.launcher.profile=managed';
const MODS = [
  {
    name: 'catvisuals-1.0.0.jar',
    bundled: path.join(__dirname, 'assets', 'catvisuals-1.0.0.jar'),
    hash: 'ef57ee9a82654e1a7fc72dddf61074c0aa84c0b1a4e061462ecf468aa6885562',
    algorithm: 'sha256',
  },
  {
    name: 'fabric-api-0.119.4+1.21.4.jar',
    url: 'https://cdn.modrinth.com/data/P7dR8mSH/versions/p96k10UR/fabric-api-0.119.4%2B1.21.4.jar',
    hash: '1c7871b6af04edc8b8f0dbad12606d67f6118a11',
    algorithm: 'sha1',
  },
];

async function exists(file) {
  return fs.stat(file).then(() => true, error => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
}

async function defaultGameDirectory() {
  const home = os.homedir();
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), '.minecraft');
  }
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'minecraft');
  const normal = path.join(home, '.minecraft');
  const flatpak = path.join(home, '.var/app/com.mojang.Minecraft/.minecraft');
  return !await exists(normal) && await exists(flatpak) ? flatpak : normal;
}

async function atomicWrite(file, bytes) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, bytes, { flag: 'wx', mode: 0o600 });
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

async function download(url, limit, fetchFile) {
  let response;
  try {
    response = await fetchFile(url, { signal: AbortSignal.timeout(45_000), redirect: 'error' });
  } catch {
    throw new Error('Не удалось подключиться к серверу загрузки.');
  }
  if (!response.ok || !response.body) throw new Error(`Сервер загрузки ответил HTTP ${response.status}.`);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new Error('Сервер прислал файл неожиданного размера.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function installMod(mod, directory, fetchFile) {
  const file = path.join(directory, mod.name);
  const matches = data => createHash(mod.algorithm).update(data).digest('hex') === mod.hash;
  if (await exists(file) && matches(await fs.readFile(file))) return;
  const data = mod.bundled ? await fs.readFile(mod.bundled) : await download(mod.url, 16_000_000, fetchFile);
  if (!matches(data)) throw new Error(`Контрольная сумма файла ${mod.name} не совпадает.`);
  await atomicWrite(file, data);
}

async function install(root, { directory, memory }, progress, fetchFile = fetch) {
  const candidates = ['launcher_profiles.json', 'launcher_profiles_microsoft_store.json'];
  const files = [];
  for (const name of candidates) {
    const file = path.join(root, name);
    if (!await exists(file)) continue;
    const original = await fs.readFile(file, 'utf8');
    const config = JSON.parse(original.replace(/^\uFEFF/, ''));
    if (!config || typeof config !== 'object' || Array.isArray(config)
        || (config.profiles !== undefined && (!config.profiles
          || typeof config.profiles !== 'object' || Array.isArray(config.profiles)))) {
      throw new Error(`Неверный формат ${name}.`);
    }
    files.push({ file, original, config });
  }
  if (files.length === 0) {
    throw new Error('Откройте официальный Minecraft Launcher хотя бы один раз. Затем закройте его и повторите установку.');
  }

  progress('Подготовка Fabric Loader…');
  const metadata = await download(`https://meta.fabricmc.net/v2/versions/loader/${GAME}/${FABRIC}/profile/json`, 200_000, fetchFile);
  const version = JSON.parse(metadata);
  if (version.id !== VERSION || version.inheritsFrom !== GAME) {
    throw new Error('Fabric вернул данные для другой версии Minecraft.');
  }
  await atomicWrite(path.join(root, 'versions', VERSION, `${VERSION}.json`), metadata);

  const instance = directory;
  for (const mod of MODS) {
    progress(`Проверка ${mod.name}…`);
    await installMod(mod, path.join(instance, 'mods'), fetchFile);
  }

  progress('Запись профиля Minecraft…');
  for (const { file, original, config } of files) {
    if (await fs.readFile(file, 'utf8') !== original) {
      throw new Error('Minecraft Launcher обновил профили. Закройте его и повторите установку.');
    }
    const now = new Date().toISOString();
    const profiles = config.profiles ??= {};
    const profile = profiles[PROFILE] ??= {
      name: `CatVisuals ${GAME}`, type: 'custom', icon: 'Grass', created: now, lastUsed: now,
    };
    const previous = profile.javaArgs || '-XX:+UnlockExperimentalVMOptions -XX:+UseG1GC';
    const args = previous.replace(/(?:^|\s)(?:-Xmx\d+[kKmMgG]?|-Dcatvisuals\.launcher\.profile=\S+)/g, ' ').trim();
    Object.assign(profile, {
      lastVersionId: VERSION, gameDir: instance,
      javaArgs: `${args} -Xmx${memory}M ${PROCESS_MARKER}`.trim(),
    });
    const updated = JSON.stringify(config, null, 2) + '\n';
    if (updated !== original) await atomicWrite(file, updated);
  }

  return instance;
}

module.exports = { GAME, FABRIC, defaultGameDirectory, install, atomicWrite, PROCESS_MARKER };

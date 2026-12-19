const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Version, launch } = require('@xmcl/core');
const {
  getVersionList, installVersion, installDependencies, DEFAULT_RUNTIME_ALL_URL, resolveJava,
} = require('@xmcl/installer');

const GAME = '1.21.4';
const FABRIC = '0.19.2';
const VERSION = `fabric-loader-${FABRIC}-${GAME}`;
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

function runtimeFile(directory, file) {
  const resolved = path.resolve(directory, file);
  if (resolved === directory || !resolved.startsWith(directory + path.sep)) {
    throw new Error('Некорректный путь в каталоге Java.');
  }
  return resolved;
}

async function installJava(directory, target, fetchFile) {
  const platform = {
    win32: 'windows-x64', linux: 'linux',
    darwin: process.arch === 'arm64' ? 'mac-os-arm64' : 'mac-os',
  }[process.platform];
  const index = JSON.parse(await download(DEFAULT_RUNTIME_ALL_URL, 2_000_000, fetchFile));
  const entry = index[platform]?.[target]?.[0];
  if (!entry) throw new Error('Java 21 недоступна для этой платформы.');
  const metadata = await download(entry.manifest.url, 3_000_000, fetchFile);
  if (createHash('sha1').update(metadata).digest('hex') !== entry.manifest.sha1) {
    throw new Error('Не удалось проверить каталог Java.');
  }
  const { files } = JSON.parse(metadata);
  const queue = Object.entries(files);
  for (const [file, item] of queue) {
    if (item.type === 'directory') await fs.mkdir(runtimeFile(directory, file), { recursive: true });
  }
  const downloads = queue.filter(([, item]) => item.type === 'file');
  for (let index = 0; index < downloads.length; index += 6) {
    const results = await Promise.allSettled(downloads.slice(index, index + 6).map(async ([file, item]) => {
      const destination = runtimeFile(directory, file);
      const raw = item.downloads.raw;
      const matches = bytes => bytes.length === raw.size && createHash('sha1').update(bytes).digest('hex') === raw.sha1;
      if (!await exists(destination) || !matches(await fs.readFile(destination))) {
        const data = await download(raw.url, raw.size, fetchFile);
        if (!matches(data)) throw new Error(`Не удалось проверить файл Java: ${file}.`);
        await atomicWrite(destination, data);
      }
      if (item.executable && process.platform !== 'win32') await fs.chmod(destination, 0o755);
    }));
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
  }
  for (const [file, item] of queue) {
    if (item.type !== 'link') continue;
    const destination = runtimeFile(directory, file);
    runtimeFile(directory, path.resolve(path.dirname(destination), item.target));
    if (!await exists(destination)) {
      await fs.symlink(item.target, destination).catch(error => {
        if (error.code !== 'EEXIST') throw error;
      });
    }
  }
  await atomicWrite(path.join(directory, '.installed'), String(entry.version.name));
}

async function install({ directory }, progress, fetchFile = fetch, dispatcher) {
  progress(`Загрузка Minecraft ${GAME}…`);
  const manifest = await getVersionList({ fetch: fetchFile });
  const release = manifest.versions.find(entry => entry.id === GAME);
  if (!release) throw new Error(`Версия Minecraft ${GAME} не найдена.`);
  const vanilla = await installVersion(release, directory, { dispatcher });

  progress('Подготовка Fabric Loader…');
  const metadata = await download(`https://meta.fabricmc.net/v2/versions/loader/${GAME}/${FABRIC}/profile/json`, 200_000, fetchFile);
  const version = JSON.parse(metadata);
  if (version.id !== VERSION || version.inheritsFrom !== GAME) {
    throw new Error('Fabric вернул данные для другой версии Minecraft.');
  }
  await atomicWrite(path.join(directory, 'versions', VERSION, `${VERSION}.json`), metadata);

  progress('Загрузка библиотек Fabric и ресурсов игры…');
  const resolved = await Version.parse(directory, VERSION);
  await installDependencies(resolved, { dispatcher });

  for (const mod of MODS) {
    progress(`Проверка ${mod.name}…`);
    await installMod(mod, path.join(directory, 'mods'), fetchFile);
  }

  const target = vanilla.javaVersion?.component || 'java-runtime-delta';
  const runtime = path.join(directory, 'runtime', target);
  const alternatives = process.platform === 'darwin'
    ? [path.join(runtime, 'jre.bundle/Contents/Home/bin/java'), path.join(runtime, 'bin/java')]
    : [path.join(runtime, 'bin', process.platform === 'win32' ? 'java.exe' : 'java')];
  async function resolveInstalledJava() {
    for (const candidate of alternatives) {
      if (await exists(candidate) && (await resolveJava(candidate))?.majorVersion === 21) return candidate;
    }
  }
  const installedJava = await exists(path.join(runtime, '.installed')) && await resolveInstalledJava();
  if (installedJava) return { version: resolved, java: installedJava };
  progress('Подготовка Java 21…');
  await installJava(runtime, target, fetchFile);
  const java = await resolveInstalledJava();
  if (java) return { version: resolved, java };
  throw new Error('Не удалось подготовить Java 21.');
}

function startGame({ version, java }, { directory, memory }, identity) {
  const vars = { auth_xuid: identity.xuid || '', clientid: identity.clientId };
  const replace = arg => arg.replace(/\$\{(auth_xuid|clientid)\}/g, (_, key) => vars[key]);
  const game = version.arguments.game.map(arg => typeof arg === 'string' ? replace(arg)
    : { ...arg, value: Array.isArray(arg.value) ? arg.value.map(replace) : replace(arg.value) });
  const javaPath = process.platform === 'win32' ? path.join(path.dirname(java), 'javaw.exe') : java;
  return launch({
    gamePath: directory,
    javaPath,
    version: { ...version, arguments: { ...version.arguments, game } },
    launcherName: 'CatVisuals',
    launcherBrand: 'CatVisuals',
    gameProfile: identity.profile,
    accessToken: identity.accessToken,
    userType: 'msa',
    maxMemory: memory,
    extraExecOption: { detached: true, stdio: 'ignore', windowsHide: true },
  });
}

module.exports = { GAME, FABRIC, install, startGame, atomicWrite };

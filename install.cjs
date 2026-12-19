const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Version } = require('@xmcl/core');
const {
  getVersionList, installVersion, installDependencies,
} = require('@xmcl/installer');

const GAME = '1.21.4';
const FABRIC = '0.19.2';
const VERSION = `fabric-loader-${FABRIC}-${GAME}`;
const CLIENT = require('./client-release.json');
const LEGACY = {
  name: 'catvisuals-1.0.0.jar',
  hash: 'ef57ee9a82654e1a7fc72dddf61074c0aa84c0b1a4e061462ecf468aa6885562',
};
const FABRIC_API = {
  name: 'fabric-api-0.119.4+1.21.4.jar',
  url: 'https://cdn.modrinth.com/data/P7dR8mSH/versions/p96k10UR/fabric-api-0.119.4%2B1.21.4.jar',
  hash: '1c7871b6af04edc8b8f0dbad12606d67f6118a11',
  algorithm: 'sha1',
};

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
  const data = await download(mod.url, 24_000_000, fetchFile);
  if (!matches(data)) throw new Error(`Контрольная сумма файла ${mod.name} не совпадает.`);
  await atomicWrite(file, data);
}

async function removeClient(directory) {
  const mods = path.join(directory, 'mods');
  for (const { name, hash } of [CLIENT, LEGACY]) {
    const file = path.join(mods, name);
    if (await exists(file) && createHash('sha256').update(await fs.readFile(file)).digest('hex') === hash) {
      await fs.rm(file, { force: true });
    }
  }
}

async function syncClient(directory, active, fetchFile = fetch) {
  if (!active) return removeClient(directory);
  await installMod({ ...CLIENT, algorithm: 'sha256' }, path.join(directory, 'mods'), fetchFile);
  const previous = path.join(directory, 'mods', LEGACY.name);
  if (await exists(previous) && createHash('sha256').update(await fs.readFile(previous)).digest('hex') === LEGACY.hash) {
    await fs.rm(previous, { force: true });
  }
}

async function install({ directory }, progress, fetchFile = fetch, dispatcher) {
  progress(`Загрузка Minecraft ${GAME}…`);
  const manifest = await getVersionList({ fetch: fetchFile });
  const release = manifest.versions.find(entry => entry.id === GAME);
  if (!release) throw new Error(`Версия Minecraft ${GAME} не найдена.`);
  await installVersion(release, directory, { dispatcher });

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

  await installMod(FABRIC_API, path.join(directory, 'mods'), fetchFile);
}

module.exports = { GAME, FABRIC, install, syncClient, atomicWrite };

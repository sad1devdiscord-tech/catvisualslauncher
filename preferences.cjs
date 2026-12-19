const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const BEHAVIORS = ['hide', 'close', 'keep', 'minimize'];
const LANGUAGES = ['ru', 'uk', 'en', 'de', 'es', 'fr', 'pl', 'pt-BR', 'tr', 'zh-CN'];
const MIB = 1024 ** 2;
const MEMORY_MAX = Math.max(2048, Math.min(16384, Math.floor((os.totalmem() / MIB - 1024) / 512) * 512));
const DIRECTORY = process.platform === 'win32'
  ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'CatVisuals', 'game')
  : path.join(os.homedir(), 'CatVisuals');

function normalize(saved = {}) {
  const { directory, memory, behavior, language } = saved;
  return {
    directory: typeof directory === 'string' && path.isAbsolute(directory) ? directory : DIRECTORY,
    memory: Number.isInteger(memory) && memory % 512 === 0 && memory >= 2048 && memory <= MEMORY_MAX
      ? memory : Math.min(4096, MEMORY_MAX),
    behavior: BEHAVIORS.includes(behavior) ? behavior : 'keep',
    language: LANGUAGES.includes(language) ? language : 'ru',
  };
}

async function folderSize(directory) {
  let total = 0;
  try {
    for await (const entry of await fs.opendir(directory)) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) total += await folderSize(file);
      else if (entry.isFile()) total += (await fs.stat(file)).size;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return total;
}

async function diskInfo(directory) {
  const bytes = await folderSize(directory).catch(() => null);
  let ancestor = directory;
  do {
    try {
      const usage = await fs.statfs(ancestor);
      return { bytes, free: usage.bavail * usage.bsize };
    } catch (error) {
      if (error.code !== 'ENOENT') break;
    }
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  } while (true);
  return { bytes, free: null };
}

module.exports = { MEMORY_MAX, normalize, diskInfo };

'use strict';

const $ = id => document.getElementById(id);
const app = window.launcher;
const behaviors = document.querySelectorAll('input[name=behavior]');
let state;
let section = 'home';
let language;
const t = key => translations[language || 'ru'][key];

function view(next) {
  section = next;
  for (const id of ['home', 'friends', 'settings']) {
    const selected = id === next;
    $(id).hidden = !selected;
    const tab = $(id + '-tab');
    tab.classList.toggle('selected', selected);
    if (selected) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  }
  if (next === 'friends') void app.refreshFriends();
  if (next === 'settings') void app.refreshDisk();
}

function translate(code) {
  if (language === code) return;
  language = code;
  document.documentElement.lang = code;
  for (const element of document.querySelectorAll('[data-i18n]')) {
    element.textContent = t(element.dataset.i18n);
  }
  for (const [id, key] of Object.entries({
    'home-tab': 'home', 'friends-tab': 'friends', 'settings-tab': 'settings',
    'profile-settings': 'settings', minimize: 'minimize', maximize: 'maximize', close: 'close',
  })) {
    $(id).title = t(key);
    $(id).setAttribute('aria-label', t(key));
  }
  document.querySelector('.rail').setAttribute('aria-label', t('settings'));
}

function units(value, number, unit) {
  return Intl.NumberFormat(language, { style: 'unit', unit, maximumFractionDigits: 2 }).format(value / number);
}

function showMemory(memory) {
  $('memory-value').textContent = units(memory, 1024, 'gigabyte');
}

function renderFriends() {
  const { login, connected, friendState, friends } = state;
  $('friends-site').disabled = !login;
  $('refresh-friends').disabled = !login || friendState === 'loading';
  const empty = !connected ? 'friendsDisconnected' : !login ? 'friendsLogin'
    : friendState === 'loading' ? 'friendsLoading' : friendState === 'error' ? 'friendsError'
      : friendState === 'ready' && !friends.length ? 'friendsEmpty' : null;
  $('friends-message').textContent = empty ? t(empty) : '';
  $('friends-list').replaceChildren(...friends.map(friend => {
    const item = document.createElement('li');
    const name = document.createElement('span');
    const status = document.createElement('small');
    name.textContent = friend.login;
    status.textContent = t(friend.online ? 'online' : 'offline');
    if (friend.online) status.classList.add('online');
    item.append(name, status);
    return item;
  }));
}

function render(next) {
  const previous = state;
  state = next;
  const { preferences, login, connected, phase, disk } = state;
  translate(preferences.language);
  const waiting = phase === 'connecting' || phase === 'browser';
  const busy = phase !== 'idle';
  $('title-account').textContent = login || t('guest');
  $('hero-game').textContent = state.game;
  $('play-text').textContent = phase === 'installing' ? t('installing') : `${t('play')} ${state.game}`;
  $('play').disabled = busy;

  $('directory').textContent = preferences.directory;
  $('choose-directory').disabled = phase === 'installing';
  $('memory').disabled = phase === 'installing';
  $('behavior').disabled = phase === 'installing';
  $('language').disabled = phase === 'installing';
  $('memory').max = state.memoryMax;
  $('memory').value = preferences.memory;
  showMemory(preferences.memory);
  for (const option of behaviors) option.checked = option.value === preferences.behavior;
  $('language').value = language;
  $('disk-estimate').textContent = `${t('estimate')} · ${units(4, 1, 'gigabyte')}`;
  $('disk-actual').textContent = [
    disk?.bytes != null && `${t('used')} · ${units(disk.bytes, 1024 ** 3, 'gigabyte')}`,
    disk?.free != null && `${t('free')} · ${units(disk.free, 1024 ** 3, 'gigabyte')}`,
  ].filter(Boolean).join('   /   ');

  $('connection-text').textContent = t(connected ? 'webLogin' : 'offlineSite');
  $('online-dot').classList.toggle('online', connected);
  $('account-title').textContent = login || t(waiting ? 'confirm' : 'loginTitle');
  $('account-description').textContent = t(login ? 'accountLabel' : waiting ? 'browser' : connected ? 'loginRequired' : 'connect');
  $('sign-in').hidden = Boolean(login) || waiting;
  $('sign-in').disabled = busy || !connected;
  $('cancel').hidden = !waiting;
  $('sign-out').hidden = !login;
  $('sign-out').disabled = busy;

  $('status').hidden = !state.status;
  $('status').textContent = state.status;
  renderFriends();
  if (section === 'friends' && login && !previous?.login) void app.refreshFriends();
}

for (const id of ['home', 'friends', 'settings']) $(id + '-tab').onclick = () => view(id);
$('profile-settings').onclick = () => view('settings');
$('memory').oninput = event => showMemory(Number(event.target.value));
$('memory').onchange = event => app.saveSetting('memory', Number(event.target.value));
$('behavior').onchange = event => {
  if (event.target.name === 'behavior' && event.target.checked) {
    void app.saveSetting('behavior', event.target.value);
  }
};
$('language').onchange = event => app.saveSetting('language', event.target.value);

for (const [element, method] of Object.entries({
  minimize: 'minimize', maximize: 'maximize', close: 'close', play: 'play',
  'choose-directory': 'chooseDirectory', 'sign-in': 'signIn',
  cancel: 'cancelSignIn', 'sign-out': 'signOut',
  'refresh-friends': 'refreshFriends', 'friends-site': 'openFriendsSite',
})) {
  $(element).onclick = async () => {
    try {
      await app[method]();
    } catch {
      $('status').hidden = false;
      $('status').textContent = t('failed');
    }
  };
}

app.onState(render);
app.getState().then(render);

const hero = $('home');
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
hero.addEventListener('pointermove', event => {
  if (reducedMotion.matches || event.pointerType === 'touch') return;
  const rect = hero.getBoundingClientRect();
  const x = (event.clientX - rect.left) / rect.width;
  const y = (event.clientY - rect.top) / rect.height;
  hero.style.setProperty('--light-x', `${x * 100}%`);
  hero.style.setProperty('--light-y', `${y * 100}%`);
  hero.style.setProperty('--art-x', `${(0.5 - x) * 15}px`);
  hero.style.setProperty('--art-y', `${(0.5 - y) * 12}px`);
});
hero.addEventListener('pointerleave', () => {
  for (const variable of ['--light-x', '--light-y', '--art-x', '--art-y']) {
    hero.style.removeProperty(variable);
  }
});

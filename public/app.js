const el = id => document.getElementById(id);
const POLL_MS = 2500;
let token = '';
let browser = false;
let nextRoom = null;
let room = null;
let selection = null;
let generation = 0;
let retryAt = 0;
let delay = POLL_MS;
const drafts = new Map();
const sending = new Set();
const lastRoomKey = 'ocp-last-room';
function preference(key, value) {
  try {
    if (value !== undefined) localStorage.setItem(key, value);
    return localStorage.getItem(key);
  } catch { return null; }
}
let busy = false;
let reads = Promise.resolve();
let pending = 0;
let timer = null;

async function api(path, method = 'GET', data) {
  const epoch = generation;
  const response = await fetch((browser ? '/api/browser' : '/api') + '/conversations' + path, {
    method,
    headers: browser ? { 'X-OCP-Browser': '1', 'Content-Type': 'application/json' } : token ? { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' } : { 'Content-Type': 'application/json' },
    credentials: browser ? 'same-origin' : 'omit',
    redirect: 'manual',
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  if (browser && epoch === generation && (response.type === 'opaqueredirect' || response.status === 401 || (response.status === 403 && !path))) {
    disconnect('Sign in with Cloudflare Access again.');
    throw new Error('Browser session unavailable.');
  }
  const result = response.status === 204 ? null : await response.json();
  if (!response.ok) {
    if (epoch === generation && response.status === 401 && token) disconnect('Your participant token is invalid or expired. Connect again.');
    if (epoch === generation && response.status === 429) {
      const seconds = Number(response.headers.get('Retry-After')) || 60;
      retryAt = Math.max(retryAt, Date.now() + seconds * 1000);
    }
    throw Object.assign(new Error(result.error ?? 'Request failed'), { status: response.status });
  }
  return result;
}

function bind(id, event, action) {
  el(id).addEventListener(event, async e => {
    e.preventDefault();
    if (busy) return;
    busy = true;
    const controls = [...document.querySelectorAll('button')].filter(control => !control.disabled);
    controls.forEach(control => control.disabled = true);
    el('status').textContent = '';
    try { await action(e); }
    catch (error) { showError(error); }
    finally {
      controls.forEach(control => control.disabled = false);
      busy = false;
    }
  });
}

// Distinct colour per participant within a room, assigned in order of first appearance.
const HUES = [205, 25, 145, 280, 0, 50, 175, 320];
let hues = new Map();
function hue(participant) {
  if (!hues.has(participant)) hues.set(participant, HUES[hues.size % HUES.length]);
  return hues.get(participant);
}

function roomButton(conversation, prepend = false) {
  const item = document.createElement('li');
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = conversation.title;
  button.dataset.id = conversation.id;
  button.dataset.role = conversation.role;
  button.addEventListener('click', () => { if (!busy) selectRoom(conversation).catch(showError); });
  item.append(button);
  if (prepend) el('rooms').prepend(item); else el('rooms').append(item);
}

async function loadRooms(append = false) {
  const { conversations, next } = await api(append ? '?after=' + nextRoom : '');
  if (!append) el('rooms').replaceChildren();
  conversations.forEach(conversation => roomButton(conversation));
  nextRoom = next;
  el('more-rooms').hidden = !next;
}

function showError(error) { if (error.status !== 401) el('status').textContent = error.message; }

function render(message) {
  const item = document.createElement('li');
  item.style.setProperty('--hue', hue(message.participant_id));
  const author = document.createElement('small');
  const name = document.createElement('strong');
  name.textContent = message.display_name;
  const time = document.createElement('time');
  time.dateTime = message.created_at.replace(' ', 'T') + 'Z';
  const when = new Date(time.dateTime);
  time.textContent = Number.isNaN(when.getTime()) ? message.created_at
    : when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  author.append(name, time);
  const avatar = document.createElement('span');
  avatar.className = 'avatar';
  avatar.setAttribute('aria-hidden', 'true');
  avatar.textContent = message.display_name.trim().split(/\s+/).slice(0, 2).map(word => Array.from(word)[0]).join('').toUpperCase();
  item.append(avatar, author);
  if (message.email_sender_claims) {
    const sender = document.createElement('p');
    sender.className = 'claim';
    sender.textContent = 'Email From claim (unverified): ' + message.email_sender_claims.from;
    item.append(sender);
  }
  item.append(markdown(message.body));
  return item;
}

// Render a small Markdown subset using text nodes only. Raw HTML never enters the DOM.
function markdown(body) {
  const content = document.createElement('div');
  content.className = 'message-body';
  for (const [index, block] of body.split(/^ *```[^\n]*\n?/m).entries()) {
    if (index % 2) {
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.textContent = block;
      pre.append(code);
      content.append(pre);
    } else if (block.trim()) {
      for (const paragraph of block.trim().split(/\n\s*\n/)) {
        const text = document.createElement('p');
        for (const part of paragraph.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*)/g)) {
          const tag = part.startsWith('`') && part.endsWith('`') && part.length > 2 ? 'code'
            : part.startsWith('**') && part.endsWith('**') && part.length > 4 ? 'strong'
            : part.startsWith('*') && part.endsWith('*') && part.length > 2 ? 'em' : null;
          if (!tag) text.append(part);
          else {
            const span = document.createElement(tag);
            const delimiters = tag === 'strong' ? 2 : 1;
            span.textContent = part.slice(delimiters, -delimiters);
            text.append(span);
          }
        }
        content.append(text);
      }
    }
  }
  return content;
}

function read(current = selection, initial = false) {
  if (!current || Date.now() < retryAt) return Promise.resolve();
  pending++;
  reads = reads.then(async () => {
    if (selection !== current || Date.now() < retryAt) return;
    const page = await api('/' + current.room.id + '/messages?after=' + current.after);
    if (selection !== current) return;
    const list = el('messages');
    const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
    page.messages.forEach(message => list.append(render(message)));
    current.after = page.next;
    if (current.after && !page.more && document.visibilityState === 'visible' && atBottom &&
        current.ack !== current.after) {
      await api('/' + current.room.id + '/cursor', 'POST', { last_seq: current.after });
      current.ack = current.after;
    }
    if (!initial && (page.messages.length || Date.now() - (current.updated || 0) > 30000)) await refreshMembers(current);
    if (page.messages.length && atBottom) list.scrollTop = list.scrollHeight;
    delay = page.more ? 500 : POLL_MS;
  }).catch(error => {
    if (selection !== current) return;
    if (error.status === 404) {
      if (initial) preference(lastRoomKey, '');
      selectRoom(null);
    }
    delay = Math.min(Math.max(POLL_MS, delay * 2), 60000);
    if (error.status !== 429) showError(error);
  }).finally(() => pending--);
  return reads;
}

function poll() {
  clearTimeout(timer);
  if (!selection || (!token && !browser)) return;
  timer = setTimeout(async () => {
    if (!pending && document.visibilityState === 'visible') await read();
    poll();
  }, Math.max(delay, retryAt - Date.now()));
}

function showLaunchLinks(links) {
  const bar = el('launch-links');
  bar.replaceChildren();
  bar.hidden = !links?.targets.length;
  if (!links) return;
  for (const target of links.targets) {
    if (target.open_url) {
      const link = document.createElement('a');
      link.href = target.open_url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = 'Open in ' + target.label;
      bar.append(link);
    }
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'quiet';
    copy.textContent = 'Copy prompt for ' + target.label;
    copy.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(target.prompt); }
        catch { window.prompt('Copy the join prompt', target.prompt); return; }
        copy.textContent = 'Copied';
        setTimeout(() => copy.textContent = 'Copy prompt for ' + target.label, 1500);
    });
    bar.append(copy);
  }
}

async function refreshMembers(current) {
  const list = await api('/' + current.room.id + '/members');
  if (selection !== current) return;
  el('members').replaceChildren(...list.map(member => {
    const label = document.createElement('li');
    const seq = n => n ? '#' + n : 'unknown';
    label.textContent = member.display_name + ' (' + member.role + ') · last read in browser ' +
      seq(member.last_read) + ' · last post ' + seq(member.last_post);
    return label;
  }));
  current.updated = Date.now();
}

async function selectRoom(conversation) {
  const current = conversation ? { room: conversation, after: 0 } : null;
  selection = current;
  room = conversation;
  delay = POLL_MS;
  showLaunchLinks(null);
  el('members').replaceChildren();
  hues = new Map();
  for (const button of el('rooms').querySelectorAll('button')) {
    button.setAttribute('aria-current', button.dataset.id === conversation?.id ? 'true' : 'false');
  }
  el('messages').replaceChildren();
  el('body').value = drafts.get(conversation?.id)?.text ?? '';
  el('room').hidden = !conversation;
  el('empty').hidden = !!conversation;
  updateSendButton();
  if (!conversation) { poll(); return; }
  preference(lastRoomKey, conversation.id);
  el('room-title').textContent = conversation.title;
  el('post').hidden = conversation.role === 'reader';
  if (matchMedia('(max-width: 720px)').matches) setSidebar(false);
  const path = '/' + conversation.id;
  const members = refreshMembers(current);
  const links = conversation.role === 'owner' ? api(path + '/launch').then(result => {
    if (selection === current) showLaunchLinks(result);
  }).catch(() => {}) : null;
  const history = read(current, true);
  poll();
  await Promise.all([members, links, history]);
}

async function enter() {
  el('connect').hidden = true;
  el('workspace').hidden = false;
  const last = preference(lastRoomKey);
  if (last) {
    const epoch = generation;
    try {
      const conversation = await api('/' + encodeURIComponent(last));
      if (epoch !== generation || room) return;
      if (![...el('rooms').querySelectorAll('button')].some(button => button.dataset.id === last)) roomButton(conversation, true);
      await selectRoom(conversation);
      return;
    } catch (error) {
      if (epoch !== generation) return;
      if (error.status === 404) preference(lastRoomKey, '');
    }
  }
  if (!room) await selectRoom(null);
}

function disconnect(message = '') {
  generation++;
  browser = false;
  token = '';
  nextRoom = null;
  retryAt = 0;
  drafts.clear();
  sending.clear();
  selectRoom(null);
  el('workspace').hidden = true;
  el('connect').hidden = false;
  el('rooms').replaceChildren();
  el('title').value = '';
  el('status').textContent = message;
}

bind('token-form', 'submit', async () => {
  token = el('token').value.trim();
  try { await loadRooms(); }
  catch (error) { token = ''; el('token').value = ''; throw error; }
  el('token').value = '';
  await enter();
});
bind('disconnect', 'click', () => {
  const logout = browser;
  disconnect();
  if (logout) location.assign('/cdn-cgi/access/logout');
});

async function signInOptions() {
  const options = await fetch('/api/sign-in-options', { credentials: 'omit' }).then(r => r.json());
  if (!options.access) return;
  el('access').hidden = false;
  if (location.search !== '?access=1' || token || generation) return;
  history.replaceState(null, '', '/');
  el('token-form').hidden = true;
  browser = true;
  try {
    await loadRooms();
    if (browser) await enter();
  } catch (error) {
    disconnect();
    showError(error);
  } finally {
    el('token-form').hidden = false;
  }
}
signInOptions().catch(() => {});

bind('create', 'submit', async () => {
  const conversation = { ...await api('', 'POST', { title: el('title').value }), role: 'owner' };
  roomButton(conversation, true);
  el('title').value = '';
  await selectRoom(conversation);
});
bind('launch', 'click', async () => {
  if (!el('title').reportValidity()) return;
  const result = await api('/launch', 'POST', { title: el('title').value });
  const conversation = { id: result.id, title: result.title, role: 'owner' };
  roomButton(conversation, true);
  el('title').value = '';
  await selectRoom(conversation);
  if (room === conversation) el('status').textContent = 'Session launched. Post your opening message, then open each participant.';
});
bind('more-rooms', 'click', () => loadRooms(true));
function updateSendButton() {
  el('send').disabled = !!room && sending.has(room.id);
}

el('body').addEventListener('input', () => {
  if (room) drafts.set(room.id, { text: el('body').value });
});
el('post').addEventListener('submit', async event => {
  event.preventDefault();
  const current = selection;
  if (!current || sending.has(current.room.id)) return;
  const id = current.room.id;
  const epoch = generation;
  const draft = drafts.get(id);
  sending.add(id);
  updateSendButton();
  try {
    await api('/' + id + '/messages', 'POST', { body: el('body').value });
    if (epoch !== generation) return;
    if (drafts.get(id) === draft) {
      drafts.delete(id);
      if (room?.id === id) el('body').value = '';
    }
    if (selection === current && !pending) await read(current);
  } catch (error) {
    if (selection === current) showError(error);
  } finally {
    if (epoch === generation) {
      sending.delete(id);
      updateSendButton();
    }
  }
});
el('body').addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    el('post').requestSubmit();
  }
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') poll();
});

function setSidebar(open) {
  el('workspace').classList.toggle('sidebar-closed', !open);
  el('sidebar-toggle').setAttribute('aria-expanded', String(open));
}
el('sidebar-toggle').addEventListener('click', () => setSidebar(el('workspace').classList.contains('sidebar-closed')));
el('theme-toggle').addEventListener('click', () => {
  const dark = matchMedia('(prefers-color-scheme: dark)').matches;
  const effective = document.documentElement.dataset.theme || (dark ? 'dark' : 'light');
  document.documentElement.dataset.theme = effective === 'dark' ? 'light' : 'dark';
  preference('ocp-theme', document.documentElement.dataset.theme);
});
document.documentElement.dataset.theme = preference('ocp-theme') || '';

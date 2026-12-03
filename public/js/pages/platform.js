import { ApiError, api } from '../lib/api.js';
import { confirmDialog } from '../lib/confirm-dialog.js';
// Garante autenticação: visitantes vão para o login
// (a mesma resposta é reaproveitada no start(), em vez de pedir /me duas vezes)
const mePromise = api.auth.me();
mePromise.catch(() => location.replace('/login'));

import { $, debounce, escapeHtml, ICON_DOWNLOAD, ICON_USERS, initTabs } from '../lib/dom.js';
import { initSidebar, setSidebarUser } from '../lib/sidebar.js';
import '../lib/reader-link.js';
import { platformFromLocation, platformPath, readerPath, roomPath } from '../lib/routes.js';

// Supabase Client: usado SÓ no upload de anexos do chat.
// Antes era baixado do esm.sh (site de terceiros) em toda visita à página, travando a abertura.
// Agora só é baixado quando alguém realmente envia um anexo.
const supabaseUrl = 'https://abozwskrdzmxljnjlaai.supabase.co';
const supabaseKey = 'sb_publishable_e3uyPCYDct4Xd_Qc7szWsw_yC73UEQq';
let supabasePromise;
function getSupabase() {
  supabasePromise ??= import('https://esm.sh/@supabase/supabase-js@2').then(({ createClient }) =>
    createClient(supabaseUrl, supabaseKey),
  );
  supabasePromise.catch(() => {
    supabasePromise = undefined; // falhou (rede)? permite tentar de novo
  });
  return supabasePromise;
}

const state = { me: null, materials: [], totalMaterials: 0, communities: [], room: null };
let setTab;

/* ---------- Utilidades ---------- */

const formatSize = (n) =>
  n < 1048576 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1048576).toFixed(1)} MB`;
const MAX_UPLOAD = 25 * 1024 * 1024;

let toastTimer;
function say(text) {
  const box = $('msg');
  box.textContent = text;
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (box.hidden = true), 3200);
}

/** Sessão expirada volta para o login; qualquer outro erro vira aviso na tela. */
function handleError(err, fallback) {
  if (err instanceof ApiError && err.status === 401) return location.replace('/login');
  say(err instanceof ApiError ? err.message : fallback);
}

/** Ignora respostas antigas quando o usuário digita mais rápido que a rede. */
function latest() {
  let current = 0;
  return (promise) => {
    const id = ++current;
    return promise.then((value) => (id === current ? value : null));
  };
}

/* ---------- Apostilas ---------- */

const onlyLatestMaterials = latest();

async function loadMaterials() {
  try {
    const data = await onlyLatestMaterials(
      api.materials.list({
        q: $('q').value.trim(),
        category: $('cat').value,
        area: $('area')?.value || '',
        sort: $('sort-mat')?.value || 'recent',
        mine: $('scope-mat')?.value === 'mine' ? '1' : '',
      }),
    );
    if (!data) return;
    state.materials = data.items;
    state.totalMaterials = data.total;
    renderMaterials();
  } catch (err) {
    handleError(err, 'Não foi possível carregar os materiais.');
  }
}

function renderMaterials() {
  const { materials, totalMaterials } = state;
  $('gm').innerHTML = materials.length
    ? materials
        .map((x) => {
          const theme = [x.area, x.discipline].filter(Boolean).join(' · ');
          return (
            `<div class="card"><span class="tag">${escapeHtml(x.category)}</span>` +
            `<span class="tag tag-area">${escapeHtml(x.area || 'Outros')}</span>` +
            `<h3>${escapeHtml(x.title)}</h3>` +
            `<small>${escapeHtml(theme)}<br>Enviado por ${escapeHtml(x.author)} · ${formatSize(x.fileSize)}</small>` +
            (x.description ? `<p class="d">${escapeHtml(x.description)}</p>` : '') +
            `<div class="foot"><div class="foot-meta"><span>${ICON_DOWNLOAD} ${x.downloads} downloads</span>` +
            (x.canDelete || x.mine || state.me?.isAdmin
              ? `<button class="lnk" data-act="delete-material" data-id="${x.id}">Excluir</button>`
              : '') +
            `</div><div class="acts">` +
            (/\.pdf$/i.test(x.fileName || '')
              ? `<a class="btn o sm" data-reader href="${readerPath({ material: x.id })}" target="_blank" rel="noopener">Visualizar</a>`
              : '') +
            `<button class="btn p sm" data-act="download" data-id="${x.id}">Baixar</button></div></div></div>`
          );
        })
        .join('')
    : `<p class="empty">${
        totalMaterials
          ? 'Nenhum material encontrado com esses filtros.'
          : 'Ainda não há materiais. Seja o primeiro a publicar um.'
      }</p>`;
}

function openMaterialModal() {
  closeModals();
  $('mm').classList.add('s');
  $('me').textContent = '';
  $('nt').focus();
}

async function addMaterial(event) {
  event.preventDefault();
  const form = event.target;
  const file = $('nf').files[0];
  const error = $('me');
  error.textContent = '';
  if (!file) return void (error.textContent = 'Escolha o arquivo do material.');
  if (file.size > MAX_UPLOAD) {
    return void (error.textContent = `O arquivo tem ${formatSize(file.size)}. O limite é 25 MB.`);
  }

  const data = new FormData();
  if (!$('na').value) {
    return void (error.textContent = 'Escolha a área em que o material se encaixa.');
  }
  data.set('title', $('nt').value.trim());
  data.set('area', $('na').value);
  data.set('discipline', $('nd').value.trim());
  data.set('category', $('nc').value);
  data.set('description', $('ns').value.trim());
  data.set('file', file);

  const button = $('mb');
  button.disabled = true;
  button.textContent = 'Publicando...';
  try {
    await api.materials.create(data);
    form.reset();
    $('q').value = '';
    $('cat').value = '';
    closeModals();
    await loadMaterials();
    say('Material publicado.');
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) return location.replace('/login');
    error.textContent =
      err instanceof ApiError ? err.message : 'Não foi possível salvar o arquivo. Tente de novo.';
  } finally {
    button.disabled = false;
    button.textContent = 'Publicar';
  }
}

async function downloadMaterial(id) {
  const item = state.materials.find((x) => x.id === id);
  if (!item) return;
  try {
    const blob = await api.materials.download(id);
    const url = URL.createObjectURL(blob);
    const link = Object.assign(document.createElement('a'), { href: url, download: item.fileName });
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    await loadMaterials(); // atualiza o contador de downloads
  } catch (err) {
    handleError(err, 'Não foi possível baixar o arquivo.');
  }
}

async function deleteMaterial(id) {
  if (
    !(await confirmDialog({
      title: 'Excluir apostila?',
      message: 'Tem certeza de que deseja excluir esta apostila? Essa ação não poderá ser desfeita.',
      confirmText: 'Excluir',
    }))
  )
    return;
  try {
    await api.materials.remove(id);
    await loadMaterials();
    say('Apostila excluída.');
  } catch (err) {
    handleError(err, 'Não foi possível excluir a apostila.');
  }
}

/* ---------- Comunidades ---------- */

const onlyLatestCommunities = latest();

async function loadCommunities() {
  try {
    const scope = $('fc')?.value || '';
    const items = await onlyLatestCommunities(
      api.communities.list({
        q: $('qc').value.trim(),
        joined: scope === 'joined' ? '1' : '',
        owned: scope === 'owned' ? '1' : '',
        sort: $('sort-com')?.value || 'default',
      }),
    );
    if (!items) return;
    state.communities = items;
    renderCommunities();
  } catch (err) {
    handleError(err, 'Não foi possível carregar as comunidades.');
  }
}

/** Seletor de arquivo do "Publicar material": caixa tracejada (clique ou arraste), mostra nome e tamanho. */
function initFilePicker() {
  const picker = $('fp-material');
  const input = $('nf');
  const show = () => {
    const file = input.files[0];
    picker.classList.toggle('has-file', Boolean(file));
    $('nf-name').textContent = file ? file.name : 'Escolha ou arraste o arquivo aqui';
    $('nf-sub').textContent = file ? formatSize(file.size) : 'PDF, Word, PowerPoint ou texto · até 25 MB';
    $('nf-action').textContent = file ? 'Trocar' : 'Escolher arquivo';
  };
  input.addEventListener('change', show);
  $('f-material').addEventListener('reset', () => setTimeout(show, 0));
  for (const type of ['dragenter', 'dragover']) picker.addEventListener(type, () => picker.classList.add('dragover'));
  for (const type of ['dragleave', 'drop']) picker.addEventListener(type, () => picker.classList.remove('dragover'));
}

function renderCommunities() {
  const { communities } = state;
  $('gc').innerHTML = communities.length
    ? communities
        .map(
          (x) =>
            `<div class="card"><h3>${escapeHtml(x.name)}</h3><div class="mem">${ICON_USERS} ${x.members}${x.members === 1 ? ' membro' : ' membros'}</div>` +
            `<p class="d">${escapeHtml(x.description)}</p><div class="foot">` +
            (x.mine || state.me?.isAdmin
              ? `<div class="foot-meta"><span></span><button class="lnk" data-act="delete-community" data-id="${x.id}">Excluir</button></div>`
              : '') +
            `<div class="acts">` +
            (x.joined
              ? `<button class="btn p sm" data-act="open-room" data-id="${x.id}">Abrir chat</button>`
              : '') +
            `<button class="btn sm${x.joined ? ' on' : ''}" aria-pressed="${x.joined}" data-act="toggle-community" data-id="${x.id}">` +
            `${x.joined ? 'Participando · Sair' : 'Participar'}</button></div></div></div>`,
        )
        .join('')
    : `<p class="empty">${
        $('fc').value
          ? 'Você ainda não participa de nenhuma comunidade.'
          : 'Nenhuma comunidade encontrada. Crie a primeira sobre esse assunto.'
      }</p>`;
}

async function toggleCommunity(id) {
  const item = state.communities.find((x) => x.id === id);
  if (!item) return;
  try {
    if (item.joined) {
      await api.communities.leave(id);
      say(`Você saiu de ${item.name}.`);
      await loadCommunities();
    } else {
      await api.communities.join(id);
      say(`Você entrou em ${item.name}.`);
      openRoom(id); // entrou: já abre o chat
    }
  } catch (err) {
    handleError(err, 'Não foi possível atualizar sua participação.');
  }
}

function openCommunityModal() {
  closeModals();
  $('mc').classList.add('s');
  $('ce').textContent = '';
  $('cn').focus();
}

async function addCommunity(event) {
  event.preventDefault();
  const name = $('cn').value.trim();
  const description = $('cd').value.trim();
  if (!name || !description) return void ($('ce').textContent = 'Preencha o nome e a descrição.');
  try {
    await api.communities.create({ name, description });
    event.target.reset();
    $('qc').value = '';
    $('fc').value = '';
    closeModals();
    await loadCommunities();
    say('Comunidade criada. Você já é membro.');
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) return location.replace('/login');
    $('ce').textContent = err instanceof ApiError ? err.message : 'Não foi possível criar a comunidade.';
  }
}

async function deleteCommunity(id) {
  if (!confirm('Excluir esta comunidade para todos os membros?')) return;
  try {
    await api.communities.remove(id);
    await loadCommunities();
    say('Comunidade excluída.');
  } catch (err) {
    handleError(err, 'Não foi possível excluir a comunidade.');
  }
}

/* ---------- Sala da comunidade: chat e participantes ---------- */

const POLL_MS = 3000;
const initials = (name) => (name.trim()[0] || '?').toUpperCase();

const formatClock = (iso) =>
  new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });

/** Início do dia de hoje (no fuso de quem está usando): o chat abre só com as mensagens daqui para frente. */
function startOfToday() {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

/** Título do dia no chat: Hoje, Ontem ou a data por extenso. */
function dayLabel(iso) {
  const date = new Date(iso);
  const diff = Math.round((startOfToday() - new Date(date.getFullYear(), date.getMonth(), date.getDate())) / 86400000);
  if (diff === 0) return 'Hoje';
  if (diff === 1) return 'Ontem';
  const text = date.toLocaleDateString('pt-BR', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    ...(date.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }),
  });
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** A URL define a tela: /comunidades/12 abre a sala; /comunidades e /apostilas mostram as abas. */
function route() {
  const { tab, room } = platformFromLocation();
  if (room) return void showRoom(room);
  stopRoom();
  $('v-room').hidden = true;
  $('v-main').hidden = false;
  $('page-head').hidden = false;
  const onCommunities = tab === 'com';
  setTab(onCommunities ? 'com' : 'mat');
  syncSidebar(onCommunities ? 'communities' : 'materials');
  paintHeading(onCommunities);
  if (onCommunities) loadCommunities();
}

/** Cada link do menu mostra só a sua lista: o título e o texto mudam conforme a tela. */
function paintHeading(onCommunities) {
  const title = onCommunities ? 'Explorar comunidades' : 'Explorar materiais';
  const sub = onCommunities
    ? 'Participe de comunidades de estudo ou crie a sua.'
    : 'Adicione apostilas para a turma e baixe as dos colegas.';
  if ($('page-title')) $('page-title').textContent = title;
  if ($('page-sub')) $('page-sub').textContent = sub;
  if ($('topbar-title')) $('topbar-title').textContent = title;
  document.title = `${title} – Estudaí!`;
}

/** Marca na barra lateral qual dos dois links (materiais / comunidades) está ativo. */
function syncSidebar(active) {
  for (const link of document.querySelectorAll(
    '#sidebar a[data-nav="materials"], #sidebar a[data-nav="communities"]',
  )) {
    link.classList.toggle('active', link.dataset.nav === active);
  }
}

/**
 * "Explorar materiais" e "Explorar comunidades" apontam para a mesma página. Em vez de depender
 * do navegador recarregar (ou não) conforme o # da URL, trocamos a aba direto aqui.
 */
function onSidebarNavClick(event) {
  const link = event.target.closest('#sidebar a[data-nav="materials"], #sidebar a[data-nav="communities"]');
  if (!link) return;
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.button === 1) return; // abrir em nova aba
  event.preventDefault();
  goTo(link.dataset.nav === 'communities' ? '/comunidades' : '/apostilas');
}

/** Troca o endereço (sem recarregar a página) e redesenha a tela. */
function goTo(path) {
  if (location.pathname !== path) history.pushState(null, '', path);
  route();
}

function openRoom(id) {
  goTo(roomPath(id));
}

function closeRoom() {
  goTo('/comunidades');
}

function stopRoom() {
  if (state.room) clearInterval(state.room.timer);
  state.room = null;
}

async function showRoom(id) {
  stopRoom();
  let community;
  try {
    community = await api.communities.get(id);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) say('Essa comunidade não existe mais.');
    else handleError(err, 'Não foi possível abrir a comunidade.');
    return closeRoom();
  }
  if (!community.joined) {
    say('Entre na comunidade para ver o chat e os participantes.');
    return closeRoom();
  }

  state.room = {
    id,
    signature: '',
    timer: null,
    ticks: 0,
    dayStart: startOfToday().toISOString(), // só as mensagens de hoje abrem de cara
    today: [],
    older: [], // mensagens anteriores que a pessoa pediu para ver
    hasOlder: false,
    loadingOlder: false,
  };
  $('v-main').hidden = true;
  $('page-head').hidden = true;
  $('v-room').hidden = false;
  $('room-name').textContent = community.name;
  $('room-desc').textContent = community.description;
  $('room-msgs').innerHTML = '';
  $('room-members').innerHTML = '';
  $('room-count').textContent = '';
  $('chat-err').textContent = '';
  $('chat-input').value = '';
  window.scrollTo(0, 0);

  await refreshRoom(true);
  if (state.room?.id !== id) return;
  $('chat-input').focus();
  state.room.timer = setInterval(() => {
    if (document.hidden) return;
    refreshRoom(false);
  }, POLL_MS);
}

/** Busca mensagens (a cada ciclo) e participantes (a cada 3 ciclos). */
async function refreshRoom(first) {
  const room = state.room;
  if (!room || room.refreshing) return;
  room.refreshing = true;
  try {
    const wantMembers = first || room.ticks++ % 3 === 0;
    const [page, members] = await Promise.all([
      api.communities.messages(room.id, { since: room.dayStart }),
      wantMembers ? api.communities.members(room.id) : null,
    ]);
    if (state.room !== room) return; // trocou de tela enquanto carregava
    room.today = page.items;
    if (!room.older.length) room.hasOlder = page.hasMore;
    renderMessages(first);
    if (members) renderMembers(members);
  } catch (err) {
    if (err instanceof ApiError && (err.status === 403 || err.status === 404)) {
      say('Você não tem mais acesso a esta comunidade.');
      return closeRoom();
    }
    if (first) handleError(err, 'Não foi possível carregar o chat.');
  } finally {
    room.refreshing = false;
  }
}

function attachmentHtml(m, roomId) {
  if (!m.attachmentUrl) return '';
  const url = escapeHtml(m.attachmentUrl);
  if (m.attachmentType?.startsWith('image/')) {
    return `<div class="att"><a href="${url}" target="_blank" rel="noopener"><img src="${url}" alt="Anexo" loading="lazy"></a></div>`;
  }
  const reader =
    m.attachmentType === 'application/pdf'
      ? `<a class="btn p sm" data-reader href="${readerPath({ c: roomId, m: m.id })}" target="_blank" rel="noopener">Abrir</a>`
      : '';
  return `<div class="att-actions">${reader}<a class="btn o sm" href="${url}" target="_blank" rel="noopener">Baixar</a></div>`;
}

/**
 * Desenha o chat: [Ver mensagens anteriores] + dias (Hoje, Ontem...) + mensagens.
 * forceScroll: vai para o fim. keepScroll: depois de carregar anteriores, mantém a leitura no mesmo ponto.
 */
function renderMessages(forceScroll, keepScroll = false) {
  const room = state.room;
  const messages = room.older.concat(room.today);
  const signature = `${messages.map((m) => m.id).join(',')}|${room.hasOlder}|${room.loadingOlder}`;
  if (signature === room.signature) return;
  room.signature = signature;

  const box = $('room-msgs');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  const before = { height: box.scrollHeight, top: box.scrollTop };

  const olderButton = room.hasOlder
    ? `<button type="button" class="older-btn" data-act="load-older"${room.loadingOlder ? ' disabled' : ''}>${
        room.loadingOlder ? 'Carregando…' : 'Ver mensagens anteriores'
      }</button>`
    : '';

  let html = olderButton;
  let currentDay = '';
  for (const m of messages) {
    const day = new Date(m.createdAt).toDateString();
    if (day !== currentDay) {
      currentDay = day;
      html += `<div class="day-sep"><span>${dayLabel(m.createdAt)}</span></div>`;
    }
    html +=
      `<div class="bubble${m.mine ? ' me' : ''}">` +
      `<div class="who"><b>${m.mine ? 'Você' : escapeHtml(m.author.name)}</b>` +
      `<time datetime="${m.createdAt}">${formatClock(m.createdAt)}</time>` +
      (m.canDelete ? `<button class="lnk" data-act="delete-message" data-id="${m.id}">Excluir</button>` : '') +
      `</div>` +
      `<p class="txt">${escapeHtml(m.body)}</p>` +
      attachmentHtml(m, room.id) +
      `</div>`;
  }
  if (!room.today.length) {
    html += messages.length
      ? '<div class="day-sep"><span>Hoje</span></div><p class="empty">Ninguém escreveu hoje. Comece a conversa!</p>'
      : room.hasOlder
        ? '<p class="empty">Ninguém escreveu hoje. Comece a conversa!</p>'
        : '<p class="empty">Ninguém escreveu ainda. Comece a conversa!</p>';
  }
  box.innerHTML = html;

  if (keepScroll) box.scrollTop = before.top + (box.scrollHeight - before.height);
  else if (forceScroll || nearBottom) box.scrollTop = box.scrollHeight;
}

/** Botão "Ver mensagens anteriores": busca mais 50 mensagens antes da mais antiga que está na tela. */
async function loadOlder() {
  const room = state.room;
  if (!room || room.loadingOlder || !room.hasOlder) return;
  const oldest = room.older.concat(room.today)[0];
  room.loadingOlder = true;
  renderMessages(false, true);
  try {
    const page = await api.communities.messages(room.id, { before: oldest ? oldest.id : 2147483647 });
    if (state.room !== room) return;
    room.older = page.items.concat(room.older);
    room.hasOlder = page.hasMore;
  } catch (err) {
    handleError(err, 'Não foi possível carregar as mensagens anteriores.');
  } finally {
    room.loadingOlder = false;
    if (state.room === room) renderMessages(false, true);
  }
}

function renderMembers(members) {
  $('room-count').textContent = `(${members.length})`;
  $('room-members').innerHTML = members
    .map(
      (m) =>
        `<li><span class="avatar" aria-hidden="true">${escapeHtml(initials(m.name))}</span>` +
        `<span class="nm">${escapeHtml(m.name)}${m.me ? ' (você)' : ''}</span>` +
        (m.owner ? '<span class="tag">Criador</span>' : '') +
        '</li>',
    )
    .join('');
}

async function sendMessage(event) {
  event.preventDefault();
  const room = state.room;
  const input = $('chat-input');
  const body = input.value.trim();
  if (!room || !body) return;
  $('chat-err').textContent = '';
  input.value = '';
  try {
    // Aqui enviamos apenas texto. Se o back-end suportar, você pode passar o link do arquivo aqui.
    await api.communities.send(room.id, body, null, null);
    room.signature = ''; // força redesenhar com a nova mensagem
    await refreshRoom(true);
  } catch (err) {
    input.value = body; // não perde o texto digitado
    if (err instanceof ApiError && err.status === 401) return location.replace('/login');
    $('chat-err').textContent = err instanceof ApiError ? err.message : 'Não foi possível enviar a mensagem.';
  }
  input.focus();
}

/* ---------- LÓGICA DE UPLOAD DO CHAT ---------- */
async function uploadAttachment(event) {
  const file = event.target.files[0];
  if (!file || !state.room) return;

  const btn = $('btn-attach');
  const input = $('file-input');

  if (file.size > 25 * 1024 * 1024) {
    $('chat-err').textContent = 'O arquivo ultrapassa o limite de 25 MB.';
    input.value = '';
    return;
  }

  $('chat-err').textContent = '';
  btn.disabled = true;
  btn.innerHTML = '⏳';

  try {
    // 1. Solicita autorização temporária ao backend (e já baixa o cliente do Supabase em paralelo).
    const supabasePending = getSupabase();
    const upload = await api.communities.createAttachmentUpload(state.room.id, file);
    const supabase = await supabasePending;

    // 2. Envia o arquivo usando a autorização recebida.
    const { error } = await supabase.storage
      .from('chat-attachments')
      .uploadToSignedUrl(upload.path, upload.token, file, { contentType: upload.contentType });

    if (error) throw error;

    // 3. Registra a mensagem no backend.
    await api.communities.completeAttachmentUpload(state.room.id, {
      path: upload.path,
      body: '',
      attachmentType: file.type || 'application/octet-stream',
    });

    state.room.signature = '';
    await refreshRoom(true);
  } catch (err) {
    console.error('Erro ao enviar anexo:', err);
    $('chat-err').textContent = err.message || 'Erro ao enviar o arquivo. Tente novamente.';
  } finally {
    btn.disabled = false;
    btn.innerHTML = `<svg viewBox="0 0 24 24"><path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48"></path></svg>`;
    input.value = '';
  }
}

/* ---------- LÓGICA DO MODAL DE MATERIAIS (OPÇÃO 2) ---------- */
async function abrirModalMateriais() {
  $('modal-materiais').classList.add('s');
  const lista = $('lista-materiais-chat');
  lista.innerHTML =
    '<p style="text-align:center;color:var(--mut);font-size:13px">Carregando materiais...</p>';

  try {
    const data = await api.materials.list({ sort: 'recent' });

    if (data.items.length === 0) {
      lista.innerHTML =
        '<p style="text-align:center;color:var(--mut);font-size:13px">Nenhum material encontrado.</p>';
      return;
    }

    lista.innerHTML = data.items
      .map(
        (m) => `
  <button type="button" class="card-material-chat">
    <strong style="color:var(--fg); font-size:14px">${escapeHtml(m.title)}</strong>
    <span style="color:var(--mut); font-size:12px">${escapeHtml(m.category)} · ${escapeHtml(m.author)}</span>
  </button>
`,
      )
      .join('');

    // Registra os cliques sem usar onclick inline
    lista.querySelectorAll('.card-material-chat').forEach((botao, index) => {
      const material = data.items[index];

      botao.addEventListener('click', () => {
        window.enviarMaterialDoChat(material.id, material.title, material.fileName || 'Arquivo.pdf');
      });
    });
  } catch {
    lista.innerHTML =
      '<p style="text-align:center;color:var(--err);font-size:13px">Erro ao carregar materiais.</p>';
  }
}

// Função chamada pelo botão do material

window.enviarMaterialDoChat = async function (id, titulo, nomeArquivo) {
  const room = state.room;

  if (!room) {
    $('chat-err').textContent = 'Abra uma comunidade antes de enviar.';
    return;
  }

  const modal = $('modal-materiais');
  const btn = $('btn-attach');

  modal.classList.remove('s');
  btn.disabled = true;
  btn.textContent = 'Enviando...';
  $('chat-err').textContent = '';

  try {
    // 1. Baixa o material original.
    const blob = await api.materials.download(id);

    if (blob.size > 25 * 1024 * 1024) {
      throw new Error('O material ultrapassa o limite de 25 MB.');
    }

    // 2. Prepara o arquivo.
    const nomeSeguro = (nomeArquivo || 'material.pdf').replace(/[^\w.-]/g, '_');

    const file = new File([blob], nomeSeguro, { type: blob.type || 'application/octet-stream' });

    // 3. Solicita autorização temporária ao backend (e já baixa o cliente do Supabase em paralelo).
    const supabasePending = getSupabase();
    const upload = await api.communities.createAttachmentUpload(room.id, file);
    const supabase = await supabasePending;

    // 4. Envia o arquivo usando a autorização recebida.
    const { error } = await supabase.storage
      .from('chat-attachments')
      .uploadToSignedUrl(upload.path, upload.token, file, { contentType: upload.contentType });

    if (error) throw error;

    // 5. Registra a mensagem no chat.
    await api.communities.completeAttachmentUpload(room.id, {
      path: upload.path,
      body: `Enviou o material: ${titulo}`,
      attachmentType: file.type,
    });

    room.signature = '';
    await refreshRoom(true);
  } catch (err) {
    console.error('Erro ao enviar material:', err);
    $('chat-err').textContent = err.message || 'Não foi possível enviar o material.';
  } finally {
    btn.disabled = false;
    btn.innerHTML = `<svg viewBox="0 0 24 24"><path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48"></path></svg>`;
  }
};

async function deleteMessage(messageId) {
  const room = state.room;
  if (!room || !confirm('Excluir esta mensagem?')) return;
  try {
    await api.communities.removeMessage(room.id, messageId);
    room.older = room.older.filter((m) => m.id !== messageId);
    room.signature = '';
    await refreshRoom(false);
  } catch (err) {
    handleError(err, 'Não foi possível excluir a mensagem.');
  }
}

async function leaveRoom() {
  const room = state.room;
  if (!room || !confirm('Sair desta comunidade? Você perderá o acesso ao chat.')) return;
  try {
    await api.communities.leave(room.id);
    say('Você saiu da comunidade.');
    closeRoom();
    loadCommunities();
  } catch (err) {
    handleError(err, 'Não foi possível sair da comunidade.');
  }
}

/* ---------- Estrutura da página ---------- */

function closeModals() {
  $('mm').classList.remove('s');
  $('mc').classList.remove('s');
  $('modal-materiais')?.classList.remove('s');
}

function bindEvents() {
  const reloadMat = debounce(loadMaterials, 250);
  $('q')?.addEventListener('input', reloadMat);
  $('cat')?.addEventListener('change', loadMaterials);
  $('area')?.addEventListener('change', loadMaterials);
  $('sort-mat')?.addEventListener('change', loadMaterials);
  $('scope-mat')?.addEventListener('change', loadMaterials);

  const reloadCom = debounce(loadCommunities, 250);
  $('qc')?.addEventListener('input', reloadCom);
  $('fc')?.addEventListener('change', loadCommunities);
  $('sort-com')?.addEventListener('change', loadCommunities);

  setTab = initTabs(['mat', 'com'], {
    onChange: (key) => history.replaceState(null, '', platformPath({ tab: key })),
  });

  $('f-material').addEventListener('submit', addMaterial);
  initFilePicker();
  $('f-community').addEventListener('submit', addCommunity);

  const actions = {
    'open-material': openMaterialModal,
    'open-community': openCommunityModal,
    'close-modal': closeModals,
    'close-room': closeRoom,
    'leave-room': leaveRoom,
  };
  const itemActions = {
    download: downloadMaterial,
    'delete-material': deleteMaterial,
    'toggle-community': toggleCommunity,
    'delete-community': deleteCommunity,
    'open-room': openRoom,
    'delete-message': deleteMessage,
    'load-older': loadOlder,
  };
  document.addEventListener('click', (event) => {
    const action = event.target.closest('[data-action]')?.dataset.action;
    if (action) actions[action]?.();
    const item = event.target.closest('[data-act]');
    if (item) itemActions[item.dataset.act]?.(Number(item.dataset.id));
    if (event.target.closest('[data-logout]')) logout(event);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeModals();
  });

  $('f-chat').addEventListener('submit', sendMessage);

  // --- NOVA LÓGICA DO BOTÃO DE ANEXO ---
  const btnAttach = $('btn-attach');
  const attachMenu = $('attach-menu');
  const fileInput = $('file-input');

  // Abre/fecha o menu
  btnAttach?.addEventListener('click', (e) => {
    e.stopPropagation();
    attachMenu.hidden = !attachMenu.hidden;
  });

  // Fecha o menu se clicar fora
  document.addEventListener('click', (e) => {
    if (attachMenu && !attachMenu.hidden && !attachMenu.contains(e.target) && e.target !== btnAttach) {
      attachMenu.hidden = true;
    }
  });

  // Opção 1: Upload do PC
  $('opt-upload-pc')?.addEventListener('click', () => {
    attachMenu.hidden = true;
    fileInput.click();
  });

  // Opção 2: Materiais da Plataforma
  $('opt-upload-plataforma')?.addEventListener('click', () => {
    attachMenu.hidden = true;
    abrirModalMateriais();
  });

  // Evento de mudança do arquivo
  fileInput?.addEventListener('change', uploadAttachment);

  // Busca no modal de materiais
  $('busca-material-chat')?.addEventListener('input', (e) => {
    const termo = e.target.value.toLowerCase();
    const botoes = document.querySelectorAll('#lista-materiais-chat button');
    botoes.forEach((btn) => {
      const titulo = btn.querySelector('strong').textContent.toLowerCase();
      btn.style.display = titulo.includes(termo) ? 'flex' : 'none';
    });
  });

  window.addEventListener('popstate', route);
  document.addEventListener('click', onSidebarNavClick);
}

async function logout(event) {
  event.preventDefault();
  try {
    await api.auth.logout();
  } finally {
    location.replace('/');
  }
}

async function start() {
  // Endereços antigos (/plataforma#comunidades...) viram os novos sem recarregar
  const here = platformFromLocation();
  history.replaceState(null, '', platformPath(here));
  initSidebar({ active: here.tab === 'com' ? 'communities' : 'materials' });

  try {
    state.me = await mePromise;
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) return location.replace('/login');
    return say('Não foi possível conectar ao servidor.');
  }
  const created = state.me.createdAt ? new Date(state.me.createdAt).getTime() : 0;
  const isNew = created && Date.now() - created < 30 * 60 * 1000; // conta com menos de 30 min
  setSidebarUser(state.me);
  $('hi').textContent = isNew
    ? `Bem-vindo, ${state.me.name || 'estudante'}!`
    : `Bem-vindo de volta, ${state.me.name || 'estudante'}!`;
  if (state.me.isAdmin) {
    const link = $('admin-link');
    if (link) link.hidden = false;
    document.querySelectorAll('a[href="/feedback"]').forEach((a) => {
      a.hidden = true;
    });
  }
  bindEvents();
  loadMaterials();
  // Na aba #comunidades o route() já carrega a lista: evita pedir duas vezes.
  if (here.tab !== 'com' || here.room) loadCommunities();
  route();
}

start();

/**
 * Leitor de PDF do Estudaí!
 * - mostra o PDF com o pdf.js (copiar texto, zoom, ir para a página);
 * - marca-texto, sublinhado, caneta e comentário, guardados num "conjunto de marcações";
 * - o link com ?marcacoes=CÓDIGO abre o mesmo conjunto para quem tiver acesso ao arquivo.
 * As marcações guardam só proporções da página (0 a 1): servem em qualquer zoom e tela.
 */
import { ApiError, api } from '../lib/api.js';
import { confirmDialog } from '../lib/confirm-dialog.js';
import { $, escapeHtml } from '../lib/dom.js';
import { readerFromLocation, readerPath } from '../lib/routes.js';

const PALETTE = ['#B58A00', '#2E9E6B', '#2F6FDE', '#E0710B', '#8B3FD6', '#D64545'];
const colorOf = (userId) => PALETTE[Math.abs(Number(userId) || 0) % PALETTE.length];
const KIND_LABEL = { highlight: 'Marca-texto', underline: 'Sublinhado', pen: 'Traço à mão', comment: 'Comentário' };
const HINTS = {
  select: 'Selecione um texto para copiar. Escolha uma ferramenta para marcar.',
  highlight: 'Selecione o trecho que quer destacar.',
  underline: 'Selecione o trecho que quer sublinhar.',
  pen: 'Desenhe com o dedo ou o mouse sobre a página. Para rolar, volte para “Selecionar”.',
  comment: 'Toque no lugar da página onde quer deixar o comentário.',
};
const PIN_ICON =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a8 8 0 01-11.6 7.1L4 20l1-4.6A8 8 0 1121 12z"/></svg>';
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 3;
const MAX_FIT_WIDTH = 1000; // em telas enormes, a página não passa disso no "ajustar à largura"
const POLL_MS = 15000;

const state = {
  me: null,
  ref: null,
  source: null,
  code: null,
  pdfjs: null,
  pdf: null,
  pages: [],
  baseW: 612,
  baseH: 792,
  zoom: 1,
  scale: 1,
  tool: 'select',
  annotations: [],
  current: 1,
  signature: '',
  pointer: 'mouse',
};

const scrollEl = $('conteudo');
const wrapEl = $('rd-wrap');

/* ---------- avisos ---------- */

let toastTimer;
function toast(text) {
  const box = $('rd-toast');
  box.textContent = text;
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (box.hidden = true), 4200);
}

function showState(html) {
  const box = $('rd-state');
  box.innerHTML = html;
  box.hidden = false;
}

function failWith(err, fallback) {
  const messages = {
    403: 'Você não tem acesso a este arquivo. Entre na comunidade em que ele foi enviado.',
    404: 'Não encontramos este arquivo ou link de marcações. Ele pode ter sido apagado.',
  };
  const text = err instanceof ApiError ? messages[err.status] || err.message : fallback;
  showState(`<h2>Não foi possível abrir o PDF</h2><p>${escapeHtml(text)}</p><p><a href="/plataforma">Voltar para a plataforma</a></p>`);
  $('rd-title').textContent = 'PDF indisponível';
}

/* ---------- abrir o PDF ---------- */

async function loadPdf(url) {
  const pdfjs = await import('/vendor/pdfjs/pdf.min.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs';
  state.pdfjs = pdfjs;
  const open = (extra) => {
    const task = pdfjs.getDocument({
      url,
      standardFontDataUrl: '/vendor/pdfjs/standard_fonts/',
      isEvalSupported: false,
      enableXfa: false,
      ...extra,
    });
    task.onProgress = ({ loaded, total }) => {
      if (!total) return;
      $('rd-bar').hidden = false;
      $('rd-bar-fill').style.width = `${Math.min(100, Math.round((loaded / total) * 100))}%`;
    };
    return task.promise;
  };
  try {
    return await open({});
  } catch (err) {
    if (['PasswordException', 'InvalidPDFException', 'MissingPDFException'].includes(err?.name)) throw err;
    // Se o servidor de arquivos não aceitar baixar "por partes", tenta o download simples.
    return open({ disableRange: true, disableStream: true });
  }
}

/* ---------- seleção de texto estável ----------
 * Porta do leitor oficial do pdf.js: sem o bloco "endOfContent", arrastar o mouse por um espaço entre
 * linhas faz o navegador selecionar a página inteira. Ele fica sempre colado onde a seleção termina. */
const textLayers = new Map(); // camada de texto -> bloco endOfContent
let selectionFixOn = false;

function bindTextLayer(layer) {
  const end = document.createElement('div');
  end.className = 'endOfContent';
  layer.append(end);
  layer.addEventListener('mousedown', () => layer.classList.add('selecting'));
  textLayers.set(layer, end);
  enableSelectionFix();
}

function enableSelectionFix() {
  if (selectionFixOn) return;
  selectionFixOn = true;
  const reset = (end, layer) => {
    layer.append(end);
    end.style.width = '';
    end.style.height = '';
    layer.classList.remove('selecting');
  };
  let pointerDown = false;
  let previous = null;
  let firefox;
  document.addEventListener('pointerdown', () => (pointerDown = true));
  document.addEventListener('pointerup', () => {
    pointerDown = false;
    textLayers.forEach(reset);
  });
  window.addEventListener('blur', () => {
    pointerDown = false;
    textLayers.forEach(reset);
  });
  document.addEventListener('keyup', () => {
    if (!pointerDown) textLayers.forEach(reset);
  });
  document.addEventListener('selectionchange', () => {
    const selection = document.getSelection();
    if (selection.rangeCount === 0) return void textLayers.forEach(reset);
    const active = new Set();
    for (let i = 0; i < selection.rangeCount; i++) {
      const range = selection.getRangeAt(i);
      for (const layer of textLayers.keys()) if (!active.has(layer) && range.intersectsNode(layer)) active.add(layer);
    }
    for (const [layer, end] of textLayers) {
      if (active.has(layer)) layer.classList.add('selecting');
      else reset(end, layer);
    }
    const first = textLayers.values().next().value;
    if (!first) return;
    firefox ??= getComputedStyle(first).getPropertyValue('-moz-user-select') === 'none';
    if (firefox) return;
    const range = selection.getRangeAt(0);
    const modifyStart =
      previous &&
      (range.compareBoundaryPoints(Range.END_TO_END, previous) === 0 ||
        range.compareBoundaryPoints(Range.START_TO_END, previous) === 0);
    let anchor = modifyStart ? range.startContainer : range.endContainer;
    if (anchor.nodeType === Node.TEXT_NODE) anchor = anchor.parentNode;
    const layer = anchor.parentElement?.closest('.textLayer');
    const end = textLayers.get(layer);
    if (end) {
      end.style.width = layer.style.width;
      end.style.height = layer.style.height;
      anchor.parentElement.insertBefore(end, modifyStart ? anchor : anchor.nextSibling);
    }
    previous = range.cloneRange();
  });
}

/* ---------- páginas: tamanho, desenho e memória ---------- */

function fitScale() {
  const width = Math.min(scrollEl.clientWidth - (scrollEl.clientWidth > 600 ? 32 : 16), MAX_FIT_WIDTH);
  return Math.max(0.2, width / state.baseW);
}

function buildPages() {
  const fragment = document.createDocumentFragment();
  state.pages = [];
  for (let n = 1; n <= state.pdf.numPages; n++) {
    const el = document.createElement('div');
    el.className = 'rd-page';
    el.dataset.page = String(n);
    el.innerHTML =
      '<canvas></canvas><svg class="rd-ann" viewBox="0 0 1 1" preserveAspectRatio="none" aria-hidden="true"></svg>' +
      '<div class="textLayer"></div><div class="rd-pen"></div><div class="rd-pins"></div>';
    fragment.append(el);
    state.pages.push({
      n,
      el,
      canvas: el.querySelector('canvas'),
      svg: el.querySelector('.rd-ann'),
      text: el.querySelector('.textLayer'),
      pins: el.querySelector('.rd-pins'),
      rendered: false,
      token: 0,
      task: null,
      w: 0,
      h: 0,
    });
  }
  wrapEl.replaceChildren(fragment);
}

function sizePage(p) {
  const ratio = p.h && p.w ? p.h / p.w : state.baseH / state.baseW;
  const width = p.w ? p.w * state.scale : state.baseW * state.scale;
  p.el.style.width = `${width}px`;
  p.el.style.height = `${width * ratio}px`;
}

function releasePage(p) {
  textLayers.delete(p.text);
  p.token++;
  p.task?.cancel();
  p.task = null;
  if (!p.rendered) return;
  p.rendered = false;
  p.canvas.width = 0;
  p.canvas.height = 0;
  p.text.replaceChildren();
}

async function renderPage(p) {
  const token = ++p.token;
  const page = await state.pdf.getPage(p.n);
  if (token !== p.token) return;
  const viewport = page.getViewport({ scale: state.scale });
  const unit = page.getViewport({ scale: 1 });
  p.w = unit.width;
  p.h = unit.height;
  sizePage(p);

  let ratio = Math.min(window.devicePixelRatio || 1, 2);
  const maxPixels = 16_000_000; // evita travar celulares com páginas gigantes
  if (viewport.width * viewport.height * ratio * ratio > maxPixels) {
    ratio = Math.sqrt(maxPixels / (viewport.width * viewport.height));
  }
  p.canvas.width = Math.floor(viewport.width * ratio);
  p.canvas.height = Math.floor(viewport.height * ratio);
  const context = p.canvas.getContext('2d');
  p.task = page.render({
    canvasContext: context,
    viewport,
    transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : undefined,
  });
  try {
    await p.task.promise;
  } catch (err) {
    if (err?.name === 'RenderingCancelledException') return;
    throw err;
  }
  if (token !== p.token) return;

  p.text.replaceChildren();
  p.text.style.setProperty('--scale-factor', String(viewport.scale));
  p.text.style.setProperty('--total-scale-factor', String(viewport.scale));
  const textContent = await page.getTextContent();
  if (token !== p.token) return;
  await new state.pdfjs.TextLayer({ textContentSource: textContent, container: p.text, viewport }).render();
  if (token !== p.token) return;
  bindTextLayer(p.text);
  p.rendered = true;
  paintAnnotations(p);
  page.cleanup();
}

let pumping = false;
const queued = new Set();

async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    while (queued.size) {
      // sempre a página mais perto de quem está lendo
      const next = [...queued].sort((a, b) => Math.abs(a.n - state.current) - Math.abs(b.n - state.current))[0];
      queued.delete(next);
      if (!next.rendered) {
        try {
          await renderPage(next);
        } catch (err) {
          console.error('Falha ao desenhar a página', next.n, err);
        }
      }
    }
  } finally {
    pumping = false;
  }
}

/** Desenha as páginas perto da tela e libera a memória das que ficaram longe. */
function updateVisible() {
  const top = scrollEl.scrollTop;
  const view = scrollEl.clientHeight;
  const near = view * 1.5;
  const far = view * 4;
  const middle = top + view * 0.4;
  let current = state.current;
  for (const p of state.pages) {
    const start = p.el.offsetTop;
    const end = start + p.el.offsetHeight;
    if (start <= middle && end > middle) current = p.n;
    if (end >= top - near && start <= top + view + near) {
      if (!p.rendered) queued.add(p);
    } else if (p.rendered && (end < top - far || start > top + view + far)) {
      releasePage(p);
    }
  }
  setCurrent(current);
  pump();
}

function setCurrent(n) {
  if (n === state.current && $('rd-page-input').value) return;
  state.current = n;
  if (document.activeElement !== $('rd-page-input')) $('rd-page-input').value = String(n);
}

let scrollFrame = 0;
scrollEl.addEventListener(
  'scroll',
  () => {
    if (scrollFrame) return;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = 0;
      updateVisible();
    });
  },
  { passive: true },
);

function scrollToPage(n, offset = 0) {
  const page = state.pages[Math.min(Math.max(n, 1), state.pages.length) - 1];
  if (!page) return;
  scrollEl.scrollTop = page.el.offsetTop - 12 + offset;
  updateVisible();
}

/** Troca o zoom mantendo a leitura no mesmo ponto da mesma página. */
function applyScale(zoom = state.zoom) {
  state.zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
  const anchor = state.pages[state.current - 1];
  const fraction = anchor ? (scrollEl.scrollTop - anchor.el.offsetTop) / Math.max(1, anchor.el.offsetHeight) : 0;
  state.scale = fitScale() * state.zoom;
  for (const p of state.pages) {
    releasePage(p);
    sizePage(p);
  }
  if (anchor) scrollEl.scrollTop = anchor.el.offsetTop + fraction * anchor.el.offsetHeight;
  $('zoom-fit').textContent = `${Math.round(state.zoom * 100)}%`;
  updateVisible();
}

let resizeTimer;
let lastWidth = 0;
new ResizeObserver(() => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (!state.pdf || Math.abs(scrollEl.clientWidth - lastWidth) < 2) return;
    lastWidth = scrollEl.clientWidth;
    applyScale();
  }, 150);
}).observe(scrollEl);

/* ---------- marcações: desenho ---------- */

const pct = (value) => Math.round(value * 10000) / 100;

function paintAnnotations(p) {
  const list = state.annotations.filter((a) => a.page === p.n);
  const width = p.el.clientWidth || 1;
  let svg = '';
  let pins = '';
  for (const a of list) {
    const color = escapeHtml(a.color);
    if (a.kind === 'highlight') {
      for (const [x, y, w, h] of a.data.rects || []) {
        svg += `<rect data-id="${a.id}" x="${x}" y="${y}" width="${w}" height="${h}" fill="${color}" fill-opacity="0.38"/>`;
      }
    } else if (a.kind === 'underline') {
      for (const [x, y, w, h] of a.data.rects || []) {
        svg += `<line data-id="${a.id}" x1="${x}" y1="${y + h}" x2="${x + w}" y2="${y + h}" stroke="${color}" stroke-width="2" vector-effect="non-scaling-stroke"/>`;
      }
    } else if (a.kind === 'pen') {
      const points = (a.data.points || []).map(([x, y]) => `${x},${y}`).join(' ');
      const stroke = Math.max(1.5, (a.data.width || 0.004) * width);
      svg += `<polyline data-id="${a.id}" points="${points}" fill="none" stroke="${color}" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>`;
    } else if (a.kind === 'comment') {
      pins += `<button type="button" class="rd-pin" data-id="${a.id}" style="left:${pct(a.data.x)}%;top:${pct(a.data.y)}%;--c:${color}" aria-label="Comentário de ${escapeHtml(a.author.name)}">${PIN_ICON}</button>`;
    }
  }
  p.svg.innerHTML = svg;
  p.pins.innerHTML = pins;
}

function repaintAll() {
  for (const p of state.pages) if (p.rendered) paintAnnotations(p);
}

/* ---------- marcações: lista ---------- */

const whoLabel = (a) => (a.mine ? 'Você' : a.author.name);

function snippet(text, max = 90) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function renderPanel() {
  const sorted = [...state.annotations].sort((a, b) => a.page - b.page || a.id - b.id);
  $('rd-count').textContent = String(sorted.length);
  $('rd-fab-count').textContent = String(sorted.length);
  $('rd-empty').hidden = sorted.length > 0;
  $('rd-list').innerHTML = sorted
    .map((a) => {
      const note = snippet(a.note);
      return (
        `<li class="rd-item"><button type="button" class="rd-item-main" data-goto="${a.id}">` +
        `<b style="color:${escapeHtml(a.color)}">● ${escapeHtml(whoLabel(a))}</b> · pág. ${a.page}` +
        `<small>${KIND_LABEL[a.kind] || 'Marcação'}${note ? `: ${escapeHtml(note)}` : ''}</small></button>` +
        (a.canDelete ? `<button type="button" class="rd-del" data-del="${a.id}">Apagar</button>` : '') +
        `</li>`
      );
    })
    .join('');
}

function flash(id) {
  for (const el of document.querySelectorAll(`[data-id="${id}"]`)) {
    el.classList.add('flash');
    setTimeout(() => el.classList.remove('flash'), 2400);
  }
}

function gotoAnnotation(id) {
  const a = state.annotations.find((x) => x.id === id);
  if (!a) return;
  document.body.classList.remove('rd-panel-open');
  const page = state.pages[a.page - 1];
  const rect = a.data.rects?.[0];
  const y = rect ? rect.at(1) : (a.data.points?.[0]?.[1] ?? a.data.y ?? 0);
  scrollEl.scrollTop = page.el.offsetTop + y * page.el.offsetHeight - scrollEl.clientHeight * 0.3;
  updateVisible();
  setTimeout(() => flash(id), 350);
}

async function removeAnnotation(id) {
  const ok = await confirmDialog({
    title: 'Apagar marcação?',
    message: 'A marcação some para todo mundo que usa este link.',
  });
  if (!ok) return;
  try {
    await api.reader.removeAnnotation(state.code, id);
    state.annotations = state.annotations.filter((a) => a.id !== id);
    state.signature = signatureOf(state.annotations);
    closePopover();
    repaintAll();
    renderPanel();
  } catch (err) {
    toast(err instanceof ApiError ? err.message : 'Não foi possível apagar a marcação.');
  }
}

/* ---------- marcações: criar, atualizar, compartilhar ---------- */

const signatureOf = (list) => list.map((a) => a.id).join(',');

async function ensureSet() {
  if (state.code) return state.code;
  state.code = await api.reader.createSet(state.ref);
  history.replaceState(null, '', readerPath({ code: state.code }));
  return state.code;
}

async function addAnnotation(input) {
  try {
    const code = await ensureSet();
    const item = await api.reader.addAnnotation(code, { color: colorOf(state.me.id), ...input });
    state.annotations.push(item);
    state.signature = signatureOf(state.annotations);
    const page = state.pages[item.page - 1];
    if (page?.rendered) paintAnnotations(page);
    renderPanel();
    return item;
  } catch (err) {
    toast(err instanceof ApiError ? err.message : 'Não foi possível salvar a marcação.');
    return null;
  }
}

async function refreshAnnotations(manual = false) {
  if (!state.code) {
    if (manual) toast('Ainda não há marcações neste arquivo.');
    return;
  }
  try {
    const data = await api.reader.getSet(state.code);
    const signature = signatureOf(data.annotations);
    if (signature !== state.signature) {
      state.annotations = data.annotations;
      state.signature = signature;
      repaintAll();
      renderPanel();
      if (manual) toast('Marcações atualizadas.');
    } else if (manual) {
      toast('Você já está com as marcações mais recentes.');
    }
  } catch (err) {
    if (manual) toast(err instanceof ApiError ? err.message : 'Não foi possível atualizar as marcações.');
  }
}

async function share() {
  try {
    const code = await ensureSet();
    const url = `${location.origin}${readerPath({ code })}`;
    try {
      await navigator.clipboard.writeText(url);
      toast('Link copiado! Quem abrir precisa estar logado e ter acesso ao arquivo.');
    } catch {
      window.prompt('Copie o link e envie para quem quiser:', url);
    }
  } catch (err) {
    toast(err instanceof ApiError ? err.message : 'Não foi possível criar o link.');
  }
}

async function download() {
  const button = $('btn-download');
  button.disabled = true;
  try {
    const { source, fileName, downloadUrl } = state.source;
    let href = downloadUrl;
    let revoke = null;
    if (state.source.kind === 'material') {
      const blob = await api.materials.download(source.material); // conta no "Meus downloads"
      href = URL.createObjectURL(blob);
      revoke = href;
    }
    const link = Object.assign(document.createElement('a'), { href, download: fileName, rel: 'noopener' });
    document.body.append(link);
    link.click();
    link.remove();
    if (revoke) setTimeout(() => URL.revokeObjectURL(revoke), 1500);
  } catch (err) {
    toast(err instanceof ApiError ? err.message : 'Não foi possível baixar o arquivo.');
  } finally {
    button.disabled = false;
  }
}

/* ---------- ferramentas ---------- */

function setTool(tool) {
  state.tool = tool;
  document.body.dataset.tool = tool;
  for (const button of document.querySelectorAll('.rd-tool[data-tool]')) {
    button.setAttribute('aria-pressed', String(button.dataset.tool === tool));
  }
  $('rd-hint').textContent = HINTS[tool];
  closePopover();
  hideSelectionBar();
  getSelection()?.removeAllRanges();
}

/** Junta os retângulos de uma mesma linha de texto num só. */
function mergeLines(rects) {
  const sorted = [...rects].sort((a, b) => a.top - b.top || a.left - b.left);
  const lines = [];
  for (const r of sorted) {
    const last = lines.at(-1);
    const overlap = last ? Math.min(last.bottom, r.bottom) - Math.max(last.top, r.top) : 0;
    if (last && overlap > Math.min(last.height, r.height) * 0.6 && r.left <= last.right + 6) {
      last.left = Math.min(last.left, r.left);
      last.right = Math.max(last.right, r.right);
      last.top = Math.min(last.top, r.top);
      last.bottom = Math.max(last.bottom, r.bottom);
      last.width = last.right - last.left;
      last.height = last.bottom - last.top;
    } else {
      lines.push({ left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height });
    }
  }
  return lines;
}

const round4 = (v) => Math.round(Math.min(1, Math.max(0, v)) * 10000) / 10000;

/** Trechos selecionados em cada página, já em proporção da página. */
function selectedParts() {
  const selection = getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return [];
  const range = selection.getRangeAt(0);
  const all = [...range.getClientRects()];
  const parts = [];
  for (const p of state.pages) {
    if (!p.rendered || !range.intersectsNode(p.text)) continue;
    const box = p.el.getBoundingClientRect();
    const mine = all.filter((r) => {
      const middle = r.top + r.height / 2;
      return r.width > 1 && r.height > 2 && r.height < box.height * 0.5 && middle >= box.top && middle <= box.bottom;
    });
    const lines = mergeLines(mine).slice(0, 80);
    if (!lines.length) continue;
    parts.push({
      page: p.n,
      rects: lines.map((r) => [
        round4((r.left - box.left) / box.width),
        round4((r.top - box.top) / box.height),
        round4(r.width / box.width),
        round4(r.height / box.height),
      ]),
    });
  }
  return parts;
}

async function applySelection() {
  if (state.tool !== 'highlight' && state.tool !== 'underline') return;
  const parts = selectedParts();
  if (!parts.length) return;
  const text = snippet(getSelection().toString(), 200);
  getSelection().removeAllRanges();
  hideSelectionBar();
  for (const [index, part] of parts.entries()) {
    await addAnnotation({ page: part.page, kind: state.tool, data: { rects: part.rects }, note: index === 0 ? text : '' });
  }
}

function hideSelectionBar() {
  $('rd-selbar').hidden = true;
}

function updateSelectionBar() {
  const wants = (state.tool === 'highlight' || state.tool === 'underline') && state.pointer !== 'mouse';
  const selection = getSelection();
  const inside = selection && !selection.isCollapsed && selection.anchorNode && wrapEl.contains(selection.anchorNode);
  $('rd-selbar').hidden = !(wants && inside);
}

let selectionTimer;
document.addEventListener('selectionchange', () => {
  clearTimeout(selectionTimer);
  selectionTimer = setTimeout(updateSelectionBar, 200);
});
document.addEventListener(
  'pointerdown',
  (event) => {
    state.pointer = event.pointerType || 'mouse';
  },
  { capture: true },
);
// Com mouse, marcar é só soltar o botão depois de selecionar.
scrollEl.addEventListener('pointerup', (event) => {
  if (event.pointerType === 'mouse') setTimeout(applySelection, 0);
});
$('btn-mark').addEventListener('click', applySelection);
$('btn-mark-cancel').addEventListener('click', () => {
  getSelection()?.removeAllRanges();
  hideSelectionBar();
});

/* caneta */
let stroke = null;
scrollEl.addEventListener('pointerdown', (event) => {
  if (state.tool !== 'pen') return;
  const layer = event.target.closest('.rd-pen');
  if (!layer || event.button > 0) return;
  event.preventDefault();
  const page = state.pages[Number(layer.parentElement.dataset.page) - 1];
  const box = layer.getBoundingClientRect();
  const live = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
  live.setAttribute('fill', 'none');
  live.setAttribute('stroke', colorOf(state.me.id));
  live.setAttribute('stroke-width', '3');
  live.setAttribute('stroke-linecap', 'round');
  live.setAttribute('stroke-linejoin', 'round');
  live.setAttribute('vector-effect', 'non-scaling-stroke');
  page.svg.append(live);
  stroke = { page, layer, box, live, points: [], id: event.pointerId };
  layer.setPointerCapture(event.pointerId);
  extendStroke(event);
});
scrollEl.addEventListener('pointermove', (event) => {
  if (stroke && event.pointerId === stroke.id) extendStroke(event);
});
const endStroke = async (event) => {
  if (!stroke || event.pointerId !== stroke.id) return;
  const { page, live, points, box } = stroke;
  stroke = null;
  live.remove();
  if (event.type === 'pointercancel' || points.length < 2) return;
  const step = Math.ceil(points.length / 400);
  const kept = points.filter((_, i) => i % step === 0 || i === points.length - 1);
  await addAnnotation({
    page: page.n,
    kind: 'pen',
    data: { points: kept, width: Math.min(0.02, Math.max(0.0005, 3 / box.width)) },
    note: '',
  });
};
scrollEl.addEventListener('pointerup', endStroke);
scrollEl.addEventListener('pointercancel', endStroke);

function extendStroke(event) {
  const { box, points, live } = stroke;
  const x = round4((event.clientX - box.left) / box.width);
  const y = round4((event.clientY - box.top) / box.height);
  const last = points.at(-1);
  if (last && Math.hypot(last[0] - x, last[1] - y) < 0.0015) return;
  points.push([x, y]);
  live.setAttribute('points', points.map(([px, py]) => `${px},${py}`).join(' '));
}

/* comentários */
function popoverAt(clientX, clientY, html) {
  const pop = $('rd-pop');
  pop.innerHTML = html;
  pop.hidden = false;
  const width = pop.offsetWidth;
  const height = pop.offsetHeight;
  pop.style.left = `${Math.max(12, Math.min(clientX - width / 2, window.innerWidth - width - 12))}px`;
  const below = clientY + 14;
  pop.style.top = `${below + height > window.innerHeight - 12 ? Math.max(12, clientY - height - 14) : below}px`;
  return pop;
}

function closePopover() {
  $('rd-pop').hidden = true;
  $('rd-pop').innerHTML = '';
}

function openCommentEditor(event, pageEl) {
  const box = pageEl.getBoundingClientRect();
  const x = round4((event.clientX - box.left) / box.width);
  const y = round4((event.clientY - box.top) / box.height);
  const pop = popoverAt(
    event.clientX,
    event.clientY,
    '<textarea id="rd-note" maxlength="500" placeholder="Escreva seu comentário" aria-label="Comentário"></textarea>' +
      '<div class="rd-pop-actions"><button type="button" class="rd-btn rd-ghost-dark" data-pop="cancel">Cancelar</button>' +
      '<button type="button" class="rd-btn rd-primary" data-pop="save">Salvar</button></div>',
  );
  const field = pop.querySelector('textarea');
  field.focus();
  pop.querySelector('[data-pop="cancel"]').onclick = closePopover;
  pop.querySelector('[data-pop="save"]').onclick = async () => {
    const note = field.value.trim();
    if (!note) return void field.focus();
    closePopover();
    await addAnnotation({ page: Number(pageEl.dataset.page), kind: 'comment', data: { x, y }, note });
  };
}

function openCommentView(id, anchor) {
  const a = state.annotations.find((x) => x.id === id);
  if (!a) return;
  const rect = anchor.getBoundingClientRect();
  const pop = popoverAt(
    rect.left + rect.width / 2,
    rect.bottom,
    `<span class="who" style="color:${escapeHtml(a.color)}">● ${escapeHtml(whoLabel(a))}</span> · pág. ${a.page}` +
      `<p>${escapeHtml(a.note)}</p>` +
      (a.canDelete
        ? '<div class="rd-pop-actions"><button type="button" class="rd-btn rd-ghost-dark" data-pop="delete">Apagar</button></div>'
        : ''),
  );
  const del = pop.querySelector('[data-pop="delete"]');
  if (del) del.onclick = () => removeAnnotation(id);
}

scrollEl.addEventListener('click', (event) => {
  const pin = event.target.closest('.rd-pin');
  if (pin) return void openCommentView(Number(pin.dataset.id), pin);
  if (state.tool !== 'comment') return;
  const page = event.target.closest('.rd-page');
  if (page) openCommentEditor(event, page);
});
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  closePopover();
  hideSelectionBar();
  document.body.classList.remove('rd-panel-open');
});
document.addEventListener('pointerdown', (event) => {
  if (!event.target.closest('#rd-pop, .rd-pin, #conteudo')) closePopover();
});

/* ---------- ligações da tela ---------- */

for (const button of document.querySelectorAll('.rd-tool[data-tool]')) {
  button.addEventListener('click', () => setTool(button.dataset.tool));
}
$('zoom-in').addEventListener('click', () => applyScale(state.zoom * 1.25));
$('zoom-out').addEventListener('click', () => applyScale(state.zoom / 1.25));
$('zoom-fit').addEventListener('click', () => applyScale(1));
$('btn-share').addEventListener('click', share);
$('btn-download').addEventListener('click', download);
$('btn-refresh').addEventListener('click', () => refreshAnnotations(true));
$('btn-panel').addEventListener('click', () => document.body.classList.add('rd-panel-open'));
$('btn-panel-close').addEventListener('click', () => document.body.classList.remove('rd-panel-open'));
$('rd-page-input').addEventListener('change', (event) => {
  const n = Number.parseInt(event.target.value, 10);
  if (Number.isFinite(n)) scrollToPage(n);
  event.target.value = String(state.current);
});
$('rd-list').addEventListener('click', (event) => {
  const go = event.target.closest('[data-goto]');
  if (go) return void gotoAnnotation(Number(go.dataset.goto));
  const del = event.target.closest('[data-del]');
  if (del) removeAnnotation(Number(del.dataset.del));
});
// "Voltar": se o leitor foi aberto a partir do site (nova guia), fecha esta guia e volta para a de origem,
// sem recarregar nada. Se foi aberto direto (link compartilhado), segue para a plataforma.
$('rd-back').addEventListener('click', (event) => {
  let opener = null;
  try {
    opener = window.opener && !window.opener.closed && window.opener.location.origin === location.origin ? window.opener : null;
  } catch {
    opener = null;
  }
  if (!opener) return;
  event.preventDefault();
  try {
    opener.focus();
  } catch {
    /* alguns navegadores não deixam focar: fechar esta guia já devolve a anterior */
  }
  window.close();
  setTimeout(() => {
    if (!window.closed) location.href = $('rd-back').href;
  }, 300);
});

// Link do "Voltar" quando não há guia de origem (apostilas ou a comunidade onde o arquivo foi enviado)
function paintBackLink() {
  const ref = state.ref;
  $('rd-back').href = ref?.c ? `/comunidades/${ref.c}` : '/apostilas';
}

/* ---------- partida ---------- */

function refFromParams(found) {
  const material = Number.parseInt(found.material, 10);
  if (Number.isInteger(material) && material > 0) return { material };
  const c = Number.parseInt(found.c, 10);
  const m = Number.parseInt(found.m, 10);
  return c > 0 && m > 0 ? { c, m } : null;
}

async function start() {
  try {
    state.me = await api.auth.me();
  } catch {
    try {
      sessionStorage.setItem('estudai:next', location.pathname + location.search);
    } catch {
      /* sem sessionStorage: depois de entrar, abra o link de novo */
    }
    return void location.replace('/login');
  }

  const params = readerFromLocation();
  const pageParam = new URLSearchParams(location.search).get('pagina'); // lido antes do endereço ser encurtado
  let setData = null;
  try {
    const code = params.code;
    if (code) {
      setData = await api.reader.getSet(code);
      state.code = code;
      state.ref = setData.source;
    } else {
      state.ref = refFromParams(params);
    }
    if (!state.ref) throw new ApiError(400, 'VALIDATION_ERROR', 'Nenhum arquivo foi informado.');
    state.source = await api.reader.source(state.ref);
    if (!state.code && state.source.mySet) {
      state.code = state.source.mySet;
      setData = await api.reader.getSet(state.code); // volta com as marcações que a pessoa já fez
      history.replaceState(null, '', readerPath({ code: state.code }));
    } else if (!state.code && state.ref) {
      history.replaceState(null, '', readerPath(state.ref)); // link antigo (?material=35) vira /leitor/35
    }
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) return void location.replace('/login');
    return failWith(err, 'Não foi possível abrir este arquivo.');
  }

  state.annotations = setData?.annotations ?? [];
  state.signature = signatureOf(state.annotations);
  $('rd-title').textContent = state.source.title;
  document.title = `${state.source.title} – Leitor – Estudaí!`;
  paintBackLink();
  renderPanel();
  $('btn-panel').hidden = false;

  try {
    state.pdf = await loadPdf(state.source.url);
    const first = await state.pdf.getPage(1);
    const unit = first.getViewport({ scale: 1 });
    state.baseW = unit.width;
    state.baseH = unit.height;
  } catch (err) {
    console.error('Erro ao abrir o PDF', err);
    return failWith(null, 'O arquivo não pôde ser lido. Ele pode estar protegido por senha ou danificado.');
  }

  $('rd-state').hidden = true;
  $('rd-pager').hidden = false;
  $('rd-page-total').textContent = String(state.pdf.numPages);
  $('rd-page-input').max = String(state.pdf.numPages);
  $('btn-download').disabled = false;
  $('btn-share').disabled = false;
  buildPages();
  lastWidth = scrollEl.clientWidth;
  applyScale(1);

  const wanted = Number.parseInt(pageParam, 10);
  if (Number.isFinite(wanted)) scrollToPage(wanted);

  setInterval(() => {
    if (!document.hidden && state.code) refreshAnnotations(false);
  }, POLL_MS);
}

start();

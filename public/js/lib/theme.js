/**
 * Botão de modo escuro / claro (lua e sol) em todas as páginas.
 * A escolha fica em localStorage ("estudai_theme") e vale para o site todo; theme-init.js a aplica antes da pintura.
 */
const KEY = 'estudai_theme';
const root = document.documentElement;
const isDark = () => root.dataset.theme === 'dark';

const ICONS =
  '<svg class="i-moon" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12.8A9 9 0 1111.2 3a7 7 0 009.8 9.8z"/></svg>' +
  '<svg class="i-sun" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/>' +
  '<path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>';

function paint() {
  const dark = isDark();
  for (const button of document.querySelectorAll('.theme-toggle')) {
    button.setAttribute('aria-pressed', String(dark));
    button.title = dark ? 'Voltar ao modo claro' : 'Ativar modo escuro';
  }
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#0d1838' : '#3B2F8F');
}

function setTheme(theme, save = true) {
  if (theme === 'dark') root.dataset.theme = 'dark';
  else delete root.dataset.theme;
  if (save) {
    try {
      localStorage.setItem(KEY, theme);
    } catch {
      /* sem localStorage: vale só até recarregar */
    }
  }
  paint();
}

function makeButton(extraClass = '') {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `theme-toggle ${extraClass}`.trim();
  button.setAttribute('aria-label', 'Modo escuro');
  button.innerHTML = ICONS;
  button.addEventListener('click', () => setTheme(isDark() ? 'light' : 'dark'));
  return button;
}

/** Coloca o botão ao lado do sino (feed) ou no fim da barra de cada página. */
function mount() {
  const bars = document.querySelectorAll('.topbar .actions');
  for (const bar of bars) {
    const button = makeButton('icon-btn');
    const bell = bar.querySelector('#btn-notif')?.parentElement;
    if (bell && bell.parentElement === bar) bar.insertBefore(button, bell);
    else bar.append(button);
  }
  if (bars.length) return;
  const reader = document.querySelector('.rd-actions');
  if (reader) return void reader.prepend(makeButton());
  const nav = document.querySelector('.top nav');
  if (nav) return void nav.append(makeButton());
  const header = document.querySelector('.top header, header');
  if (header) header.append(makeButton());
}

// outra guia mudou o tema: acompanha
window.addEventListener('storage', (event) => {
  if (event.key === KEY) setTheme(event.newValue === 'dark' ? 'dark' : 'light', false);
});

mount();
paint();

/**
 * Endereços curtos do site (sem # nem ?). Um único lugar para montar e ler esses caminhos.
 * Os links antigos (/plataforma#comunidades, /feed#my-files, /leitor?material=35 ...) continuam
 * funcionando: as páginas os convertem para o endereço novo ao abrir.
 */

/** Telas internas da página inicial (feed). */
export const FEED_PATHS = {
  feed: '/feed',
  'my-files': '/meus-arquivos',
  'my-downloads': '/meus-downloads',
  'my-communities': '/minhas-comunidades',
  'admin-communities': '/comunidades-administradas',
};

export function feedViewFromPath(pathname) {
  const clean = pathname.replace(/\/+$/, '') || '/';
  return Object.keys(FEED_PATHS).find((key) => FEED_PATHS[key] === clean) ?? null;
}

/** Telas da página de materiais/comunidades. */
export const roomPath = (id) => `/comunidades/${id}`;

/** /comunidades/12 -> { tab: 'com', room: 12 }; /comunidades -> { tab: 'com' }; resto -> { tab: 'mat' } */
export function platformFromLocation(loc = location) {
  const path = loc.pathname.replace(/\/+$/, '');
  const room = /^\/comunidades\/(\d+)$/.exec(path);
  if (room) return { tab: 'com', room: Number(room[1]) };
  if (path === '/comunidades') return { tab: 'com', room: null };
  if (path === '/apostilas') return { tab: 'mat', room: null };
  // endereços antigos: /plataforma#comunidades, #com, #apostilas, #comunidade-12
  const old = /^#comunidade-(\d+)$/.exec(loc.hash);
  if (old) return { tab: 'com', room: Number(old[1]) };
  if (loc.hash === '#comunidades' || loc.hash === '#com') return { tab: 'com', room: null };
  return { tab: 'mat', room: null };
}

export const platformPath = ({ tab, room }) =>
  room ? roomPath(room) : tab === 'com' ? '/comunidades' : '/apostilas';

/** Leitor: /leitor/35 (apostila), /leitor/comunidade/12/8 (arquivo da sala), /leitor/marcacoes/<codigo>. */
export function readerPath({ material, c, m, code }) {
  if (code) return `/leitor/marcacoes/${encodeURIComponent(code)}`;
  if (material) return `/leitor/${material}`;
  return `/leitor/comunidade/${c}/${m}`;
}

/** Lê o que o leitor deve abrir, tanto do endereço novo quanto dos links antigos (?material=, ?c=&m=, ?marcacoes=). */
export function readerFromLocation(loc = location) {
  const parts = loc.pathname.split('/').filter(Boolean).slice(1).map(decodeURIComponent);
  if (parts[0] === 'marcacoes' && parts[1]) return { code: parts[1] };
  if (parts[0] === 'comunidade' && parts[1] && parts[2]) return { c: parts[1], m: parts[2] };
  if (parts[0] && /^\d+$/.test(parts[0])) return { material: parts[0] };
  const q = new URLSearchParams(loc.search);
  if (q.get('marcacoes')) return { code: q.get('marcacoes') };
  if (q.get('material')) return { material: q.get('material') };
  if (q.get('c') && q.get('m')) return { c: q.get('c'), m: q.get('m') };
  return {};
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const publicDir = path.resolve(import.meta.dirname, '..', 'public');

test('todas as páginas têm o modo escuro: tema aplicado no <head>, dark.css e o botão', () => {
  const pages = fs.readdirSync(publicDir).filter((f) => f.endsWith('.html'));
  assert.ok(pages.length >= 10, 'esperava pelo menos 10 páginas HTML');
  for (const file of pages) {
    const html = fs.readFileSync(path.join(publicDir, file), 'utf8');
    const head = html.slice(0, html.indexOf('</head>'));
    assert.ok(head.includes('js/lib/theme-init.js'), `${file}: falta theme-init.js no <head>`);
    assert.ok(
      head.indexOf('theme-init.js') < head.indexOf('rel="stylesheet"'),
      `${file}: theme-init.js deve vir antes dos estilos (senão a página pisca)`,
    );
    assert.ok(head.includes('css/dark.css'), `${file}: falta css/dark.css`);
    assert.ok(html.includes('js/lib/theme.js'), `${file}: falta js/lib/theme.js`);
  }
});

test('o tema escuro tem as mesmas variáveis de cor do tema claro', () => {
  const vars = (css) => new Set([...css.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]));
  const base = fs.readFileSync(path.join(publicDir, 'css', 'base.css'), 'utf8');
  const root = base.slice(base.indexOf(':root{'), base.indexOf('}', base.indexOf(':root{')));
  const dark = fs.readFileSync(path.join(publicDir, 'css', 'dark.css'), 'utf8');
  const darkRoot = dark.slice(dark.indexOf('{'), dark.indexOf('}'));
  for (const name of vars(root)) assert.ok(vars(darkRoot).has(name), `dark.css não define ${name}`);
});

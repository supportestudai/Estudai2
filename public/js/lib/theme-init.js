/* Aplica o tema salvo ANTES de a página aparecer (evita o "piscar" claro -> escuro). Sem módulos: roda na hora. */
(function () {
  try {
    if (localStorage.getItem('estudai_theme') === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
  } catch {
    /* localStorage indisponível: fica no tema claro */
  }
})();

/**
 * Links "Visualizar"/"Abrir" (a[data-reader]) abrem o leitor numa nova guia ligada à guia atual.
 * Assim o "Voltar" do leitor fecha essa guia e devolve a pessoa à guia de origem, sem recarregar nada.
 * (Um <a target="_blank"> comum não deixa a nova guia saber quem a abriu.)
 */
document.addEventListener('click', (event) => {
  const link = event.target.closest?.('a[data-reader]');
  if (!link || event.defaultPrevented || event.button !== 0) return;
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return; // deixa abrir como o navegador quiser
  const tab = window.open(link.href, '_blank');
  if (tab) event.preventDefault(); // se o navegador bloquear, o link normal (nova guia) continua valendo
});

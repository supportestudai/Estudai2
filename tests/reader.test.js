import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { formWith, signedInClient, startTestServer } from './helpers.js';

const highlight = (page = 3) => ({
  page,
  kind: 'highlight',
  color: '#F5C542',
  note: 'laço for',
  data: { rects: [[0.1, 0.2, 0.5, 0.03]] },
});

describe('leitor de PDF: marcações e links compartilhados', () => {
  let srv, lia, pedro, outsider, material;
  before(async () => {
    srv = await startTestServer();
    lia = await signedInClient(srv);
    pedro = await signedInClient(srv);
    outsider = await signedInClient(srv);
    const res = await lia.client.post('/api/materials', formWith({ name: 'livro-de-c.pdf', title: 'Livro de C' }));
    material = res.data.item;
  });
  after(() => srv.close());

  it('exige login', async () => {
    assert.equal((await srv.client().get(`/api/reader/source?material=${material.id}`)).status, 401);
    assert.equal((await srv.client().get('/api/reader/sets/abcdefgh')).status, 401);
  });

  it('abre a apostila: devolve o arquivo, o link de baixar e nenhum conjunto ainda', async () => {
    const res = await pedro.client.get(`/api/reader/source?material=${material.id}`);
    assert.equal(res.status, 200);
    assert.equal(res.data.title, 'Livro de C');
    assert.equal(res.data.downloadUrl, `/api/materials/${material.id}/download`);
    assert.equal(res.data.mySet, null);
    const file = await pedro.client.get(res.data.url);
    assert.equal(file.status, 200);
    assert.match(file.headers.get('content-type'), /application\/pdf/);
    assert.match(file.headers.get('content-disposition') || '', /inline/);
  });

  it('só abre PDFs e responde 404 para apostila que não existe', async () => {
    const word = await lia.client.post('/api/materials', formWith({ name: 'resumo.docx', title: 'Resumo Word' }));
    assert.equal((await lia.client.get(`/api/reader/source?material=${word.data.item.id}`)).status, 400);
    assert.equal((await lia.client.get('/api/reader/source?material=99999')).status, 404);
    assert.equal((await lia.client.get('/api/reader/source')).status, 400);
  });

  let code;
  it('cria o link de marcações uma vez só por pessoa e apostila', async () => {
    const first = await lia.client.post('/api/reader/sets', { material: material.id });
    assert.equal(first.status, 201);
    code = first.data.code;
    assert.match(code, /^[A-Za-z0-9_-]{6,32}$/);
    const again = await lia.client.post('/api/reader/sets', { material: material.id });
    assert.equal(again.status, 200);
    assert.equal(again.data.code, code);
    const src = await lia.client.get(`/api/reader/source?material=${material.id}`);
    assert.equal(src.data.mySet, code, 'ao reabrir, as marcações dela voltam');
  });

  it('guarda marcações de cada tipo e recusa dados inválidos', async () => {
    const url = `/api/reader/sets/${code}/annotations`;
    assert.equal((await lia.client.post(url, highlight())).status, 201);
    const underline = { ...highlight(3), kind: 'underline', note: '' };
    assert.equal((await lia.client.post(url, underline)).status, 201);
    const pen = { page: 4, kind: 'pen', color: '#2E9E6B', data: { points: [[0.1, 0.1], [0.2, 0.2]], width: 0.004 } };
    assert.equal((await lia.client.post(url, pen)).status, 201);
    const comment = { page: 5, kind: 'comment', note: 'revisar antes da prova', data: { x: 0.3, y: 0.4 } };
    assert.equal((await lia.client.post(url, comment)).status, 201);

    assert.equal((await lia.client.post(url, { ...highlight(), data: { rects: [[2, 0, 0, 0]] } })).status, 400, 'fora da página');
    assert.equal((await lia.client.post(url, { ...comment, note: '   ' })).status, 400, 'comentário vazio');
    assert.equal((await lia.client.post(url, { ...pen, data: {} })).status, 400, 'traço sem pontos');
    assert.equal((await lia.client.post(url, { ...highlight(), color: 'vermelho' })).status, 400, 'cor inválida');
    assert.equal((await lia.client.post(url, { ...highlight(), page: 0 })).status, 400, 'página inválida');
  });

  it('outra pessoa abre o mesmo link, vê tudo e acrescenta as marcações dela', async () => {
    const before = await pedro.client.get(`/api/reader/sets/${code}`);
    assert.equal(before.status, 200);
    assert.deepEqual(before.data.source, { material: material.id });
    assert.equal(before.data.set.mine, false);
    assert.equal(before.data.annotations.length, 4);
    assert.ok(before.data.annotations.every((a) => a.author.name === lia.creds.name && !a.mine && !a.canDelete));

    const added = await pedro.client.post(`/api/reader/sets/${code}/annotations`, highlight(7));
    assert.equal(added.status, 201);
    assert.equal(added.data.item.mine, true);

    const seenByLia = (await lia.client.get(`/api/reader/sets/${code}`)).data.annotations;
    assert.equal(seenByLia.length, 5);
    assert.ok(seenByLia.every((a) => a.canDelete), 'a dona do link pode apagar qualquer marcação');
  });

  it('cada um apaga as suas; a dona do link modera; estranhos não mexem', async () => {
    const all = (await lia.client.get(`/api/reader/sets/${code}`)).data.annotations;
    const liaOne = all.find((a) => a.author.name === lia.creds.name);
    const pedroOne = all.find((a) => a.author.name === pedro.creds.name);
    assert.equal((await pedro.client.del(`/api/reader/sets/${code}/annotations/${liaOne.id}`)).status, 403);
    assert.equal((await outsider.client.del(`/api/reader/sets/${code}/annotations/${pedroOne.id}`)).status, 403);
    assert.equal((await pedro.client.del(`/api/reader/sets/${code}/annotations/${pedroOne.id}`)).status, 204);
    assert.equal((await lia.client.del(`/api/reader/sets/${code}/annotations/${pedroOne.id}`)).status, 404);
    assert.equal((await lia.client.del(`/api/reader/sets/${code}/annotations/${liaOne.id}`)).status, 204);
  });

  it('link inventado ou fora do padrão dá 404', async () => {
    assert.equal((await pedro.client.get('/api/reader/sets/naoexiste123')).status, 404);
    assert.equal((await pedro.client.get('/api/reader/sets/a')).status, 404);
    assert.equal((await pedro.client.post('/api/reader/sets/naoexiste123/annotations', highlight())).status, 404);
  });

  it('apagar a apostila apaga o link e as marcações', async () => {
    assert.equal((await lia.client.del(`/api/materials/${material.id}`)).status, 204);
    assert.equal((await lia.client.get(`/api/reader/sets/${code}`)).status, 404);
    const { n } = await srv.db.get('SELECT COUNT(*)::int AS n FROM annotations');
    assert.equal(n, 0);
  });

  describe('PDF anexado no chat de uma comunidade', () => {
    let room, messageId, chatCode, liaId;
    before(async () => {
      room = (await lia.client.post('/api/communities', { name: 'Turma de C', description: 'Estudos.' })).data.item;
      await pedro.client.put(`/api/communities/${room.id}/membership`);
      liaId = (await srv.db.get('SELECT id FROM users WHERE email = $1', [lia.creds.email])).id;
      const row = await srv.db.get(
        `INSERT INTO community_messages (community_id, user_id, body, attachment_url, attachment_type)
         VALUES ($1, $2, '', $3, 'application/pdf') RETURNING id`,
        [room.id, liaId, `${room.id}/${liaId}/11111111-2222-3333-4444-555555555555-apostila-c.pdf`],
      );
      messageId = row.id;
    });

    it('quem não participa da comunidade não abre o arquivo nem cria marcações', async () => {
      const q = `c=${room.id}&m=${messageId}`;
      assert.equal((await outsider.client.get(`/api/reader/source?${q}`)).status, 403);
      assert.equal((await outsider.client.post('/api/reader/sets', { c: room.id, m: messageId })).status, 403);
    });

    it('membros criam e compartilham o link; quem está fora não consegue abrir', async () => {
      const created = await lia.client.post('/api/reader/sets', { c: room.id, m: messageId });
      assert.equal(created.status, 201);
      chatCode = created.data.code;
      assert.equal((await pedro.client.post(`/api/reader/sets/${chatCode}/annotations`, highlight())).status, 201);
      const seen = await lia.client.get(`/api/reader/sets/${chatCode}`);
      assert.deepEqual(seen.data.source, { c: room.id, m: messageId });
      assert.equal(seen.data.annotations.length, 1);
      assert.equal((await outsider.client.get(`/api/reader/sets/${chatCode}`)).status, 403);
    });

    it('se o arquivo do chat não puder ser lido do armazenamento, avisa em vez de quebrar', async () => {
      const res = await pedro.client.get(`/api/reader/source?c=${room.id}&m=${messageId}`);
      // 503: armazenamento não configurado (testes); 404: configurado, mas o arquivo de teste não existe lá
      assert.ok([404, 503].includes(res.status), `status inesperado: ${res.status}`);
    });

    it('apagar a mensagem apaga o link; quem saiu da comunidade perde o acesso', async () => {
      await pedro.client.del(`/api/communities/${room.id}/membership`);
      assert.equal((await pedro.client.get(`/api/reader/sets/${chatCode}`)).status, 403);
      assert.equal((await lia.client.del(`/api/communities/${room.id}/messages/${messageId}`)).status, 204);
      assert.equal((await lia.client.get(`/api/reader/sets/${chatCode}`)).status, 404);
    });
  });
});

describe('leitor de PDF: banco sem as tabelas das marcações', () => {
  let srv, lia;
  before(async () => {
    srv = await startTestServer();
    lia = await signedInClient(srv);
    // simula um banco cujo contador de migrações já passou do código: as tabelas não existem e não serão migradas
    await srv.db.pool.query('DROP TABLE IF EXISTS annotations, annotation_sets');
    await srv.db.pool.query("INSERT INTO schema_migrations (version) VALUES (9999) ON CONFLICT DO NOTHING");
  });
  after(async () => {
    await srv.db.pool.query('DELETE FROM schema_migrations WHERE version = 9999');
    await srv.close();
  });

  it('cria as tabelas sozinho na primeira chamada em vez de dar erro interno', async () => {
    const res = await lia.client.get('/api/reader/sets/naoexiste123');
    assert.equal(res.status, 404, 'link inexistente, mas sem erro 500');
    const found = await srv.db.get("SELECT to_regclass('annotation_sets') AS t");
    assert.ok(found.t, 'a tabela passou a existir');
  });
});


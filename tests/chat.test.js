import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { signedInClient, startTestServer } from './helpers.js';

describe('chat e participantes da comunidade', () => {
  let srv, owner, member, outsider, room;
  before(async () => {
    srv = await startTestServer();
    owner = await signedInClient(srv);
    member = await signedInClient(srv);
    outsider = await signedInClient(srv);
    const res = await owner.client.post('/api/communities', { name: 'Sala de testes', description: 'Chat.' });
    room = res.data.item;
    await member.client.put(`/api/communities/${room.id}/membership`);
  });
  after(() => srv.close());

  const base = () => `/api/communities/${room.id}`;

  it('detalhe da comunidade mostra se o usuário participa', async () => {
    assert.equal((await owner.client.get(base())).data.item.joined, true);
    assert.equal((await outsider.client.get(base())).data.item.joined, false);
    assert.equal((await owner.client.get('/api/communities/9999')).status, 404);
  });

  it('quem não participa não vê chat nem participantes e não escreve', async () => {
    assert.equal((await outsider.client.get(`${base()}/messages`)).status, 403);
    assert.equal((await outsider.client.get(`${base()}/members`)).status, 403);
    assert.equal((await outsider.client.post(`${base()}/messages`, { body: 'oi' })).status, 403);
  });

  it('exige login', async () => {
    assert.equal((await srv.client().get(`${base()}/messages`)).status, 401);
  });

  it('lista participantes com o criador primeiro', async () => {
    const { items } = (await member.client.get(`${base()}/members`)).data;
    assert.deepEqual(
      items.map((m) => [m.name, m.owner, m.me]),
      [
        [owner.creds.name, true, false],
        [member.creds.name, false, true],
      ],
    );
    assert.ok(
      items.every((m) => !('email' in m)),
      'não expõe e-mails',
    );
  });

  it('chat começa vazio; mensagens aparecem em ordem para todos os membros', async () => {
    assert.deepEqual((await owner.client.get(`${base()}/messages`)).data.items, []);
    const sent = await owner.client.post(`${base()}/messages`, { body: '  Bem-vindos!  ' });
    assert.equal(sent.status, 201);
    assert.equal(sent.data.item.body, 'Bem-vindos!');
    assert.equal(sent.data.item.mine, true);
    assert.match(sent.data.item.createdAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    await member.client.post(`${base()}/messages`, { body: 'Olá!' });
    const seen = (await member.client.get(`${base()}/messages`)).data.items;
    assert.deepEqual(
      seen.map((m) => [m.body, m.mine]),
      [
        ['Bem-vindos!', false],
        ['Olá!', true],
      ],
    );
  });

  it('valida mensagem vazia ou longa demais', async () => {
    assert.equal((await owner.client.post(`${base()}/messages`, { body: '   ' })).status, 400);
    assert.equal((await owner.client.post(`${base()}/messages`, { body: 'x'.repeat(1001) })).status, 400);
  });

  it('guarda texto como texto (sem interpretar HTML)', async () => {
    const res = await member.client.post(`${base()}/messages`, { body: '<img src=x onerror=alert(1)>' });
    assert.equal(res.data.item.body, '<img src=x onerror=alert(1)>');
  });

  it('autor e criador excluem mensagens; os demais não', async () => {
    const mine = (await member.client.post(`${base()}/messages`, { body: 'apagar' })).data.item;
    const fromOwner = (await owner.client.post(`${base()}/messages`, { body: 'do dono' })).data.item;
    assert.equal(mine.canDelete, true);
    assert.equal((await member.client.del(`${base()}/messages/${fromOwner.id}`)).status, 403);
    assert.equal((await owner.client.del(`${base()}/messages/${mine.id}`)).status, 204, 'criador modera');
    assert.equal((await member.client.del(`${base()}/messages/${fromOwner.id}`)).status, 403);
    assert.equal((await owner.client.del(`${base()}/messages/${fromOwner.id}`)).status, 204);
    assert.equal((await owner.client.del(`${base()}/messages/${fromOwner.id}`)).status, 404);
  });

  it('ao sair da comunidade, perde acesso ao chat', async () => {
    await member.client.del(`${base()}/membership`);
    assert.equal((await member.client.get(`${base()}/messages`)).status, 403);
    assert.equal((await owner.client.get(`${base()}/members`)).data.items.length, 1);
  });

  it('mantém só as 100 mensagens mais recentes na listagem', async () => {
    for (let i = 1; i <= 105; i++) await owner.client.post(`${base()}/messages`, { body: `msg ${i}` });
    const { items } = (await owner.client.get(`${base()}/messages`)).data;
    assert.equal(items.length, 100);
    assert.equal(items.at(-1).body, 'msg 105');
  });

  it('excluir a comunidade apaga as mensagens', async () => {
    await owner.client.del(base());
    const { n } = await srv.db.get('SELECT COUNT(*)::int AS n FROM community_messages');
    assert.equal(n, 0);
  });
});

describe('chat: mensagens de hoje e botão "Ver mensagens anteriores"', () => {
  let srv, owner, outsider, room, ownerId;
  const DAY = 24 * 60 * 60 * 1000;
  const startOfToday = new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00.000Z');
  const base = () => `/api/communities/${room.id}/messages`;
  const insert = (body, at) =>
    srv.db.run(
      'INSERT INTO community_messages (community_id, user_id, body, created_at) VALUES ($1, $2, $3, $4)',
      [room.id, ownerId, body, at],
    );

  before(async () => {
    srv = await startTestServer();
    owner = await signedInClient(srv);
    outsider = await signedInClient(srv);
    room = (await owner.client.post('/api/communities', { name: 'Sala do histórico', description: 'Chat.' })).data
      .item;
    ownerId = (await srv.db.get('SELECT id FROM users WHERE email = $1', [owner.creds.email])).id;
    // 3 mensagens de dias passados e 2 de hoje (sempre depois do início do dia)
    await insert('antiga 1', new Date(startOfToday.getTime() - 6 * DAY));
    await insert('antiga 2', new Date(startOfToday.getTime() - 5 * DAY));
    await insert('de ontem', new Date(startOfToday.getTime() - 1 * DAY + 1000));
    await insert('hoje 1', new Date(startOfToday.getTime() + 1000));
    await insert('hoje 2', new Date(startOfToday.getTime() + 2000));
  });
  after(() => srv.close());

  it('sem filtros continua devolvendo as últimas mensagens e diz se há mais antigas', async () => {
    const { items, hasMore } = (await owner.client.get(base())).data;
    assert.deepEqual(
      items.map((m) => m.body),
      ['antiga 1', 'antiga 2', 'de ontem', 'hoje 1', 'hoje 2'],
    );
    assert.equal(hasMore, false);
  });

  it('?since devolve só as mensagens de hoje e avisa que existem anteriores', async () => {
    const { items, hasMore } = (await owner.client.get(`${base()}?since=${startOfToday.toISOString()}`)).data;
    assert.deepEqual(
      items.map((m) => m.body),
      ['hoje 1', 'hoje 2'],
    );
    assert.equal(hasMore, true);
  });

  it('?before carrega as anteriores, em ordem, até acabar', async () => {
    const today = (await owner.client.get(`${base()}?since=${startOfToday.toISOString()}`)).data.items;
    const first = await owner.client.get(`${base()}?before=${today[0].id}&limit=2`);
    assert.deepEqual(
      first.data.items.map((m) => m.body),
      ['antiga 2', 'de ontem'],
    );
    assert.equal(first.data.hasMore, true);
    const second = await owner.client.get(`${base()}?before=${first.data.items[0].id}`);
    assert.deepEqual(
      second.data.items.map((m) => m.body),
      ['antiga 1'],
    );
    assert.equal(second.data.hasMore, false);
  });

  it('hoje sem mensagens: lista vazia, mas com o botão de anteriores disponível', async () => {
    const tomorrow = new Date(startOfToday.getTime() + DAY).toISOString();
    const { items, hasMore } = (await owner.client.get(`${base()}?since=${tomorrow}`)).data;
    assert.deepEqual(items, []);
    assert.equal(hasMore, true);
  });

  it('filtros inválidos dão 400 e quem não participa continua com 403', async () => {
    assert.equal((await owner.client.get(`${base()}?since=ontem`)).status, 400);
    assert.equal((await owner.client.get(`${base()}?before=abc`)).status, 400);
    assert.equal((await outsider.client.get(`${base()}?since=${startOfToday.toISOString()}`)).status, 403);
  });

  it('se hoje passar de 100 mensagens, mostra as 100 mais recentes e o botão continua', async () => {
    for (let i = 1; i <= 101; i++) await insert(`extra ${i}`, new Date(startOfToday.getTime() + 10_000 + i));
    const { items, hasMore } = (await owner.client.get(`${base()}?since=${startOfToday.toISOString()}`)).data;
    assert.equal(items.length, 100);
    assert.equal(items.at(-1).body, 'extra 101');
    assert.equal(hasMore, true);
  });
});

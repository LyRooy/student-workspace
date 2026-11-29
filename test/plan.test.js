import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import {
  emptyPlan,
  validatePlan,
  datesFor,
  monday,
  reconcileWithAcademicYear,
  emptyKanban,
  validateKanban,
  resolveKanbanKey,
  KANBAN_ARCHIVE_RETENTION_DAYS,
  reconcileKanbanArchive,
} from '../public/model.js';
import worker from '../worker.js';

// --- Dane i atrapy -------------------------------------------------------------

const TOKEN = 'x'.repeat(48);

function samplePlan() {
  return {
    schemaVersion: 1,
    subjects: [{ id: 'math', name: 'Matematyka', color: '#397d70' }],
    events: [
      {
        id: 'event',
        seriesId: 'series',
        subjectId: 'math',
        type: 'Wykład',
        date: '2026-10-14',
        start: '08:00',
        end: '09:30',
        room: '1',
        teacher: '',
        notes: '',
      },
    ],
  };
}

/** Atrapa bucketu R2 z obsługą wielu kluczy oraz warunków If-Match / If-None-Match. */
function createEnv() {
  const store = new Map();

  const PLANS = {
    async get(key) {
      const current = store.get(key);
      if (!current) return null;
      return { etag: current.etag, json: async () => JSON.parse(current.body) };
    },

    async put(key, body, options) {
      const current = store.get(key);
      const ifMatch = options.onlyIf.get('If-Match');
      const ifNoneMatch = options.onlyIf.get('If-None-Match');

      if (ifNoneMatch === '*' && current) return null;
      if (ifMatch && ifMatch !== `"${current?.etag}"`) return null;

      const saved = { body, etag: createHash('md5').update(body).digest('hex') };
      store.set(key, saved);
      return { etag: saved.etag };
    },
  };

  return { PLAN_TOKEN: TOKEN, PLANS };
}

function request(method = 'GET', body, extraHeaders = {}, token = TOKEN, planId = '') {
  const query = planId ? `?id=${encodeURIComponent(planId)}` : '';
  return new Request(`https://plan.example/api/plan${query}`, {
    method,
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
      ...extraHeaders,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

const call = (req, env) => worker.fetch(req, env);

// --- Model ---------------------------------------------------------------------

test('co dwa tygodnie i zmiana czasu', () => {
  assert.deepEqual(datesFor('2026-10-14', '2026-11-30', 'biweekly'), [
    '2026-10-14',
    '2026-10-28',
    '2026-11-11',
    '2026-11-25',
  ]);
});

test('ręczne terminy i przerwa', () => {
  assert.deepEqual(
    datesFor('2026-10-14', '', 'manual', '2026-11-25,2026-10-14,2026-11-25'),
    ['2026-10-14', '2026-11-25'],
  );
});

test('początek tygodnia', () => {
  assert.equal(monday('2026-10-18'), '2026-10-12');
});

test('walidacja dat, godzin i relacji', () => {
  const brokenVariants = [
    (p) => (p.events[0].date = '2026-02-31'),
    (p) => (p.events[0].end = '07:00'),
    (p) => (p.events[0].subjectId = 'missing'),
    (p) => p.events.push({ ...p.events[0] }), // zduplikowane id
  ];

  for (const breakPlan of brokenVariants) {
    const plan = samplePlan();
    breakPlan(plan);
    assert.throws(() => validatePlan(plan));
  }

  assert.throws(() => datesFor('2026-10-14', '2026-09-01', 'weekly'));
});

test('walidacja struktury roku akademickiego', () => {
  const plan = samplePlan();
  plan.academicYear = {
    specialDays: [
      { date: '2026-11-01', type: 'holiday', label: 'Wszystkich Świętych' },
      { date: '2026-11-10', type: 'swap', label: 'Środa z piątku', targetDay: 'fri' },
    ],
  };
  assert.equal(validatePlan(plan).academicYear.specialDays.length, 2);

  // Duplikat daty w strukturze roku
  const duplicateDate = samplePlan();
  duplicateDate.academicYear = {
    specialDays: [
      { date: '2026-11-01', type: 'holiday', label: 'Dzień 1' },
      { date: '2026-11-01', type: 'holiday', label: 'Dzień 2' },
    ],
  };
  assert.throws(() => validatePlan(duplicateDate));

  // Swap bez prawidłowego targetDay
  const badSwap = samplePlan();
  badSwap.academicYear = {
    specialDays: [{ date: '2026-11-10', type: 'swap', label: 'Błędny swap', targetDay: 'invalid' }],
  };
  assert.throws(() => validatePlan(badSwap));
});

test('datesFor respektuje święta, przerwy i dni z zamianą planu', () => {
  // 2026-10-14 to środa
  // 2026-10-21 (środa) - wolne (święto/przerwa)
  // 2026-10-27 (wtorek) - zamiana: plan ze środy!
  // 2026-10-28 (środa) - zamiana: plan z piątku (zajęcia środowe tu NIE wypadają!)
  const academicYear = {
    specialDays: [
      { date: '2026-10-21', type: 'holiday', label: 'Przerwa' },
      { date: '2026-10-27', type: 'swap', label: 'Środa we wtorek', targetDay: 'wed' },
      { date: '2026-10-28', type: 'swap', label: 'Piątek w środę', targetDay: 'fri' },
    ],
  };

  const dates = datesFor('2026-10-14', '2026-10-30', 'weekly', '', academicYear, true);
  // Powinny być: 14 (środa) i 27 (wtorek realizujący środę). 21 (wolne) i 28 (środa realizująca piątek) pominięte!
  assert.deepEqual(dates, ['2026-10-14', '2026-10-27']);

  // Blokada dodania pojedynczych zajęć przedmiotu w dniu wolnym oraz w weekend (2026-10-17 to sobota)
  assert.throws(() => datesFor('2026-10-21', '', 'once', '', academicYear, true, false), /dzień wolny/);
  assert.throws(() => datesFor('2026-10-17', '', 'once', '', academicYear, true, false), /dzień wolny/);

  // Wydarzenie własne (isCustom = true) można dodać w weekend oraz w dzień wolny
  assert.deepEqual(datesFor('2026-10-17', '', 'once', '', academicYear, true, true), ['2026-10-17']);
  assert.deepEqual(datesFor('2026-10-21', '', 'once', '', academicYear, true, true), ['2026-10-21']);
});

test('reconcileWithAcademicYear dopasowuje istniejące serie i przedmioty obsługują opis details oraz remote', () => {
  const plan = samplePlan();
  plan.subjects[0].details = 'ECTS: 5, Prowadzący: dr Kowalski';
  plan.events = [
    { ...plan.events[0], id: 'e1', date: '2026-10-14', remote: true },
    { ...plan.events[0], id: 'e2', date: '2026-10-21', remote: true },
    { ...plan.events[0], id: 'e3', date: '2026-10-28', remote: true },
  ];
  plan.academicYear = {
    specialDays: [
      { date: '2026-10-21', type: 'holiday', label: 'Dzień rektorski' },
      { date: '2026-10-27', type: 'swap', label: 'Plan ze środy', targetDay: 'wed' },
    ],
  };

  validatePlan(plan);
  let seq = 0;
  const reconciled = reconcileWithAcademicYear(plan, () => `new_${++seq}`);
  assert.equal(reconciled.removed, 1);
  assert.equal(reconciled.added, 1);
  assert.deepEqual(
    reconciled.events.map((e) => e.date).sort(),
    ['2026-10-14', '2026-10-27', '2026-10-28'],
  );
  assert.equal(reconciled.events.every((e) => e.remote === true), true);

  // Nieprawidłowy typ pola remote odrzucany przez walidację
  const badRemote = samplePlan();
  badRemote.events[0].remote = 'yes';
  assert.throws(() => validatePlan(badRemote));

  // Wydarzenie własne / poza przedmiotem (off-top) bez subjectId
  const withCustomEvent = samplePlan();
  withCustomEvent.events.push({
    id: 'custom_1',
    seriesId: 'custom_series',
    subjectId: null,
    customTitle: 'Spotkanie z promotorem',
    customColor: '#b87d3b',
    type: 'Spotkanie',
    date: '2026-10-15',
    start: '12:00',
    end: '13:00',
    room: 'A-101',
    teacher: 'prof. Nowak',
    notes: 'Omówienie rozdziału 2',
  });
  assert.equal(validatePlan(withCustomEvent).events.length, 2);

  // Wydarzenie bez subjectId i bez customTitle jest odrzucane
  const missingCustomTitle = samplePlan();
  missingCustomTitle.events.push({
    ...withCustomEvent.events[1],
    id: 'custom_bad',
    customTitle: '',
  });
  assert.throws(() => validatePlan(missingCustomTitle));

  // Godziny / dzień rektorski (nakładka na plan — nie usuwa zajęć z tego dnia)
  const rectorPlan = samplePlan();
  rectorPlan.events = [
    { ...rectorPlan.events[0], id: 'r1', date: '2026-10-14' },
    { ...rectorPlan.events[0], id: 'r2', date: '2026-10-21' },
  ];
  rectorPlan.academicYear = {
    specialDays: [
      { date: '2026-10-14', type: 'rector', label: 'Juwenalia', start: '10:00', end: '14:00' },
      { date: '2026-10-21', type: 'rector', label: 'Dzień rektorski' },
    ],
  };
  validatePlan(rectorPlan);
  const reconciledRector = reconcileWithAcademicYear(rectorPlan, () => 'unused');
  assert.equal(reconciledRector.removed, 0);
  assert.equal(reconciledRector.events.length, 2);

  // Nieprawidłowe godziny rektorskie (end <= start) są odrzucane
  const badRector = samplePlan();
  badRector.academicYear = {
    specialDays: [{ date: '2026-10-14', type: 'rector', label: 'Błąd', start: '14:00', end: '10:00' }],
  };
  assert.throws(() => validatePlan(badRector));

  // Sesja egzaminacyjna: odwołuje zwykłe zajęcia cykliczne, ale pozwala zapisać egzaminy / poprawki (również w weekend sesji)
  const sessionYear = {
    specialDays: [
      { date: '2026-10-21', type: 'session', label: 'Sesja zimowa' },
      { date: '2026-10-24', type: 'session', label: 'Sesja zimowa (sobota)' },
    ],
  };
  assert.deepEqual(
    datesFor('2026-10-14', '2026-10-28', 'weekly', '', sessionYear, true, false),
    ['2026-10-14', '2026-10-28'],
  );
  assert.deepEqual(
    datesFor('2026-10-21', '', 'once', '', sessionYear, true, false),
    ['2026-10-21'],
  );
  assert.deepEqual(
    datesFor('2026-10-24', '', 'once', '', sessionYear, true, false),
    ['2026-10-24'],
  );
});

// --- API -----------------------------------------------------------------------

test('klucz i brak konfiguracji', async () => {
  const env = createEnv();

  for (const method of ['GET', 'PUT']) {
    const body = method === 'PUT' ? samplePlan() : undefined;
    const response = await call(request(method, body, {}, 'bad'), env);
    assert.equal(response.status, 401);
  }

  const response = await call(request(), { ...env, PLAN_TOKEN: '' });
  assert.equal(response.status, 503);
});

test('pierwszy zapis, odczyt i aktualizacja', async () => {
  const env = createEnv();

  const initial = await (await call(request(), env)).json();
  assert.deepEqual(initial.plan, emptyPlan());

  const first = await call(request('PUT', samplePlan(), { 'If-None-Match': '*' }), env);
  assert.equal(first.status, 200);
  const { etag } = await first.json();

  const next = samplePlan();
  next.events[0].room = '2';
  const update = await call(request('PUT', next, { 'If-Match': `"${etag}"` }), env);
  assert.equal(update.status, 200);

  const saved = await (await call(request(), env)).json();
  assert.equal(saved.plan.events[0].room, '2');

  // Osobny plan w chmurze dla drugiej osoby po podaniu nazwy/ID (?id=ania)
  const aniaPlan = samplePlan();
  aniaPlan.events[0].room = 'Sala-Ania';
  const aniaSave = await call(request('PUT', aniaPlan, { 'If-None-Match': '*' }, TOKEN, 'ania'), env);
  assert.equal(aniaSave.status, 200);

  const aniaRead = await (await call(request('GET', undefined, {}, TOKEN, 'ania'), env)).json();
  assert.equal(aniaRead.plan.events[0].room, 'Sala-Ania');

  // Domyślny plan pozostaje nienaruszony
  const defaultRead = await (await call(request(), env)).json();
  assert.equal(defaultRead.plan.events[0].room, '2');

  // Nieprawidłowe znaki w ID planu są odrzucane (400)
  const badId = await call(request('GET', undefined, {}, TOKEN, '../bad id!'), env);
  assert.equal(badId.status, 400);
});

test('dwa urządzenia: jeden zapis starej wersji przechodzi', async () => {
  const env = createEnv();

  const first = await call(request('PUT', samplePlan(), { 'If-None-Match': '*' }), env);
  const { etag } = await first.json();

  const a = samplePlan();
  const b = samplePlan();
  a.events[0].room = 'A';
  b.events[0].room = 'B';

  const results = await Promise.all(
    [a, b].map((plan) => call(request('PUT', plan, { 'If-Match': `"${etag}"` }), env)),
  );
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);

  const recreate = await call(request('PUT', samplePlan(), { 'If-None-Match': '*' }), env);
  assert.equal(recreate.status, 409);
});

test('API odrzuca brak wersji, zły plan i obce źródło', async () => {
  const env = createEnv();

  assert.equal((await call(request('PUT', {}), env)).status, 428);
  assert.equal((await call(request('PUT', {}, { 'If-None-Match': '*' }), env)).status, 400);

  const foreign = request('PUT', samplePlan(), {
    'If-None-Match': '*',
    Origin: 'https://evil.example',
  });
  assert.equal((await call(foreign, env)).status, 403);
});

test('API odrzuca niepoprawny JSON i nieznaną ścieżkę', async () => {
  const env = createEnv();

  const badJson = new Request('https://plan.example/api/plan', {
    method: 'PUT',
    headers: {
      Authorization: 'Bearer ' + TOKEN,
      'Content-Type': 'application/json',
      'If-None-Match': '*',
    },
    body: '{nie-json',
  });
  assert.equal((await call(badJson, env)).status, 400);

  const unknown = new Request('https://plan.example/api/other');
  assert.equal((await call(unknown, env)).status, 404);
});

test('walidacja tablicy Kanban i osobny endpoint /api/kanban (osobny plik JSON w R2)', async () => {
  assert.equal(resolveKanbanKey(''), 'kanban.json');
  assert.equal(resolveKanbanKey('default'), 'kanban.json');
  assert.equal(resolveKanbanKey('Dawid'), 'kanban/dawid.json');

  const board = emptyKanban();
  board.cards.push({
    id: 'card_1',
    columnId: 'todo',
    title: 'Sprawozdanie nr 2',
    description: 'Policzyć metryki F1',
    subjectName: 'Deep learning',
    category: 'Laboratorium',
    priority: 'high',
    dueDate: '2026-11-20',
    checklist: [{ id: 'chk_1', text: 'Wykresy', done: true }],
    order: 0,
  });
  assert.equal(validateKanban(board).cards.length, 1);

  // Karta z nieistniejącą kolumną jest odrzucana
  const brokenBoard = structuredClone(board);
  brokenBoard.cards[0].columnId = 'missing_col';
  assert.throws(() => validateKanban(brokenBoard));

  // Zapis i odczyt tablicy Kanban pod /api/kanban nie nadpisuje planu zajęć pod /api/plan
  const env = createEnv();
  await call(request('PUT', samplePlan(), { 'If-None-Match': '*' }), env);

  const kanbanSave = await call(
    new Request('https://plan.example/api/kanban', {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer ' + TOKEN,
        'Content-Type': 'application/json',
        'If-None-Match': '*',
      },
      body: JSON.stringify(board),
    }),
    env,
  );
  assert.equal(kanbanSave.status, 200);

  const kanbanRead = await (
    await call(
      new Request('https://plan.example/api/kanban', {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + TOKEN },
      }),
      env,
    )
  ).json();
  assert.equal(kanbanRead.kanban.cards.length, 1);
  assert.equal(kanbanRead.kanban.cards[0].title, 'Sprawozdanie nr 2');

  // Plan zajęć w R2 pozostał całkowicie nienaruszony w osobnym obiekcie plan.json
  const planRead = await (await call(request(), env)).json();
  assert.equal(planRead.plan.events[0].type, 'Wykład');

  // Warunkowe GET z aktualnym If-None-Match zwraca lekkie { unchanged: true, etag }
  const { etag: kanbanEtag } = await kanbanSave.json();
  const kanbanNotModified = await (
    await call(
      new Request('https://plan.example/api/kanban', {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + TOKEN, 'If-None-Match': `"${kanbanEtag}"` },
      }),
      env,
    )
  ).json();
  assert.deepEqual(kanbanNotModified, { unchanged: true, etag: kanbanEtag });

  const planNotModified = await (
    await call(request('GET', undefined, { 'If-None-Match': `"${planRead.etag}"` }), env)
  ).json();
  assert.deepEqual(planNotModified, { unchanged: true, etag: planRead.etag });
});

test('archiwizacja zadań Kanban po 7 dniach i uzupełnianie completedAt', () => {
  const board = emptyKanban();
  board.cards.push(
    { id: 'old_done', columnId: 'done', title: 'Stare zrobione', priority: 'low', order: 0, completedAt: '2026-11-07' },
    { id: 'fresh_done', columnId: 'done', title: 'Świeże zrobione', priority: 'medium', order: 1, completedAt: '2026-11-08' },
    { id: 'legacy_done', columnId: 'done', title: 'Stare bez pola daty', priority: 'medium', order: 2 },
    { id: 'todo_stale_field', columnId: 'todo', title: 'Cofnięte do zrobienia', priority: 'high', order: 0, completedAt: '2026-11-01' },
  );

  const res = reconcileKanbanArchive(board, '2026-11-14');
  assert.deepEqual(res, { changed: true, archivedCount: 1, stampedCount: 1, deletedCount: 0, escalatedCount: 0 });
  assert.equal(validateKanban(board).cards.length, 4);

  const byId = Object.fromEntries(board.cards.map((c) => [c.id, c]));
  assert.equal(byId.old_done.archivedAt, '2026-11-14');
  assert.equal(byId.fresh_done.archivedAt, undefined);
  assert.equal(byId.legacy_done.completedAt, '2026-11-14');
  assert.equal(byId.legacy_done.archivedAt, undefined);
  assert.equal(byId.todo_stale_field.completedAt, undefined);

  // Ponowne uruchomienie tego samego dnia nie wprowadza już żadnych zmian
  assert.deepEqual(reconcileKanbanArchive(board, '2026-11-14'), { changed: false, archivedCount: 0, stampedCount: 0, deletedCount: 0, escalatedCount: 0 });

  // Po upływie 7 dni od nadania dzisiejszej daty (2026-11-21) zadanie bez wcześniejszej daty też trafia do archiwum
  const weekLater = reconcileKanbanArchive(board, '2026-11-21');
  assert.equal(weekLater.archivedCount, 2);
  assert.equal(weekLater.deletedCount, 0);
  assert.equal(byId.fresh_done.archivedAt, '2026-11-21');
  assert.equal(byId.legacy_done.archivedAt, '2026-11-21');

  // Zadania w archiwum pozostają przed upływem 30 dni, a po 30 dniach są trwale usuwane
  assert.equal(KANBAN_ARCHIVE_RETENTION_DAYS, 30);
  const beforeExpiry = reconcileKanbanArchive(board, '2026-12-13');
  assert.deepEqual(beforeExpiry, { changed: false, archivedCount: 0, stampedCount: 0, deletedCount: 0, escalatedCount: 0 });
  assert.equal(board.cards.length, 4);

  const atFirstExpiry = reconcileKanbanArchive(board, '2026-12-14');
  assert.equal(atFirstExpiry.changed, true);
  assert.equal(atFirstExpiry.deletedCount, 1);
  assert.equal(board.cards.some((c) => c.id === 'old_done'), false);
  assert.equal(board.cards.length, 3);

  const atSecondExpiry = reconcileKanbanArchive(board, '2026-12-21');
  assert.equal(atSecondExpiry.changed, true);
  assert.equal(atSecondExpiry.deletedCount, 2);
  assert.deepEqual(board.cards.map((c) => c.id), ['todo_stale_field']);
});

test('automatyczna zmiana priorytetu na wysoki przy zbliżającym się terminie (<= 3 dni)', () => {
  const board = emptyKanban();
  board.cards.push(
    { id: 'far', columnId: 'todo', title: 'Za 4 dni', priority: 'low', dueDate: '2026-11-18', order: 0 },
    { id: 'soon', columnId: 'todo', title: 'Za 3 dni', priority: 'medium', dueDate: '2026-11-17', order: 1 },
    { id: 'done_soon', columnId: 'done', title: 'Już zrobione', priority: 'low', dueDate: '2026-11-15', completedAt: '2026-11-14', order: 0 },
  );

  const res = reconcileKanbanArchive(board, '2026-11-14');
  assert.equal(res.changed, true);
  assert.equal(res.escalatedCount, 1);

  const byId = Object.fromEntries(board.cards.map((c) => [c.id, c]));
  assert.equal(byId.far.priority, 'low');
  assert.equal(byId.soon.priority, 'high');
  assert.equal(byId.done_soon.priority, 'low');

  // Następnego dnia zadanie "Za 4 dni" wchodzi w próg 3 dni i również dostaje priorytet wysoki
  const nextDay = reconcileKanbanArchive(board, '2026-11-15');
  assert.equal(nextDay.escalatedCount, 1);
  assert.equal(byId.far.priority, 'high');
});

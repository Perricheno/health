const byId = id => document.getElementById('check-' + id);
const formatNumber = new Intl.NumberFormat('ru');
const date = new Intl.DateTimeFormat('ru', {day:'2-digit', month:'short', hour:'2-digit', minute:'2-digit'});
const state = {pending:'В очереди', running:'В работе', passed:'Пройдено', failed:'Ошибка',
  skipped:'Пропущено', interrupted:'Прервано'};
const stages = {identity:'Авторство Git', 'check-runner':'Команда проверок', docs:'Документация',
  'frontend-build':'Сборка интерфейса', 'backend-image':'Образ сервера', backend:'Серверные тесты',
  performance:'Скорость API', 'collector-capacity':'Очередь Kaspi', 'infrastructure-image':'Образ инфраструктуры',
  mail:'Почта', automation:'Автоматизация', promotion:'Допуск релиза', 'release-notes':'Заметки к релизу',
  'node-mail-example':'Пример почтового API', 'nginx-image':'Образ Nginx', nginx:'Конфигурация Nginx',
  'browser-image':'Образ браузера', 'built-assets':'Ресурсы интерфейса', browser:'Браузерные тесты',
  'go-image':'Образ Go', go:'Тесты Go', extension:'Расширение Kaspi'};
const priority = {running:0, failed:1, interrupted:2, passed:3, skipped:4};
const history = byId('history');
let runs = [], selected = new URLSearchParams(location.search).get('run') || '',
  following = !selected, current = null, inFlight = '', abort, shown = 60;
let renderedHistory = '';

function duration(ms) {
  const seconds = Math.floor(ms / 1000);
  if (seconds === 0 && ms > 0) return '< 1 с';
  return seconds >= 60 ? `${Math.floor(seconds / 60)} мин ${seconds % 60} с` : `${seconds} с`;
}

function text(tag, value, className) {
  const node = document.createElement(tag);
  node.textContent = value;
  if (className) node.className = className;
  return node;
}

function row(title, status, ms, description) {
  const li = document.createElement('li');
  const name = text('span', title, 'check-name');
  if (description) name.append(text('small', description, 'check-muted'));
  const badge = text('span', state[status], 'check-status');
  badge.dataset.status = status;
  li.append(name, badge, text('span', ms ? duration(ms) : '—', 'check-duration'));
  return li;
}

function renderTests() {
  const search = byId('search').value.trim().toLowerCase(), filter = byId('filter').value;
  const matches = (current?.tests || []).filter(t => t.name.toLowerCase().includes(search) && (!filter || t.status === filter))
    .sort((a,b) => priority[a.status] - priority[b.status]);
  byId('tests').replaceChildren(...matches.slice(0,shown).map(t => row(t.name,t.status,t.ms,stages[t.stage] || t.stage)));
  byId('results').textContent = matches.length ? formatNumber.format(matches.length) : '';
  byId('more').hidden = matches.length <= shown;
  byId('detail-state').textContent = matches.length ? '' : current ?
    search || filter ? 'По этому фильтру тестов нет.' : 'Именованные тесты появятся во время выполнения.' : 'Загружаем детали…';
}

function renderSummary() {
  const run = runs.find(r => r.id === selected);
  if (!run) return;
  byId('status').textContent = state[run.status];
  byId('status').dataset.status = run.status;
  for (const [id, key] of [['pass','passed'],['fail','failed'],['skip','skipped']]) {
    byId(id).textContent = formatNumber.format(run.counts[key]);
  }
  byId('steps').textContent = `Этапы · ${run.done} из ${run.steps}`;
  byId('progress').max = run.steps;
  byId('progress').value = run.done;
  const elapsed = run.elapsedMs + (run.status === 'running' ? Math.max(0, Date.now() - run.updatedAt) : 0);
  byId('elapsed').textContent = duration(elapsed);
}

async function loadDetails() {
  const run = runs.find(r => r.id === selected);
  if (!run || current?.id === run.id && current.seq === run.seq && current.status === run.status) return;
  const key = `${run.id}:${run.seq}:${run.status}`;
  if (inFlight) return;
  const controller = new AbortController();
  abort = controller;
  inFlight = key;
  let fetched = false;
  try {
    const response = await fetch('/api/test-runs/' + run.id, {cache:'no-store',
      signal:AbortSignal.any([controller.signal,AbortSignal.timeout(6000)])});
    if (!response.ok) throw new Error('Details unavailable');
    const detail = await response.json();
    if (selected !== detail.id) return;
    current = detail;
    byId('stages').replaceChildren(...detail.stages.map(s => row(stages[s.id] || s.id,s.status,s.ms)));
    renderTests();
    fetched = true;
  } catch {
    if (!controller.signal.aborted) byId('detail-state').textContent = 'Детали временно недоступны.';
  } finally {
    if (abort === controller) {
      inFlight = '';
      if (fetched || selected !== run.id) void loadDetails();
    }
  }
}

function select(id) {
  if (selected === id) return;
  abort?.abort();
  selected = id;
  current = null;
  shown = 60;
  byId('stages').replaceChildren();
  renderTests();
}

function receive(snapshot) {
  runs = snapshot.runs;
  const latest = runs.find(run => run.status === 'running') || runs[0];
  if (latest && following) select(latest.id);
  const signature = runs.map(run => run.id).join(',');
  if (renderedHistory !== signature) {
    history.replaceChildren(new Option('Последний активный прогон', ''), ...runs.map(run => new Option(
      `${date.format(run.startedAt)} · ${run.profile} · ${run.revision.slice(0,8)}`,run.id)));
    renderedHistory = signature;
  }
  history.value = following ? '' : selected;
  const available = runs.some(run => run.id === selected);
  if (available) {
    renderSummary();
    void loadDetails();
  }
  byId('run').hidden = !available;
  byId('empty').hidden = available;
  byId('empty').textContent = selected ? 'Ожидаем публикации этого прогона.' : 'Пока нет опубликованных прогонов.';
  byId('latest-link').hidden = available || following;
}

history.addEventListener('change', () => {
  following = !history.value;
  if (!following) select(history.value);
  receive({runs});
});
for (const id of ['search','filter']) byId(id).addEventListener('input', () => { shown = 60; renderTests(); });
byId('more').addEventListener('click', () => { shown += 60; renderTests(); });
const feed = new EventSource('/api/test-runs/stream');
let fallback = null;
async function poll() {
  try {
    const response = await fetch('/api/test-runs', {cache:'no-store',signal:AbortSignal.timeout(6000)});
    if (response.ok && feed.readyState !== EventSource.OPEN) receive(await response.json());
  } catch {}
}
feed.onopen = () => {
  clearInterval(fallback);
  fallback = null;
  byId('stream').textContent = 'В реальном времени';
  byId('stream').dataset.connected = 'true';
};
feed.onmessage = event => receive(JSON.parse(event.data));
feed.onerror = () => {
  byId('stream').textContent = 'Переподключаемся';
  byId('stream').dataset.connected = 'false';
  if (!fallback) { void poll(); fallback = setInterval(poll, 3500); }
};
setInterval(renderSummary, 1000);

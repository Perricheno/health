const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const NAME = /^[a-zA-Z0-9_][a-zA-Z0-9_./-]{0,179}$/;
const STAGE = /^[a-z][a-z0-9-]{0,39}$/;
const LIMIT = 12;
const TEST_LIMIT = 5000;
const STALE_MS = 45000;
const profiles = ['changed','quick','frontend','backend','browser','go','extension','infrastructure','performance','full'];
const stageStates = ['running','passed','failed','skipped','interrupted'];
const runStates = ['running','passed','failed','interrupted'];
const clientHeaders = { 'Cache-Control':'no-store, max-age=0', 'X-Content-Type-Options':'nosniff' };
const json = (value, status = 200) => Response.json(value, {status, headers:clientHeaders});
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const duration = value => Number.isSafeInteger(value) && value >= 0 && value <= 86400000;
const hash = async value => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));

async function authorized(request, secret) {
  const token = request.headers.get('Authorization')?.match(/^Bearer ([A-Za-z0-9_-]{32,160})$/)?.[1];
  if (!token || !secret) return false;
  const [left, right] = await Promise.all([hash(token), hash(secret)]);
  let difference = 0;
  for (let i = 0; i < left.length; i++) difference |= left[i] ^ right[i];
  return difference === 0;
}

async function payload(request) {
  const reader = request.body?.getReader();
  if (!reader) throw new TypeError('Missing report');
  const decoder = new TextDecoder();
  let text = '', size = 0;
  while (true) {
    const {value, done} = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 65536) {
      await reader.cancel();
      throw new RangeError('Report too large');
    }
    text += decoder.decode(value, {stream:true});
  }
  return JSON.parse(text + decoder.decode());
}

function stateAt(run, now) {
  return run.status === 'running' && now - run.updatedAt > STALE_MS ? 'interrupted' : run.status;
}

function describe(run) {
  const counts = {passed:0, failed:0, skipped:0, running:0, interrupted:0};
  for (const test of Object.values(run.tests)) counts[test.status]++;
  return {
    id:run.id, seq:run.seq, revision:run.revision, profile:run.profile, status:run.status,
    startedAt:run.startedAt, updatedAt:run.updatedAt, elapsedMs:run.elapsedMs,
    steps:run.plan.length, done:Object.values(run.stages).filter(step => step.status !== 'running').length,
    counts,
  };
}

function validate(body) {
  if (!body || !matches(UUID, body.id) || !matches(/^[a-f0-9]{40}$/, body.revision) ||
      !profiles.includes(body.profile) || !runStates.includes(body.status) || !duration(body.elapsedMs) ||
      !Number.isSafeInteger(body.seq) || body.seq < 1 ||
      !Array.isArray(body.plan) || body.plan.length < 1 || body.plan.length > 32 ||
      new Set(body.plan).size !== body.plan.length || body.plan.some(id => !matches(STAGE,id)) ||
      !Array.isArray(body.events) || body.events.length > 96) throw new TypeError('Invalid report');
  for (const event of body.events) {
    if (!event || !body.plan.includes(event.stage) || !stageStates.includes(event.status) || !duration(event.ms) ||
        ('name' in event && !matches(NAME,event.name))) throw new TypeError('Invalid check event');
  }
}

export class CheckRuns {
  constructor(storage, env) {
    this.storage = storage;
    this.env = env;
    this.runs = [];
    this.clients = new Set();
    this.queue = Promise.resolve();
  }
  async init() { this.runs = await this.storage.get('check-runs') || []; }
  summary(now = Date.now()) {
    return {runs:this.runs.map(run => ({...run, status:stateAt(run, now)}))};
  }
  async detail(id, now = Date.now()) {
    if (!matches(UUID, id) || !this.runs.some(run => run.id === id)) return null;
    const run = await this.storage.get('check-run-' + id);
    if (!run) return null;
    const status = stateAt(run, now);
    const current = item => status !== 'running' && item.status === 'running' ? {...item, status:'interrupted'} : item;
    return {...describe(run), status, stages:run.plan.map(id => Object.hasOwn(run.stages,id) ?
      {...current(run.stages[id]), id} : {id,status:'pending',ms:0}),
      tests:Object.values(run.tests).map(current)};
  }
  stream(request) {
    if (this.clients.size >= 80) return json({error:'Stream capacity reached'}, 503);
    const encoder = new TextEncoder();
    let send, timer;
    const cleanup = () => {
      clearInterval(timer);
      this.clients.delete(send);
      request.signal.removeEventListener('abort', cleanup);
    };
    const body = new ReadableStream({
      start: controller => {
        send = () => {
          if (controller.desiredSize <= 0) return;
          try { controller.enqueue(encoder.encode('data: ' + JSON.stringify(this.summary()) + '\n\n')); }
          catch { cleanup(); }
        };
        this.clients.add(send);
        send();
        timer = setInterval(send, 12000);
        request.signal.addEventListener('abort', cleanup, {once:true});
      },
      cancel: cleanup,
    });
    return new Response(body, {headers:{...clientHeaders, 'Content-Type':'text/event-stream','X-Accel-Buffering':'no'}});
  }
  async ingest(request) {
    if (!(await authorized(request, this.env.LADVIO_CHECKS_TOKEN))) return json({error:'Unauthorized'},401);
    let report;
    try { report = await payload(request); validate(report); }
    catch (error) { return json({error:'Invalid check report'}, error instanceof RangeError ? 413 : 400); }
    const pending = this.queue.then(() => this.apply(report));
    this.queue = pending.catch(() => {});
    try { return await pending; }
    catch (error) { if (error instanceof RangeError) return json({error:'Too many checks'},400); throw error; }
  }
  async apply(body, now = Date.now()) {
    const key = 'check-run-' + body.id;
    const previous = await this.storage.get(key);
    if (previous && (previous.revision !== body.revision || previous.profile !== body.profile ||
      JSON.stringify(previous.plan) !== JSON.stringify(body.plan))) return json({error:'Run identity changed'},409);
    let run = previous;
    if (!previous || (previous.status === 'running' && body.seq > previous.seq)) {
      run = previous ? structuredClone(previous) : {
        id:body.id, revision:body.revision, profile:body.profile, plan:body.plan, startedAt:now, stages:{}, tests:{},
      };
      for (const event of body.events) {
        const {stage, status, ms} = event;
        if (event.name) run.tests[stage + ':' + event.name] = {stage,name:event.name,status,ms};
        else run.stages[stage] = {status,ms};
      }
      if (Object.keys(run.tests).length > TEST_LIMIT) throw new RangeError();
      Object.assign(run, {seq:body.seq, status:body.status, elapsedMs:body.elapsedMs, updatedAt:now});
      await this.storage.put(key, run);
    }
    if (this.runs.find(item => item.id === body.id)?.seq !== run.seq) {
      const sorted = [describe(run), ...this.runs.filter(item => item.id !== body.id)]
        .sort((a,b) => b.startedAt - a.startedAt);
      const removed = sorted.splice(LIMIT);
      await this.storage.put('check-runs', sorted);
      this.runs = sorted;
      for (const item of removed) await this.storage.delete('check-run-' + item.id);
      for (const send of this.clients) send();
    }
    return json({ok:true});
  }
  async handle(request) {
    const route = new URL(request.url).pathname;
    if (route === '/api/test-runs/ingest' && request.method === 'POST') return this.ingest(request);
    if (request.method !== 'GET') return json({error:'Method not allowed'},405);
    if (route === '/api/test-runs') return json(this.summary());
    if (route === '/api/test-runs/stream') return this.stream(request);
    const run = await this.detail(route.slice('/api/test-runs/'.length));
    return run ? json(run) : json({error:'Run not found'},404);
  }
}

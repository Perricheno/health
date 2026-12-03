import assert from 'node:assert/strict';
import {test} from 'node:test';
import {CheckRuns} from '../src/check-runs.js';

const id = 'a4d48ca2-bd45-4df7-8fd3-cc9c1ef5222b';
const token = 'a'.repeat(48);
const report = {id, revision:'f'.repeat(40), profile:'full', status:'running', seq:1,
  elapsedMs:1000, plan:['backend','browser'], events:[{stage:'backend',name:'test_module.Case.test_works',status:'running',ms:0}]};
const request = (body, bearer = token) => new Request('https://health.example/api/test-runs/ingest', {
  method:'POST', headers:{Authorization:'Bearer ' + bearer}, body:JSON.stringify(body),
});

function fixture() {
  const store = new Map();
  return new CheckRuns({
    get: async key => store.get(key), put: async (key,value) => store.set(key,structuredClone(value)),
    delete: async key => store.delete(key),
  }, {LADVIO_CHECKS_TOKEN:token});
}

test('check runs stream progress, replace repeated test states and accept a duplicate packet', async () => {
  const service = fixture();
  await service.init();
  const stream = (await service.handle(new Request('https://health.example/api/test-runs/stream'))).body.getReader();
  const decoder = new TextDecoder();
  const read = async () => JSON.parse(decoder.decode((await stream.read()).value).slice(6));
  assert.deepEqual((await read()).runs, []);
  assert.equal((await service.ingest(request(report))).status,200);
  assert.equal((await read()).runs[0].counts.running,1);
  const next = {...report, seq:2, status:'failed', events:[{...report.events[0],status:'failed',ms:700}]};
  assert.equal((await service.ingest(request(next))).status,200);
  assert.equal((await read()).runs[0].status,'failed');
  await stream.cancel();
  assert.equal((await service.ingest(request(report))).status,200);
  await service.init();
  const saved = await service.detail(id);
  assert.equal(saved.counts.failed,1);
  assert.equal(saved.tests[0].ms,700);
  assert.equal(saved.stages[1].status,'pending');
});

test('write authentication, event validation, redaction and missed heartbeat', async () => {
  const service = fixture();
  assert.equal((await service.ingest(request(report,'x'.repeat(48)))).status,401);
  assert.equal((await service.ingest(request({...report,events:[{...report.events[0],name:'bad path ?token='}]}))).status,400);
  assert.equal((await service.ingest(request({...report,
    events:[{...report.events[0],trace:'secret-only-for-local'}]}))).status,200);
  const stale = service.summary(Date.now()+50000).runs[0];
  assert.equal(stale.status,'interrupted');
  const detail = await service.detail(id,Date.now()+50000);
  assert.equal(detail.tests[0].status,'interrupted');
  assert.doesNotMatch(JSON.stringify(detail),/secret-only-for-local/);
});

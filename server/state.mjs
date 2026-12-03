import { readFile, writeFile, mkdir, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
const STATE_KEYS = new Set(['monitor', 'auth', 'deployments', 'deploy-tokens', 'penall-approval', 'penall-auth', 'check-runs']);
const validKey = key => STATE_KEYS.has(key) || /^check-run-[a-f0-9-]{36}$/.test(key);
export class FileState {
  constructor(directory) { this.directory = path.resolve(directory, 'state'); }
  async get(key) {
    if (!validKey(key)) throw new Error('Invalid state key');
    try { return JSON.parse(await readFile(path.join(this.directory, `${key}.json`), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  }
  async put(key, value) {
    if (!validKey(key)) throw new Error('Invalid state key');
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const file = path.join(this.directory, `${key}.json`), temporary = `${file}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
    await rename(temporary, file);
  }
  async delete(key) {
    if (!validKey(key)) throw new Error('Invalid state key');
    try { await unlink(path.join(this.directory, `${key}.json`)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

// Keeps paused runs across restarts.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export class FileRunStore {
  constructor(dir) { this.dir = dir; }
  #file(id) { if (!/^[\w-]+$/.test(id)) throw new Error('Invalid run id'); return path.join(this.dir, id + '.json'); }
  async save(id, data) { await mkdir(this.dir, { recursive: true }); const tmp = this.#file(id) + '.tmp'; await writeFile(tmp, JSON.stringify(data)); await rename(tmp, this.#file(id)); }
  async load(id) { return JSON.parse(await readFile(this.#file(id), 'utf8')); }
}

import { DatabaseSync } from 'node:sqlite';
import { existsSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { apply, type Entry, type Run } from '../core/index.ts';
import { event } from '../protocol/index.ts';

export function openLedger(dir: string, initialize: boolean) {
  const file = join(dir, 'looper-skill-v1.sqlite');
  if (!initialize && !existsSync(file)) throw new Error('No run here; use init');
  if (existsSync(file) && !lstatSync(file).isFile()) throw new Error('Invalid ledger path');
  const db = new DatabaseSync(file, { timeout: 3000 });
  db.exec(`CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY, ticket TEXT NOT NULL UNIQUE, date TEXT NOT NULL, payload TEXT NOT NULL
  ) STRICT`);
  const latest = db.prepare('SELECT ticket FROM events ORDER BY seq DESC LIMIT 1');
  function load(): Run | undefined {
    let run: Run | undefined;
    const rows = db.prepare(`SELECT ticket, date, payload FROM events WHERE seq >=
      (SELECT max(seq) FROM events WHERE json_extract(payload, '$.type') = 'init') ORDER BY seq`);
    for (const row of rows.iterate()) {
      if (typeof row.ticket !== 'string' || typeof row.date !== 'string' || typeof row.payload !== 'string') throw new Error('Invalid ledger entry');
      run = apply(run, { ticket: row.ticket, date: row.date, data: event(JSON.parse(row.payload)) });
    }
    if (!run && latest.get()) throw new Error('Missing run header');
    return run;
  }
  function append(prior: Run | undefined, entry: Entry) {
    const next = apply(prior, entry);
    db.exec('BEGIN IMMEDIATE');
    try {
      if (latest.get()?.ticket !== prior?.ticket) throw new Error('Run advanced; inspect next before acting');
      db.prepare('INSERT INTO events(ticket, date, payload) VALUES (?, ?, ?)')
        .run(entry.ticket, entry.date, JSON.stringify(entry.data));
      db.exec('COMMIT');
      return next;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  return { load, append, close: () => db.close() };
}

import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { withBannerUtm, type Banner, type OrderEvent, type ProposalInput } from "./contracts.ts";

export type OutboxJob = { event_id: string; payload: string; attempts: number };
export type AttemptResult = { state: string; payload?: unknown; httpCode?: number; response?: unknown; nextAt?: number };
export type ProposalStatus = "pending" | "approved" | "rejected" | "executing" | "executed" | "failed";
export type Proposal = { id: string; input: string; status: ProposalStatus; created_at: number; updated_at: number };

export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 2000;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS orders (
        event_id TEXT PRIMARY KEY, payload TEXT NOT NULL, ordered_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS orders_date ON orders (ordered_at);
      CREATE TABLE IF NOT EXISTS outbox (
        event_id TEXT PRIMARY KEY REFERENCES orders(event_id), status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS outbox_due ON outbox(status, next_at);
      CREATE TABLE IF NOT EXISTS deliveries (
        event_id TEXT NOT NULL REFERENCES orders(event_id), attempt INTEGER NOT NULL, state TEXT NOT NULL,
        payload TEXT, http_code INTEGER, response TEXT, attempted_at INTEGER NOT NULL,
        PRIMARY KEY (event_id, attempt)
      );
      CREATE TABLE IF NOT EXISTS banners (
        slug TEXT PRIMARY KEY, placement TEXT NOT NULL, enabled INTEGER NOT NULL, data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS banners_placement ON banners(placement, enabled, slug);
      CREATE TABLE IF NOT EXISTS proposals (
        id TEXT PRIMARY KEY, input TEXT NOT NULL, status TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS audit (
        id INTEGER PRIMARY KEY, proposal_id TEXT REFERENCES proposals(id), action TEXT NOT NULL,
        actor TEXT NOT NULL, occurred_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mock_ad_changes (
        id TEXT PRIMARY KEY, status TEXT, daily_budget_minor INTEGER
      );
    `);
  }

  transaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  accept(event: OrderEvent, now: number): boolean {
    return this.transaction(() => {
      const inserted = this.db.prepare("INSERT INTO orders VALUES (?, ?, ?) ON CONFLICT(event_id) DO NOTHING")
        .run(event.event_id, JSON.stringify(event), Date.parse(event.timestamp));
      if (!inserted.changes) return false;
      this.db.prepare("INSERT INTO outbox (event_id, status, next_at) VALUES (?, 'pending', ?)").run(event.event_id, now);
      return true;
    });
  }

  due(now: number): OutboxJob | undefined {
    return this.db.prepare(`SELECT o.event_id, o.payload, q.attempts FROM outbox q JOIN orders o USING(event_id)
      WHERE q.status IN ('pending', 'retry_wait') AND q.next_at <= ? ORDER BY q.next_at, o.event_id LIMIT 1`).get(now) as OutboxJob | undefined;
  }

  finish(job: OutboxJob, result: AttemptResult, now: number) {
    this.transaction(() => {
      const attempt = job.attempts + 1;
      this.db.prepare("INSERT INTO deliveries VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        job.event_id, attempt, result.state, result.payload === undefined ? null : JSON.stringify(result.payload),
        result.httpCode ?? null, result.response === undefined ? null : JSON.stringify(result.response), now,
      );
      this.db.prepare("UPDATE outbox SET status = ?, attempts = ?, next_at = ? WHERE event_id = ?")
        .run(result.state, attempt, result.nextAt ?? now, job.event_id);
    });
  }

  listBanners(placement?: string): Banner[] {
    const rows = placement
      ? this.db.prepare("SELECT data FROM banners WHERE placement = ? ORDER BY slug").all(placement)
      : this.db.prepare("SELECT data FROM banners ORDER BY placement, slug").all();
    return rows.map(({ data }) => JSON.parse(String(data)));
  }

  activeBanner(placement: string): Banner | undefined {
    const row = this.db.prepare("SELECT data FROM banners WHERE placement = ? AND enabled = 1 ORDER BY slug LIMIT 1").get(placement);
    return row ? JSON.parse(String(row.data)) : undefined;
  }

  saveBanner(input: Banner) {
    const banner = withBannerUtm(input);
    this.db.prepare(`INSERT INTO banners VALUES (?, ?, ?, ?) ON CONFLICT(slug) DO UPDATE SET
      placement = excluded.placement, enabled = excluded.enabled, data = excluded.data`)
      .run(banner.slug, banner.placement, Number(banner.enabled), JSON.stringify(banner));
  }

  deleteBanner(slug: string) {
    this.db.prepare("DELETE FROM banners WHERE slug = ?").run(slug);
  }

  audit(id: string | null, action: string, actor: string) {
    this.db.prepare("INSERT INTO audit (proposal_id, action, actor, occurred_at) VALUES (?, ?, ?, ?)")
      .run(id, action, actor, Date.now());
  }

  propose(input: ProposalInput): string {
    const id = randomUUID();
    this.transaction(() => {
      const now = Date.now();
      this.db.prepare("INSERT INTO proposals VALUES (?, ?, 'pending', ?, ?)").run(id, JSON.stringify(input), now, now);
      this.audit(id, "proposed", "mcp");
    });
    return id;
  }

  transition(id: string, from: ProposalStatus, to: ProposalStatus, actor: string): boolean {
    return this.transaction(() => {
      const result = this.db.prepare("UPDATE proposals SET status = ?, updated_at = ? WHERE id = ? AND status = ?")
        .run(to, Date.now(), id, from);
      if (result.changes) this.audit(id, to, actor);
      return Boolean(result.changes);
    });
  }

  listProposals(): Proposal[] {
    return this.db.prepare("SELECT * FROM proposals ORDER BY status = 'pending' DESC, created_at DESC LIMIT 100").all() as Proposal[];
  }

  proposal(id: string): Proposal | undefined {
    return this.db.prepare("SELECT * FROM proposals WHERE id = ?").get(id) as Proposal | undefined;
  }

  recoverProposals() {
    const interrupted = this.db.prepare("SELECT id FROM proposals WHERE status = 'executing'").all();
    for (const { id } of interrupted) this.transition(String(id), "executing", "failed", "interrupted_execution");
  }
}

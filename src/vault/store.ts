/**
 * Everything the server remembers, in SQLite inside one Durable Object.
 *
 * Every method is synchronous SQL with no outside calls in between, so each one
 * is atomic: two approvals can never both claim the same proposal.
 */

/** The part of Durable Object SQL storage we use. Lets tests run it on Node's SQLite. */
export interface Sql {
  exec(query: string, ...values: (string | number | null)[]): { toArray(): Record<string, any>[] };
}

export type ConnectionStatus = 'disconnected' | 'connected' | 'needs_reconnect';

/**
 * pending   waiting for a person
 * posting   approved, being sent to QuickBooks right now
 * posted    saved in QuickBooks and read back
 * rejected  turned down by a person
 * failed    QuickBooks refused it; nothing was saved
 * uncertain it may or may not be in QuickBooks; a person has to look
 */
export type ProposalStatus = 'pending' | 'posting' | 'posted' | 'rejected' | 'failed' | 'uncertain';

export interface ProposalRow {
  id: string;
  company: string;
  kind: string;
  status: ProposalStatus;
  /** JSON: what the person sees and the exact QuickBooks payload. */
  plan: string;
  /** JSON: look-alike transactions found when it was proposed or last checked. */
  duplicates: string;
  created: number;
  createdBy: string;
  decided: number | null;
  decidedBy: string | null;
  recordId: string | null;
  note: string | null;
}

export interface AuditRow {
  at: number;
  who: string;
  action: string;
  detail: string | null;
}

const LEASE_MS = 30_000;
/** A post normally takes a few seconds. After this long, the request that made it is gone. */
const POSTING_STUCK_MS = 120_000;
const MAX_PENDING = 100;
const COLUMNS = `id, company, kind, status, plan, duplicates, created, created_by AS createdBy, decided,
  decided_by AS decidedBy, record_id AS recordId, note`;

export class VaultStore {
  constructor(private readonly sql: Sql) {
    sql.exec(`
      CREATE TABLE IF NOT EXISTS connection(
        id INTEGER PRIMARY KEY CHECK(id = 1), data TEXT, status TEXT NOT NULL,
        revision INTEGER NOT NULL, lease TEXT, lease_until INTEGER);
      INSERT OR IGNORE INTO connection(id, status, revision) VALUES(1, 'disconnected', 0);
      CREATE TABLE IF NOT EXISTS sessions(
        id TEXT PRIMARY KEY, email TEXT NOT NULL, csrf TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS proposals(
        id TEXT PRIMARY KEY, company TEXT NOT NULL, fingerprint TEXT NOT NULL, kind TEXT NOT NULL,
        status TEXT NOT NULL, plan TEXT NOT NULL, duplicates TEXT NOT NULL,
        created INTEGER NOT NULL, created_by TEXT NOT NULL,
        decided INTEGER, decided_by TEXT, record_id TEXT, note TEXT);
      CREATE INDEX IF NOT EXISTS proposals_by_fingerprint ON proposals(company, fingerprint);
      CREATE TABLE IF NOT EXISTS audit(
        id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, who TEXT NOT NULL,
        action TEXT NOT NULL, detail TEXT);`);
  }

  private rows<T>(query: string, ...values: (string | number | null)[]): T[] {
    return this.sql.exec(query, ...values).toArray() as T[];
  }

  // QuickBooks connection

  connection(): { data: string | null; status: ConnectionStatus; revision: number } {
    return this.rows<{ data: string | null; status: ConnectionStatus; revision: number }>(
      'SELECT data, status, revision FROM connection WHERE id = 1',
    )[0];
  }

  /** Take the lease for connecting or refreshing. Null when someone else has it, or the state does not allow it. */
  beginConnectionChange(kind: 'connect' | 'refresh', lease: string, now: number): { data: string | null; revision: number } | null {
    // A lease that ran out may have used up the refresh token, so never continue with the old one.
    this.sql.exec(
      `UPDATE connection SET status = 'needs_reconnect', lease = NULL, lease_until = NULL, revision = revision + 1
       WHERE lease IS NOT NULL AND lease_until <= ?`,
      now,
    );
    const allowed = kind === 'connect' ? "status IN ('disconnected', 'needs_reconnect')" : "status = 'connected'";
    return (
      this.rows<{ data: string | null; revision: number }>(
        `UPDATE connection SET lease = ?, lease_until = ?, revision = revision + 1
         WHERE id = 1 AND lease IS NULL AND ${allowed} RETURNING data, revision`,
        lease,
        now + LEASE_MS,
      )[0] ?? null
    );
  }

  finishConnectionChange(lease: string, revision: number, data: string | null, status: ConnectionStatus, now: number): boolean {
    return (
      this.rows(
        `UPDATE connection SET data = ?, status = ?, lease = NULL, lease_until = NULL, revision = revision + 1
         WHERE id = 1 AND lease = ? AND revision = ? AND lease_until > ? RETURNING id`,
        data,
        status,
        lease,
        revision,
        now,
      ).length === 1
    );
  }

  /** Forget the tokens and cancel any connect or refresh in progress. Returns what was stored. */
  disconnect(): { data: string | null } {
    const old = this.connection();
    this.sql.exec(
      `UPDATE connection SET data = NULL, status = 'disconnected', lease = NULL, lease_until = NULL,
       revision = revision + 1 WHERE id = 1`,
    );
    return { data: old.data };
  }

  // Browser sessions of approvers (ids are stored as hashes)

  createSession(idHash: string, email: string, csrf: string, expires: number, now: number): void {
    this.sql.exec('DELETE FROM sessions WHERE expires <= ?', now);
    this.sql.exec('INSERT INTO sessions(id, email, csrf, expires) VALUES(?, ?, ?, ?)', idHash, email, csrf, expires);
  }

  session(idHash: string, now: number): { email: string; csrf: string } | null {
    return (
      this.rows<{ email: string; csrf: string }>('SELECT email, csrf FROM sessions WHERE id = ? AND expires > ?', idHash, now)[0] ?? null
    );
  }

  endSession(idHash: string): void {
    this.sql.exec('DELETE FROM sessions WHERE id = ?', idHash);
  }

  // Proposals

  /**
   * Save a proposal. If the same one is already open, return that instead, so a
   * repeated request from Claude never puts two copies in front of the approver.
   */
  propose(p: {
    id: string;
    company: string;
    fingerprint: string;
    kind: string;
    plan: string;
    duplicates: string;
    createdBy: string;
    now: number;
  }): { proposal: ProposalRow; existing: boolean } | { full: true } {
    const open = this.rows<ProposalRow>(
      `SELECT ${COLUMNS} FROM proposals
       WHERE company = ? AND fingerprint = ? AND status IN ('pending', 'posting', 'uncertain') LIMIT 1`,
      p.company,
      p.fingerprint,
    )[0];
    if (open) return { proposal: open, existing: true };
    const pending = this.rows<{ n: number }>("SELECT count(*) AS n FROM proposals WHERE status = 'pending'")[0].n;
    if (pending >= MAX_PENDING) return { full: true };
    this.sql.exec(
      `INSERT INTO proposals(id, company, fingerprint, kind, status, plan, duplicates, created, created_by)
       VALUES(?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
      p.id,
      p.company,
      p.fingerprint,
      p.kind,
      p.plan,
      p.duplicates,
      p.now,
      p.createdBy,
    );
    return { proposal: this.proposal(p.id)!, existing: false };
  }

  proposal(id: string): ProposalRow | null {
    return this.rows<ProposalRow>(`SELECT ${COLUMNS} FROM proposals WHERE id = ?`, id)[0] ?? null;
  }

  /** The newest proposals, open ones first. */
  proposals(company: string, limit: number): ProposalRow[] {
    return this.rows<ProposalRow>(
      `SELECT ${COLUMNS} FROM proposals WHERE company = ?
       ORDER BY status IN ('uncertain', 'posting', 'pending') DESC, created DESC LIMIT ?`,
      company,
      limit,
    );
  }

  /** An earlier proposal with exactly the same content that was posted. */
  postedTwin(company: string, fingerprint: string): { id: string; recordId: string | null } | null {
    return (
      this.rows<{ id: string; recordId: string | null }>(
        `SELECT id, record_id AS recordId FROM proposals
         WHERE company = ? AND fingerprint = ? AND status = 'posted' ORDER BY created DESC LIMIT 1`,
        company,
        fingerprint,
      )[0] ?? null
    );
  }

  setDuplicates(id: string, duplicates: string): void {
    this.sql.exec("UPDATE proposals SET duplicates = ? WHERE id = ? AND status = 'pending'", duplicates, id);
  }

  reject(id: string, who: string, now: number): boolean {
    return this.move(id, ['pending'], { status: 'rejected', who, now, recordId: null, note: null });
  }

  /**
   * Claim a pending proposal for posting. Only one request can win, and nothing can
   * be claimed while an earlier post to the same company is unfinished or unexplained.
   */
  claimForPosting(id: string, who: string, now: number): boolean {
    return (
      this.rows(
        `UPDATE proposals SET status = 'posting', decided = ?, decided_by = ?, note = NULL
         WHERE id = ? AND status = 'pending' AND NOT EXISTS(
           SELECT 1 FROM proposals AS other
           WHERE other.company = proposals.company AND other.status IN ('posting', 'uncertain'))
         RETURNING id`,
        now,
        who,
        id,
      ).length === 1
    );
  }

  finishPosting(id: string, status: 'posted' | 'failed' | 'uncertain' | 'pending', recordId: string | null, note: string | null): boolean {
    return (
      this.rows(
        `UPDATE proposals SET status = ?, record_id = ?, note = ? WHERE id = ? AND status = 'posting' RETURNING id`,
        status,
        recordId,
        note,
        id,
      ).length === 1
    );
  }

  /** A person looked in QuickBooks and says whether the record is there. */
  resolveUncertain(id: string, isInQuickBooks: boolean, who: string, now: number): boolean {
    // A post whose request died never reported back; after a while it counts as uncertain too.
    this.sql.exec(
      "UPDATE proposals SET status = 'uncertain' WHERE id = ? AND status = 'posting' AND decided <= ?",
      id,
      now - POSTING_STUCK_MS,
    );
    const recordId = this.proposal(id)?.recordId ?? null;
    return this.move(id, ['uncertain'], {
      status: isInQuickBooks ? 'posted' : 'pending',
      who,
      now,
      recordId: isInQuickBooks ? recordId : null,
      note: isInQuickBooks ? 'Checked in QuickBooks by hand' : 'Checked by hand: not in QuickBooks',
    });
  }

  private move(
    id: string,
    from: ProposalStatus[],
    to: { status: ProposalStatus; who: string; now: number; recordId: string | null; note: string | null },
  ): boolean {
    return (
      this.rows(
        `UPDATE proposals SET status = ?, decided = ?, decided_by = ?, record_id = ?, note = ?
         WHERE id = ? AND status IN (${from.map((s) => `'${s}'`).join(', ')}) RETURNING id`,
        to.status,
        to.now,
        to.who,
        to.recordId,
        to.note,
        id,
      ).length === 1
    );
  }

  // Audit trail

  addAudit(at: number, who: string, action: string, detail: string | null): void {
    this.sql.exec('INSERT INTO audit(at, who, action, detail) VALUES(?, ?, ?, ?)', at, who, action, detail);
    this.sql.exec('DELETE FROM audit WHERE id <= (SELECT max(id) FROM audit) - 5000');
  }

  audit(limit: number): AuditRow[] {
    return this.rows<AuditRow>('SELECT at, who, action, detail FROM audit ORDER BY id DESC LIMIT ?', limit);
  }
}

/** The same methods, called across the Durable Object boundary. */
export type Vault = {
  [K in keyof VaultStore]: (...args: Parameters<VaultStore[K]>) => Promise<ReturnType<VaultStore[K]>>;
};

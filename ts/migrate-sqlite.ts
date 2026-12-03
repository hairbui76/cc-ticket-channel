// One-off copy of a legacy SQLite store into PostgreSQL. Idempotent: rows that already exist are
// skipped. Tickets keep their rowid order as seq; their timestamps stay NULL (none are invented).
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { connect, migrate } from "./db";

type Summary = Record<"tickets" | "oauth_clients" | "oauth_codes" | "oauth_tokens", { copied: number; skipped: number }>;

export async function migrateSqlite(path: string, url: string): Promise<Summary> {
  if (!existsSync(path)) throw new Error("SQLite database not found");
  const source = new Database(path, { readonly: true, strict: true });
  const sql = connect(url, 2);
  const summary: Summary = {
    tickets: { copied: 0, skipped: 0 }, oauth_clients: { copied: 0, skipped: 0 },
    oauth_codes: { copied: 0, skipped: 0 }, oauth_tokens: { copied: 0, skipped: 0 },
  };
  try {
    await migrate(sql);
    const tables = new Set(source.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'")
      .all().map(row => row.name));
    const rows = (table: string, order: string) => tables.has(table)
      ? source.query<Record<string, any>, []>(`SELECT rowid AS _rowid, * FROM ${table} ORDER BY ${order}`).all() : [];
    const count = (key: keyof Summary, inserted: unknown[]) => {
      if (inserted.length) summary[key].copied++; else summary[key].skipped++;
    };
    await sql.begin(async tx => {
      for (const t of rows("tickets", "rowid")) {
        let inserted: unknown[];
        try {
          inserted = await tx`INSERT INTO tickets(seq,id,worker,body,status,result,acknowledged,created_at)
            VALUES (${t._rowid},${t.id},${t.worker},${t.body},${t.status},${t.result ?? null},${!!t.acknowledged},NULL)
            ON CONFLICT (id) DO NOTHING RETURNING id`;
        } catch (error: any) {
          if (error?.errno === "23505") {
            throw new Error("The target already holds other tickets at the same positions; migrate into an empty database");
          }
          throw error;
        }
        count("tickets", inserted);
      }
      await tx`SELECT setval(pg_get_serial_sequence('tickets','seq'), COALESCE(max(seq),0)+1, false) FROM tickets`;
      for (const c of rows("oauth_clients", "rowid")) {
        count("oauth_clients", await tx`INSERT INTO oauth_clients(client_id,secret_digest,auth_method,redirect_uris,client_name,created_at,last_used_at)
          VALUES (${c.client_id},${c.secret_digest ?? null},${c.auth_method},${c.redirect_uris},${c.client_name ?? null},${c.created_at},${c.last_used_at})
          ON CONFLICT DO NOTHING RETURNING client_id`);
      }
      for (const c of rows("oauth_codes", "rowid")) {
        count("oauth_codes", await tx`INSERT INTO oauth_codes(code_digest,client_id,redirect_uri,code_challenge,actor,key_digest,resource,scope,family,expires_at,used)
          VALUES (${c.code_digest},${c.client_id},${c.redirect_uri},${c.code_challenge},${c.actor},${c.key_digest},${c.resource},${c.scope},${c.family},${c.expires_at},${!!c.used})
          ON CONFLICT DO NOTHING RETURNING code_digest`);
      }
      for (const k of rows("oauth_tokens", "rowid")) {
        count("oauth_tokens", await tx`INSERT INTO oauth_tokens(token_digest,kind,family,client_id,actor,key_digest,resource,scope,expires_at,used,revoked)
          VALUES (${k.token_digest},${k.kind},${k.family},${k.client_id},${k.actor},${k.key_digest},${k.resource},${k.scope},${k.expires_at},${!!k.used},${!!k.revoked})
          ON CONFLICT DO NOTHING RETURNING token_digest`);
      }
    });
    return summary;
  } finally {
    source.close();
    await sql.close();
  }
}

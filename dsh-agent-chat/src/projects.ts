import { createHash } from "node:crypto";
import { v5 as uuid } from "uuid";
import { CreateProject, UpdateProject, Project, type Principal, type Workspace } from "@dsh-agent/contracts";
import type { Database } from "./database.js";
import { ChatError } from "./errors.js";

const namespace = "074ba620-1bf0-4f50-804c-068250e1a417";
const view = (row: Record<string, unknown>) => Project.parse({ id: row.id, name: row.name, description: row.description,
  workspaceId: row.workspace_id, revision: Number(row.revision), createdAt: new Date(row.created_at as string).toISOString(), updatedAt: new Date(row.updated_at as string).toISOString() });
export class ProjectRepository {
  constructor(private db: Database, private ensure?: (actor: Principal, projectId: string) => Promise<Workspace>) {}
  async get(actor: Principal, id: string) {
    const row = (await this.db.query("SELECT * FROM chat.projects WHERE id=$1 AND tenant_id=$2 AND owner_uid=$3", [id, actor.tenantId, actor.uid])).rows[0];
    if (!row) throw new ChatError(404, "NOT_FOUND");
    return view(row);
  }
  async list(actor: Principal, limit: number, after?: string) {
    const rows = (await this.db.query("/* dsh-cache:chat.projects */ SELECT * FROM chat.projects WHERE tenant_id=$1 AND owner_uid=$2 AND ($3::uuid IS NULL OR id<$3) ORDER BY id DESC LIMIT $4",
      [actor.tenantId, actor.uid, after ?? null, limit + 1])).rows;
    return { items: rows.slice(0, limit).map(view), nextCursor: rows.length > limit ? String(rows[limit - 1]!.id) : null };
  }
  async create(actor: Principal, input: unknown, key: string) {
    const data = CreateProject.parse(input), hash = createHash("sha256").update(JSON.stringify(data)).digest("hex");
    const replay = (row: Record<string, unknown>) => {
      if (row.request_hash !== hash) throw new ChatError(409, "IDEMPOTENCY_CONFLICT");
      return view(row);
    };
    const previous = (await this.db.query("SELECT * FROM chat.projects WHERE tenant_id=$1 AND owner_uid=$2 AND idempotency_key=$3", [actor.tenantId, actor.uid, key])).rows[0];
    if (previous) return replay(previous);
    const count = Number((await this.db.query("SELECT count(*) AS count FROM chat.projects WHERE tenant_id=$1 AND owner_uid=$2", [actor.tenantId, actor.uid])).rows[0]!.count);
    if (count >= 100) throw new ChatError(429, "QUOTA_EXCEEDED");
    if (!this.ensure) throw new ChatError(503, "DEPENDENCY_UNAVAILABLE");
    // Deterministic per principal/key: concurrent retries cannot allocate extra workspaces.
    const id = uuid(JSON.stringify([actor.tenantId, actor.uid, key]), namespace);
    const workspace = await this.ensure(actor, id);
    if (workspace.projectId !== id) throw new ChatError(503, "DEPENDENCY_UNAVAILABLE");
    return this.db.transaction(async tx => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["projects:" + JSON.stringify([actor.tenantId, actor.uid])]);
      const existing = (await tx.query("SELECT * FROM chat.projects WHERE id=$1", [id])).rows[0];
      if (existing) return replay(existing);
      const count = Number((await tx.query("SELECT count(*) AS count FROM chat.projects WHERE tenant_id=$1 AND owner_uid=$2", [actor.tenantId, actor.uid])).rows[0]!.count);
      if (count >= 100) throw new ChatError(429, "QUOTA_EXCEEDED");
      const row = (await tx.query("INSERT INTO chat.projects(id,tenant_id,owner_uid,name,description,workspace_id,idempotency_key,request_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *",
        [id, actor.tenantId, actor.uid, data.name, data.description, workspace.id, key, hash])).rows[0]!;
      return view(row);
    });
  }
  async update(actor: Principal, id: string, input: unknown) {
    const data = UpdateProject.parse(input);
    return this.db.transaction(async tx => {
      const row = (await tx.query("SELECT * FROM chat.projects WHERE id=$1 AND tenant_id=$2 AND owner_uid=$3 FOR UPDATE", [id, actor.tenantId, actor.uid])).rows[0];
      if (!row) throw new ChatError(404, "NOT_FOUND");
      if (Number(row.revision) !== data.expectedRevision) throw new ChatError(409, "VERSION_CONFLICT");
      return view((await tx.query("UPDATE chat.projects SET name=COALESCE($2,name),description=COALESCE($3,description),revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *", [id, data.name ?? null, data.description ?? null])).rows[0]!);
    });
  }
}

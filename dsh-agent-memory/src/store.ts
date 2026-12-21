import { v7 as uuid } from "uuid";
import type { Sql } from "@dsh-agent/database";
import { MemoryEntry, MemoryPage, type MemoryManage, type MemoryOperation, type MemoryPolicy,
  type MemoryResult, type Principal } from "@dsh-agent/contracts";
import { allowed, mayWrite, normalize, priority, sensitive, terms } from "./policy.js";

type Row = Record<string, unknown>;
type Scope = Pick<Principal,"tenantId"|"uid">;
type Fact = Pick<MemoryEntry,"category"|"key"|"content"|"priority"> & { expiresAt: string|null };
const table = "run_control.personal_memories";
const own = "tenant_id=$1 AND owner_uid=$2";
const valid = "(expires_at IS NULL OR expires_at>clock_timestamp())";
function entry(row: Row) {
  return MemoryEntry.parse({ id: row.id, category: row.category, key: row.fact_key, content: row.content,
    priority: row.priority, state: row.state, version: row.version, updatedAt: new Date(String(row.updated_at)).toISOString(),
    expiresAt: row.expires_at ? new Date(String(row.expires_at)).toISOString() : null });
}
export class MemoryError extends Error {
  constructor(public status: 400|404|409, public code: "INVALID_REQUEST"|"NOT_FOUND"|"VERSION_CONFLICT") { super(code); }
}
const conflict = () => new MemoryError(409, "VERSION_CONFLICT");
const result = (status: MemoryResult["status"], items: MemoryEntry[] = []): MemoryResult => ({ status, items });

// Construct only inside a transaction. Neither caller receives an unscoped query interface.
export class MemoryStore {
  private scope: string[];
  private constructor(private tx: Sql, actor: Scope) { this.scope = [actor.tenantId,actor.uid]; }
  private async rows(sql: string, ...args: unknown[]) {
    return (await this.tx.query(sql, [...this.scope,...args])).rows;
  }
  static async bind(tx: Sql, actor: Scope) {
    const store = new MemoryStore(tx, actor);
    await store.rows("SELECT set_config('dsh.memory_tenant',$1,true), set_config('dsh.memory_user',$2,true)");
    return store;
  }
  async enabled(){return (await this.settings(false)).enabled;}
  private async settings(write: boolean) {
    const [row] = await this.rows("SELECT enabled,require_approval FROM run_control.memory_settings WHERE "+own+
      (write ? " FOR UPDATE" : " FOR SHARE"));
    return { enabled: row?.enabled === true, requireApproval: row?.require_approval !== false };
  }
  private async expire() {
    await this.rows("DELETE FROM "+table+" WHERE "+own+" AND expires_at<=clock_timestamp()");
  }
  private async get(id: string, version: number) {
    const [row] = await this.rows("SELECT * FROM "+table+" WHERE "+own+" AND id=$3 AND "+valid,id);
    if (!row) throw new MemoryError(404,"NOT_FOUND");
    if (row.version !== version) throw conflict();
    return row;
  }
  private async remove(id: string) {
    await this.rows("DELETE FROM "+table+" WHERE "+own+" AND id=$3",id);
  }
  private async same(fact: Fact, pending: boolean) {
    return this.rows("SELECT * FROM "+table+" WHERE "+own+" AND (state<>'active')=$3 "+
      "AND ((category=$4 AND fact_key=$5) OR normalized=$6)", pending, fact.category, fact.key, normalize(fact.content));
  }
  private async save(fact: Fact, target?: Row, proposal?: "pending"|"removal", session?: string) {
    if (!MemoryEntry.shape.category.safeParse(fact.category).success || !MemoryEntry.shape.key.safeParse(fact.key).success ||
        sensitive([fact.category, fact.key, fact.content].join(" "))) throw new MemoryError(400,"INVALID_REQUEST");
    const matches = await this.same(fact, !!proposal);
    if (matches.some(r => proposal || r.id !== target?.id)) throw conflict();
    if (target && !proposal) {
      await this.rows("UPDATE "+table+" SET content=$4, normalized=$5, priority=$6, expires_at=$7, "+
        "source_session=$8, version=version+1, updated_at=clock_timestamp() WHERE "+own+" AND id=$3",
        target.id, fact.content, normalize(fact.content),fact.priority,fact.expiresAt,session ?? null);
      await this.rows("DELETE FROM "+table+" WHERE "+own+" AND target_id=$3",target.id);
      return;
    }
    await this.rows("INSERT INTO "+table+" (tenant_id,owner_uid,id,category,fact_key,content,normalized,priority,state,"+
      "target_id,target_version,source_session,expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)",
      uuid(),fact.category,fact.key,fact.content,normalize(fact.content),fact.priority,proposal ?? "active",
      target?.id ?? null,target?.version ?? null,session ?? null,fact.expiresAt);
  }
  async permitsReferences(policy:MemoryPolicy, refs:{id:string;version:number}[]) {
    if (!policy.enabled || !(await this.settings(false)).enabled) return false;
    for(const ref of refs) {
      const [row]=await this.rows("SELECT * FROM "+table+" WHERE "+own+" AND "+valid+
        " AND id=$3 AND version=$4 AND state='active'",ref.id,ref.version);
      if(!row) return false;
      const item=entry(row);
      if(!allowed(policy,item.category,item.key,item.content)) return false;
    }
    return true;
  }
  async page(after?: string) {
    const settings = await this.settings(false);
    const rows = await this.rows("SELECT * FROM "+table+" WHERE "+own+" AND "+valid+
      " AND ($3::uuid IS NULL OR id<$3) ORDER BY id DESC LIMIT 51",after ?? null);
    return MemoryPage.parse({...settings, items:rows.slice(0,50).map(entry), next:rows.length>50 ? rows[49]!.id : null});
  }
  async manage(op: MemoryManage) {
    if (op.action === "settings") {
      await this.rows("INSERT INTO run_control.memory_settings(tenant_id,owner_uid,enabled,require_approval) VALUES ($1,$2,$3,$4) "+
        "ON CONFLICT (tenant_id,owner_uid) DO UPDATE SET enabled=$3,require_approval=$4",op.enabled,op.requireApproval);
      return this.page();
    }
    const settings = await this.settings(true);
    await this.expire();
    if (op.action === "add") {
      if (!settings.enabled) throw new MemoryError(400,"INVALID_REQUEST");
      await this.save({category: normalize(op.category), key: normalize(op.key), content: op.content,priority: 5,expiresAt:null});
    } else {
      const row = await this.get(op.id, op.version);
      const item = entry(row);
      if (op.action === "delete") await this.remove(op.id);
      else if (!settings.enabled) throw new MemoryError(400,"INVALID_REQUEST");
      else if (op.action === "edit" && item.state === "active") await this.save({...item,content:op.content},row);
      else if (op.action === "approve" && item.state !== "active") {
        const target = row.target_id ? await this.get(String(row.target_id),Number(row.target_version)) : undefined;
        if (item.state === "removal" && target) await this.remove(String(target.id));
        else {
          await this.save(item,target,undefined,String(row.source_session));
          await this.remove(item.id);
        }
      } else throw new MemoryError(400,"INVALID_REQUEST");
    }
    return this.page();
  }
  async execute(policy: MemoryPolicy, session: string, message: string, op: MemoryOperation): Promise<MemoryResult> {
    const read = op.action === "search" || op.action === "list" || op.action === "recall";
    const settings = await this.settings(!read);
    if (!settings.enabled || !policy.enabled) return result("disabled");
    if (read) {
      if (op.action === "recall" && !policy.autoRecall) return result("ok");
      const tokens = terms(op.action === "search" ? op.query : op.action === "recall" ? message : "");
      const categories = policy.mode === "strict" ? policy.categories.map(c => normalize(c.name)) : [];
      const rows = await this.rows("SELECT m.*, (SELECT count(*) FROM unnest($3::text[]) term "+
        "WHERE strpos(m.normalized,term)>0 OR strpos(m.category,term)>0 OR strpos(m.fact_key,term)>0) AS hits "+
        "FROM "+table+" m WHERE "+own+" AND "+valid+" AND state='active' "+
        "AND (cardinality($4::text[])=0 OR category=ANY($4::text[])) "+
        "ORDER BY hits DESC, priority DESC,updated_at DESC,id DESC LIMIT 64",tokens,categories);
      const items = rows.filter(r => op.action !== "search" || Number(r.hits)>0)
        .map(entry).filter(e => allowed(policy,e.category,e.key,e.content));
      return result("ok", items.slice(0,op.action === "recall" ? 6 : 12));
    }
    await this.expire();
    try {
      const target = op.action === "save" ? undefined : await this.get(op.id,op.version);
      const current = target && entry(target);
      if (current && (current.state !== "active" || !allowed(policy,current.category,current.key,current.content))) return result("denied");
      if (op.action === "delete") {
        if (!current || !/忘记|忘掉|删除记忆|删除这条|\bforget\b|delete (this )?memory/i.test(message)) return result("denied");
        await this.save(current,target,"removal",session);
        return result("pending");
      }
      if (!mayWrite(policy,op,message)) return result("denied");
      const category = op.action === "save" ? normalize(op.category) : current!.category;
      const key = op.action === "save" ? normalize(op.key) : current!.key;
      if (!allowed(policy,category,key,op.content)) return result("denied");
      const fact = {category,key,content:op.content, priority:priority(policy,category),
        expiresAt:policy.expirationDays ? new Date(Date.now()+policy.expirationDays*86400000).toISOString() : null};
      const existing = await this.same(fact,false);
      if (existing.some(r => r.normalized === normalize(fact.content) && (!target || target.id === r.id))) return result("ok");
      const proposed = policy.requireApproval || settings.requireApproval;
      if (existing.some(r => r.id !== target?.id)) return result("conflict");
      const pending = await this.same(fact,true);
      if (pending.length) return result(pending.some(r => r.state === "pending" &&
        r.normalized === normalize(fact.content)) ? "pending" : "conflict");
      await this.save(fact,target,proposed ? "pending" : undefined,session);
      return result(proposed ? "pending" : "ok");
    } catch (err) {
      if (err instanceof MemoryError) return result(err.status === 409 ? "conflict" : "denied");
      throw err;
    }
  }
}
export {allowed,normalize,sensitive} from "./policy.js";

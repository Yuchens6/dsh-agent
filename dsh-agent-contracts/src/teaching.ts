import { ApplicationBinding, ApplicationRef, ObjectKey } from "./application.js";
import { z } from "zod";

const text = (n: number) => z.string().trim().min(1).max(n).refine(v=>!v.includes("\0") && v.isWellFormed());
const key = z.string().regex(/^[A-Za-z0-9_-]{1,60}$/);
const rev = z.number().int().nonnegative();
export const TeachingScope = z.object({
  subject:text(64), edition:text(120), grade:text(64), volume:text(64), unit:text(100)
}).strict();
export const TeachingEvidence = z.object({
  scope:TeachingScope, documentId:text(120), version:text(64), page:text(64), quote:text(3000),
  lesson:z.number().int().positive().optional()
}).strict();
const classroom = z.object({name:text(80), term:text(80), profile:text(1500)}).strict();
const link = z.object({id:z.string().min(1).max(160), version:rev}).strict();
export const TeachingPart = z.object({
  id:key, text:text(4000), goals:z.array(key).max(32).default([]), minutes:z.number().int().positive().optional(),
  answer:text(2000).optional(), explanation:text(2000).optional(), difficulty:text(40).optional(),
  knowledge:z.array(text(100)).max(32).default([]), activity:key.optional()
}).strict();
export const TeachingKind = ObjectKey;
export const TeachingDraft = z.object({
  kind:TeachingKind, values:z.record(ObjectKey,z.union([text(4000),z.number(),z.boolean()])).optional(), title:text(160), body:text(24000),
  parts:z.array(TeachingPart).min(1).max(80),
  citations:z.array(z.uuid()).min(1).max(50),
  lessons:z.array(text(160)).max(60).optional(),
  memories:z.array(z.object({id:z.uuid(),version:rev,purpose:text(160)}).strict()).max(12).default([])
}).strict();
export type TeachingDraft = z.infer<typeof TeachingDraft>;
const resourceRef=z.object({id:z.uuid(),version:rev.positive()}).strict();
const preferenceLayer=z.enum(["teacher","subject","term","course","project","unit","class"]);
const condition=z.object({key:text(60),value:text(500)}).strict();
const preference=condition.extend({layer:preferenceLayer,classroomId:z.uuid().optional(),term:text(80).optional(),
  expiresAt:z.iso.datetime().optional()}).strict();
export const TeachingPreference=preference.extend({...resourceRef.shape,target:text(500)}).strict();
export type TeachingPreference=z.infer<typeof TeachingPreference>;
const assetName={title:text(160),tags:z.array(text(40)).max(12)};
export const TeachingAssetInfo=resourceRef.extend({...assetName,kind:TeachingKind,createdAt:z.iso.datetime(),
  source:link.extend({workspaceId:z.uuid(),partId:key.optional()}),favorite:z.boolean(),archived:z.boolean()}).strict();
export const TeachingAsset=z.object({info:TeachingAssetInfo,content:TeachingDraft.omit({memories:true,citations:true})}).strict();
export type TeachingAsset=z.infer<typeof TeachingAsset>;
const groupTarget=z.object({classroomId:z.uuid(),standard:text(500)}).strict();
const taskOptions={asset:resourceRef.optional(),term:text(80).optional(),overrides:z.array(condition).max(12).optional()};
export const TeachingApproval=z.object({
  id:z.uuid(),taskId:z.uuid(),stepId:text(128),label:text(100),runId:z.uuid(),createdAt:z.iso.datetime(),
  definition:ApplicationRef.optional(),next:text(128).optional(),artifact:link.optional(),pointIds:z.array(z.uuid()).optional(),
  state:z.enum(["waiting","ready","running","completed","canceled","interrupted"]),
  decision:z.enum(["approve","return"]).optional(),reason:text(500).optional(),updatedAt:z.iso.datetime().optional(),
  continuationRun:z.uuid().optional(),approvedVersion:rev.optional()
}).strict();
export type TeachingApproval=z.infer<typeof TeachingApproval>;
export const TeachingTask = z.object({
  id:z.uuid(), lesson:z.number().int().positive().nullable(), classroomId:z.uuid().nullable(),
  ...taskOptions,derivedFrom:link.optional(),sharedExercise:link.optional(),standard:text(500).optional(),
  constraints:text(1500).optional(), minutes:z.number().int().positive().max(480), closed:z.boolean()
}).strict();
export type TeachingTask = z.infer<typeof TeachingTask>;
export const TeachingVersion = z.object({
  ...TeachingDraft.shape, id:link.shape.id, version:rev, base:rev, inputs:z.array(link),
  createdAt:z.iso.datetime(), taskId:z.uuid(), sourceTurnId:z.uuid().optional(), runId:z.uuid().optional(),
  proposalVersion:rev.optional(),adoptedAsset:resourceRef.optional(),copiedFrom:link.optional(),
  profileInputs:z.array(resourceRef).optional(),
  sync:z.object({changed:z.array(key),retained:z.array(key)}).strict().optional(),
  warnings:z.array(z.string()).optional(), locked:z.array(key), issues:z.array(z.string()), approvedAt:z.iso.datetime().optional()
}).strict();
export type TeachingVersion = z.infer<typeof TeachingVersion>;
export const TeachingNode = z.object({
  id:link.shape.id, reviewedVersion:rev.optional(), current:TeachingVersion.optional(), draft:TeachingVersion.optional(), stale:z.array(link.extend({parts:z.array(key).optional()}))
}).strict();
export type TeachingNode = z.infer<typeof TeachingNode>;
const materialKind=z.enum(["textbook","guide","knowledge","plan","standard","other"]);
const material=z.object({kind:materialKind,scope:TeachingScope.optional(),documentId:text(120),version:text(64),
  page:text(64).optional(),quote:text(3000).optional(),lesson:z.number().int().positive().optional()}).strict()
  .refine(v=>!v.quote||!!v.page,"原文需要位置");
export type MaterialInput=z.infer<typeof material>;
const materialStatus=z.enum(["indexed","pending","verified","rejected"]);
export const ShelfQuery=z.object({subject:text(64).optional(),query:text(120).optional(),kind:materialKind.optional(),
  status:materialStatus.optional(),unassigned:z.literal("1").optional(),page:z.coerce.number().int().positive().max(1000000).default(1)}).strict();
export type ShelfQuery=z.infer<typeof ShelfQuery>;
export const TeachingShelf=z.object({
  groups:z.array(z.object({scope:TeachingScope.optional(),kind:materialKind,status:materialStatus,count:rev})),
  total:rev,page:rev,pageSize:rev,
  items:z.array(z.object({id:z.uuid(),revision:rev,status:materialStatus,entry:material,reason:text(500).optional()}))
});
const point=z.object({name:text(100),category:text(40),description:text(600),evidenceId:z.uuid()}).strict();
const candidates=z.array(point).min(1).max(50);
const trackedPoint=point.extend({id:z.uuid(),status:z.enum(["pending","approved","rejected"]),createdAt:z.iso.datetime(),
  reviewedAt:z.iso.datetime().optional(),reason:text(500).optional(),sourceTurnId:z.uuid().optional(),runId:z.uuid().optional()}).strict();
const finding=link.extend({category:z.enum(["citation","coverage","accuracy","other"]),note:text(500),
  citationId:z.uuid().optional(),partId:key.optional()}).strict();
const ticket=finding.extend({ticketId:z.uuid(),createdAt:z.iso.datetime(),resolvedAt:z.iso.datetime().optional(),resolution:text(500).optional()});
export const TeachingState = z.object({
  approvals:z.array(TeachingApproval).optional(),
  points:z.array(trackedPoint).optional(),feedback:z.array(ticket).optional(),
  revision:rev, application:ApplicationBinding.optional(), scope:TeachingScope.optional(),
  evidence:z.array(TeachingEvidence.extend({id:z.uuid(),verifiedAt:z.iso.datetime()})),
  classes:z.array(classroom.extend({id:z.uuid()})), tasks:z.array(TeachingTask), nodes:z.array(TeachingNode)
}).strict();
export type TeachingState = z.infer<typeof TeachingState>;
export const TeachingCommand = z.discriminatedUnion("action",[
  z.object({action:z.literal("scope"),revision:rev,definition:ApplicationRef.optional(),scope:TeachingScope}).strict(),
  z.object({action:z.literal("verify"),revision:rev,definition:ApplicationRef.optional(),scope:TeachingScope,evidence:z.array(TeachingEvidence).min(1).max(80)}).strict(),
  z.object({action:z.literal("approval"),revision:rev,id:z.uuid(),decision:z.enum(["approve","return","cancel","retry"]),reason:text(500).optional()}).strict(),
  z.object({action:z.literal("migrateEvidence"),revision:rev}).strict(),
  z.object({action:z.literal("importMaterials"),revision:rev,entries:z.array(material).min(1).max(500)}).strict(),
  z.object({action:z.literal("reviewMaterials"),revision:rev,decision:z.enum(["assign","verify","reject","reopen"]),
    items:z.array(z.object({id:z.uuid(),revision:rev}).strict()).min(1).max(80),reason:text(500).optional()}).strict(),
  z.object({action:z.literal("completeMaterial"),revision:rev,id:z.uuid(),expected:rev,page:text(64),quote:text(3000)}).strict(),
  z.object({action:z.literal("correctPoint"),revision:rev,id:z.uuid(),...point.shape}).strict(),
  z.object({action:z.literal("points"),revision:rev,points:candidates}).strict(),
  z.object({action:z.literal("reviewPoints"),revision:rev,ids:z.array(z.uuid()).min(1).max(100),
    decision:z.enum(["approve","reject","reopen"]),reason:text(500).optional()}).strict(),
  z.object({action:z.literal("feedback"),revision:rev,...finding.shape}).strict(),
  z.object({action:z.literal("resolveFeedback"),revision:rev,ticketId:z.uuid(),resolution:text(500)}).strict(),
  z.object({action:z.literal("preference"),revision:rev,...preference.shape,previous:resourceRef.optional()}).strict(),
  z.object({action:z.literal("forgetPreference"),revision:rev,...resourceRef.shape}).strict(),
  z.object({action:z.literal("taskConditions"),revision:rev,taskId:z.uuid(),overrides:z.array(condition).max(12)}).strict(),
  z.object({action:z.literal("updateClass"),revision:rev,id:z.uuid(),...classroom.shape}).strict(),
  z.object({action:z.literal("saveAsset"),revision:rev,...assetName,source:link,partId:key.optional(),previous:resourceRef.optional()}).strict(),
  z.object({action:z.literal("assetState"),revision:rev,...resourceRef.shape,favorite:z.boolean().optional(),archived:z.boolean().optional()}).strict(),
  z.object({action:z.literal("reuseAsset"),revision:rev,asset:resourceRef,taskId:z.uuid(),citations:TeachingDraft.shape.citations}).strict(),
  z.object({action:z.literal("derive"),revision:rev,plan:link,exercise:link.optional(),targets:z.array(groupTarget).min(1).max(60)}).strict(),
  z.object({action:z.enum(["refreshExercise","forkExercise"]),revision:rev,taskId:z.uuid(),exercise:link}).strict(),
  z.object({action:z.literal("class"),revision:rev,...classroom.shape}).strict(),
  z.object({action:z.literal("task"),revision:rev,...TeachingTask.omit({id:true,closed:true,derivedFrom:true,sharedExercise:true,standard:true}).shape}).strict(),
  z.object({action:z.literal("close"),revision:rev,taskId:z.uuid()}).strict(),
  z.object({action:z.literal("draft"),revision:rev,taskId:z.uuid(),draft:TeachingDraft,locked:z.array(key).max(80).default([])}).strict(),
  z.object({action:z.literal("selectParts"),revision:rev,...link.shape,parts:z.array(key).min(1).max(80)}).strict(),
  z.object({action:z.enum(["review","publish","reject"]),revision:rev,...link.shape}).strict()
]);
export type TeachingCommand = z.infer<typeof TeachingCommand>;
export const TeachingOperation = z.object({
  action:z.enum(["context","search","draft","coverage","impact","sync","suggestPoints"]),
  patch:z.object({...link.shape,parts:z.array(TeachingPart).min(1).max(80)}).strict().optional(),
  points:candidates.optional(),
  query:text(200).optional(), revision:rev.optional(), draft:TeachingDraft.optional()
}).strict();
export type TeachingOperation = z.infer<typeof TeachingOperation>;
export const TeachingResult = z.object({
  pause:z.uuid().optional(),status:z.enum(["ok","blocked","conflict"]), revision:rev, reason:z.string().optional(),
  data:z.json().optional()
}).strict();
export type TeachingResult = z.infer<typeof TeachingResult>;
export const TeachingStorage=z.object({format:z.enum(["legacy","embedded","rows"]),evidence:rev,missing:rev,merged:rev}).strict();
export const TeachingView = z.object({
  state:TeachingState, warning:z.string().optional(),
  quality:z.object({published:rev,rejected:rev,adopted:rev,declined:rev,revised:rev,
    gaps:z.array(z.object({id:link.shape.id,version:rev,goal:key,text:text(4000),reason:z.string()}))}).optional(),
  resources:z.object({enabled:z.boolean(),preferences:z.array(TeachingPreference),assets:z.array(TeachingAssetInfo),
    conditions:z.array(z.object({taskId:z.uuid(),items:z.array(condition.extend({layer:z.string(),courseConflict:text(500).optional(),overridden:z.array(z.string())}))}))}).optional(),
  impacts:z.array(z.object({id:link.shape.id, affected:z.array(link.extend({parts:z.array(key)}))})),
  history:z.array(z.object({revision:rev,action:z.string(),at:z.string(),title:z.string().optional()}))
}).strict();

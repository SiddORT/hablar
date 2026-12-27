import { sql } from "drizzle-orm";
import { bigint, check, customType, doublePrecision, index, integer, jsonb, pgTable, smallint, text, timestamp, uniqueIndex, uuid, varchar } from "drizzle-orm/pg-core";
import { agentsTable } from "./agents";
import { usersTable } from "./auth";

// Mirrors lib/db/drizzle/0027_agent_training.sql, which also makes the history append-only.
const bytea = customType<{ data: Buffer }>({ dataType: () => "bytea" });
const at = (name: string) => timestamp(name, { withTimezone: true });

export const trainingMaterialsTable = pgTable("training_materials", {
  id: uuid("id").primaryKey(),
  kind: varchar("kind", { length: 8 }).notNull(),
  title: varchar("title", { length: 150 }).notNull(),
  description: varchar("description", { length: 1000 }).notNull().default(""),
  displayOrder: integer("display_order").notNull().default(0),
  status: varchar("status", { length: 8 }).notNull().default("Active"),
  url: varchar("url", { length: 500 }),
  provider: varchar("provider", { length: 8 }),
  videoId: varchar("video_id", { length: 80 }),
  durationSeconds: doublePrecision("duration_seconds"),
  fileName: varchar("file_name", { length: 200 }),
  fileType: varchar("file_type", { length: 4 }),
  fileSize: integer("file_size"),
  createdAt: at("created_at").notNull().defaultNow(),
  createdBy: uuid("created_by").references(() => usersTable.id, { onDelete: "set null" }),
  updatedAt: at("updated_at"),
  updatedBy: uuid("updated_by").references(() => usersTable.id, { onDelete: "set null" }),
}, (table) => [
  check("training_materials_status_check", sql`${table.status} IN ('Active', 'Inactive')`),
]);

export const trainingMaterialFilesTable = pgTable("training_material_files", {
  materialId: uuid("material_id").primaryKey().references(() => trainingMaterialsTable.id),
  content: bytea("content").notNull(),
  keyVersion: smallint("key_version").notNull(),
});

export const trainingMaterialChangesTable = pgTable("training_material_changes", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  materialId: uuid("material_id").notNull().references(() => trainingMaterialsTable.id),
  field: varchar("field", { length: 32 }).notNull(),
  previousValue: text("previous_value"),
  newValue: text("new_value"),
  changedBy: uuid("changed_by").references(() => usersTable.id),
  changedAt: at("changed_at").notNull().default(sql`clock_timestamp()`),
}, (table) => [index("training_material_changes_material_idx").on(table.materialId, table.id)]);

export const trainingAssignmentsTable = pgTable("training_assignments", {
  id: uuid("id").primaryKey(),
  agentId: uuid("agent_id").notNull().references(() => agentsTable.id),
  materialId: uuid("material_id").notNull().references(() => trainingMaterialsTable.id),
  assignedBy: uuid("assigned_by").references(() => usersTable.id),
  assignedAt: at("assigned_at").notNull().default(sql`clock_timestamp()`),
  removedBy: uuid("removed_by").references(() => usersTable.id),
  removedAt: at("removed_at"),
}, (table) => [
  uniqueIndex("training_assignments_current_unique").on(table.agentId, table.materialId).where(sql`${table.removedAt} IS NULL`),
  index("training_assignments_material_idx").on(table.materialId),
]);

export const trainingProgressTable = pgTable("training_progress", {
  assignmentId: uuid("assignment_id").primaryKey().references(() => trainingAssignmentsTable.id),
  firstOpenedAt: at("first_opened_at"),
  lastViewedAt: at("last_viewed_at"),
  contentOpenedAt: at("content_opened_at"),
  secondsSpent: doublePrecision("seconds_spent").notNull().default(0),
  clockAt: at("clock_at"),
  watched: jsonb("watched").notNull().default([]),
  durationSeconds: doublePrecision("duration_seconds"),
  positionSeconds: doublePrecision("position_seconds").notNull().default(0),
  completedAt: at("completed_at"),
});

export const trainingViewsTable = pgTable("training_views", {
  id: uuid("id").primaryKey(),
  assignmentId: uuid("assignment_id").notNull().references(() => trainingAssignmentsTable.id),
  startedAt: at("started_at").notNull(),
  seconds: doublePrecision("seconds").notNull().default(0),
}, (table) => [index("training_views_assignment_idx").on(table.assignmentId)]);

export const trainingNoticesTable = pgTable("training_notices", {
  id: uuid("id").primaryKey(),
  agentId: uuid("agent_id").notNull().references(() => agentsTable.id),
  status: varchar("status", { length: 8 }).notNull().default("pending"),
  failure: varchar("failure", { length: 300 }),
  createdAt: at("created_at").notNull().default(sql`clock_timestamp()`),
  attemptedAt: at("attempted_at"),
}, (table) => [index("training_notices_agent_idx").on(table.agentId, table.createdAt)]);

export const trainingEventsTable = pgTable("training_events", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  agentId: uuid("agent_id").notNull().references(() => agentsTable.id),
  assignmentId: uuid("assignment_id").references(() => trainingAssignmentsTable.id),
  viewId: uuid("view_id").references(() => trainingViewsTable.id),
  event: varchar("event", { length: 16 }).notNull(),
  userId: uuid("user_id").references(() => usersTable.id),
  createdAt: at("created_at").notNull().default(sql`clock_timestamp()`),
}, (table) => [index("training_events_agent_idx").on(table.agentId, table.id)]);

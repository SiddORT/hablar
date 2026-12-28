import { sql } from "drizzle-orm";
import { bigint, boolean, check, index, integer, jsonb, pgTable, timestamp, unique, uniqueIndex, uuid, varchar } from "drizzle-orm/pg-core";
import { agentsTable } from "./agents";
import { usersTable } from "./auth";

// Mirrors lib/db/drizzle/0029_agent_tests_qualification.sql, which also adds the triggers.
const at = (name: string) => timestamp(name, { withTimezone: true });

export const agentTestsTable = pgTable("agent_tests", {
  id: uuid("id").primaryKey(),
  title: varchar("title", { length: 150 }).notNull(),
  createdAt: at("created_at").notNull().defaultNow(),
  createdBy: uuid("created_by").references(() => usersTable.id, { onDelete: "set null" }),
  updatedAt: at("updated_at"),
  updatedBy: uuid("updated_by").references(() => usersTable.id, { onDelete: "set null" }),
});

const questionColumns = () => ({
  position: integer("position").notNull(),
  kind: varchar("kind", { length: 10 }).notNull(),
  prompt: varchar("prompt", { length: 2000 }).notNull(),
  choices: jsonb("choices").notNull().default([]),
  correctChoice: integer("correct_choice"),
  referenceAnswer: varchar("reference_answer", { length: 4000 }).notNull().default(""),
  marks: integer("marks").notNull(),
});

export const agentTestQuestionsTable = pgTable("agent_test_questions", {
  id: uuid("id").primaryKey(),
  testId: uuid("test_id").notNull().references(() => agentTestsTable.id),
  ...questionColumns(),
}, (table) => [
  check("agent_test_questions_kind_check", sql`${table.kind} IN ('objective', 'subjective')`),
  check("agent_test_questions_marks_check", sql`${table.marks} > 0`),
  index("agent_test_questions_test_idx").on(table.testId, table.position),
]);

export const agentTestAttemptsTable = pgTable("agent_test_attempts", {
  id: uuid("id").primaryKey(),
  agentId: uuid("agent_id").notNull().references(() => agentsTable.id),
  testId: uuid("test_id").notNull().references(() => agentTestsTable.id),
  number: integer("number").notNull(),
  title: varchar("title", { length: 150 }).notNull(),
  assignedBy: uuid("assigned_by").references(() => usersTable.id),
  assignedAt: at("assigned_at").notNull().default(sql`clock_timestamp()`),
  submittedAt: at("submitted_at"),
  result: varchar("result", { length: 6 }),
  reviewedBy: uuid("reviewed_by").references(() => usersTable.id),
  reviewedAt: at("reviewed_at"),
}, (table) => [
  check("agent_test_attempts_result_check", sql`${table.result} IN ('Passed', 'Failed')`),
  check("agent_test_attempts_order_check", sql`${table.result} IS NULL OR ${table.submittedAt} IS NOT NULL`),
  unique("agent_test_attempts_number_unique").on(table.agentId, table.testId, table.number),
  uniqueIndex("agent_test_attempts_open_unique").on(table.agentId, table.testId).where(sql`${table.result} IS NULL`),
]);

export const agentTestAttemptQuestionsTable = pgTable("agent_test_attempt_questions", {
  id: uuid("id").primaryKey(),
  attemptId: uuid("attempt_id").notNull().references(() => agentTestAttemptsTable.id),
  ...questionColumns(),
  answerChoice: integer("answer_choice"),
  answerText: varchar("answer_text", { length: 5000 }),
  awardedMarks: integer("awarded_marks"),
}, (table) => [
  check("agent_test_attempt_questions_awarded_check", sql`${table.awardedMarks} BETWEEN 0 AND ${table.marks}`),
  index("agent_test_attempt_questions_attempt_idx").on(table.attemptId, table.position),
]);

export const agentVideoCallsTable = pgTable("agent_video_calls", {
  id: uuid("id").primaryKey(),
  agentId: uuid("agent_id").notNull().references(() => agentsTable.id),
  url: varchar("url", { length: 500 }).notNull(),
  addedBy: uuid("added_by").references(() => usersTable.id),
  addedAt: at("added_at").notNull().default(sql`clock_timestamp()`),
  doneBy: uuid("done_by").references(() => usersTable.id),
  doneAt: at("done_at"),
  replacedAt: at("replaced_at"),
}, (table) => [
  uniqueIndex("agent_video_calls_open_unique").on(table.agentId).where(sql`${table.doneAt} IS NULL AND ${table.replacedAt} IS NULL`),
  index("agent_video_calls_agent_idx").on(table.agentId, table.addedAt),
]);

export const agentQualificationDecisionsTable = pgTable("agent_qualification_decisions", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  agentId: uuid("agent_id").notNull().references(() => agentsTable.id),
  qualified: boolean("qualified").notNull(),
  decidedBy: uuid("decided_by").references(() => usersTable.id),
  decidedAt: at("decided_at").notNull().default(sql`clock_timestamp()`),
}, (table) => [index("agent_qualification_decisions_agent_idx").on(table.agentId, table.id)]);

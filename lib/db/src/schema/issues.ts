import { sql } from "drizzle-orm";
import { check, index, pgTable, timestamp, uniqueIndex, uuid, varchar } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";

export const issuesTable = pgTable("issues", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: varchar("name", { length: 100 }).notNull(),
  description: varchar("description", { length: 2000 }).notNull(),
  status: varchar("status", { length: 8 }).notNull().default("Active"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex("issues_name_unique").on(sql`lower(btrim(${table.name}))`),
  index("issues_order_idx").on(table.createdAt, table.id),
  check("issues_name_check", sql`length(btrim(${table.name})) > 0 AND ${table.name} = btrim(${table.name})`),
  check("issues_description_check", sql`length(btrim(${table.description})) > 0 AND ${table.description} = btrim(${table.description})`),
  check("issues_status_check", sql`${table.status} IN ('Active', 'Inactive')`),
]);

export const insertIssueSchema = createInsertSchema(issuesTable).omit({ id: true, createdAt: true });
export type InsertIssue = typeof issuesTable.$inferInsert;
export type Issue = typeof issuesTable.$inferSelect;

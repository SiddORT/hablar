import { sql } from "drizzle-orm";
import { check, index, pgTable, timestamp, uniqueIndex, uuid, varchar } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { usersTable } from "./auth";

export const languagesTable = pgTable("languages", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: varchar("name", { length: 100 }).notNull(),
  status: varchar("status", { length: 8 }).notNull().default("Active"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  createdBy: uuid("created_by").references(() => usersTable.id, { onDelete: "set null" }),
  updatedBy: uuid("updated_by").references(() => usersTable.id, { onDelete: "set null" }),
  updatedAt: timestamp("updated_at", { withTimezone: true }),
}, (table) => [
  uniqueIndex("languages_name_unique").on(sql`lower(btrim(${table.name}))`),
  index("languages_order_idx").on(table.createdAt, table.id),
  check("languages_name_check", sql`length(btrim(${table.name})) > 0 AND ${table.name} = btrim(${table.name})`),
  check("languages_status_check", sql`${table.status} IN ('Active', 'Inactive')`),
]);

export const insertLanguageSchema = createInsertSchema(languagesTable).omit({
  id: true, createdAt: true, createdBy: true, updatedBy: true, updatedAt: true,
});
export type InsertLanguage = typeof languagesTable.$inferInsert;
export type Language = typeof languagesTable.$inferSelect;

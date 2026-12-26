import { sql } from "drizzle-orm";
import { check, customType, index, pgTable, smallint, timestamp, uniqueIndex, uuid, varchar } from "drizzle-orm/pg-core";
import { usersTable } from "./auth";

const bytea = customType<{ data: Buffer }>({ dataType: () => "bytea" });

// Personal fields live only inside the encrypted payload; see artifacts/api-server/agents.py.
export const agentsTable = pgTable("agents", {
  id: uuid("id").primaryKey().defaultRandom(),
  payload: bytea("payload").notNull(),
  keyVersion: smallint("key_version").notNull(),
  emailLookupHash: bytea("email_lookup_hash").notNull(),
  mobileLookupHash: bytea("mobile_lookup_hash").notNull(),
  source: varchar("source", { length: 5 }).notNull(),
  status: varchar("status", { length: 8 }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  createdBy: uuid("created_by").references(() => usersTable.id, { onDelete: "set null" }),
  updatedBy: uuid("updated_by").references(() => usersTable.id, { onDelete: "set null" }),
}, (table) => [
  uniqueIndex("agents_email_lookup_hash_unique").on(table.emailLookupHash),
  uniqueIndex("agents_mobile_lookup_hash_unique").on(table.mobileLookupHash),
  index("agents_order_idx").on(table.createdAt, table.id),
  check("agents_source_check", sql`${table.source} IN ('self', 'admin')`),
  check("agents_status_check", sql`${table.status} IN ('Active', 'Inactive')`),
]);

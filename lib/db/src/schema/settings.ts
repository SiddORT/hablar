import { sql } from "drizzle-orm";
import { check, pgTable, smallint, timestamp, varchar } from "drizzle-orm/pg-core";

export const systemSettingsTable = pgTable("system_settings", {
  id: smallint("id").primaryKey().default(1),
  timezone: varchar("timezone", { length: 64 }).notNull().default("Asia/Kolkata"),
  dateFormat: varchar("date_format", { length: 16 }).notNull().default("DD MMM YYYY"),
  timeFormat: varchar("time_format", { length: 3 }).notNull().default("12h"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check("system_settings_single_check", sql`${table.id} = 1`),
  check("system_settings_date_check", sql`${table.dateFormat} IN ('DD MMM YYYY', 'DD/MM/YYYY', 'MM/DD/YYYY', 'YYYY-MM-DD', 'MMM DD, YYYY')`),
  check("system_settings_time_check", sql`${table.timeFormat} IN ('12h', '24h')`),
]);

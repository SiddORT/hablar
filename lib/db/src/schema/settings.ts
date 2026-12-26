import { sql } from "drizzle-orm";
import { boolean, check, customType, integer, pgTable, primaryKey, smallint, text, timestamp, varchar } from "drizzle-orm/pg-core";

const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType: () => "bytea",
});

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

// SMTP and SMS settings. bytea columns are encrypted by the API.
export const smtpSettingsTable = pgTable("smtp_settings", {
  id: smallint("id").primaryKey().default(1),
  host: varchar("host", { length: 253 }).notNull(),
  port: integer("port").notNull(),
  username: bytea("username").notNull(),
  password: bytea("password").notNull(),
  fromAddress: bytea("from_address").notNull(),
  adminAddress: bytea("admin_address"),
  keyVersion: smallint("key_version").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check("smtp_settings_single_check", sql`${table.id} = 1`),
  check("smtp_settings_port_check", sql`${table.port} BETWEEN 1 AND 65535`),
]);

export const smsSettingsTable = pgTable("sms_settings", {
  id: smallint("id").primaryKey().default(1),
  providerName: varchar("provider_name", { length: 100 }).notNull(),
  apiUrl: varchar("api_url", { length: 500 }).notNull(),
  apiKey: bytea("api_key").notNull(),
  apiSecret: bytea("api_secret"),
  senderId: bytea("sender_id").notNull(),
  keyVersion: smallint("key_version").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [check("sms_settings_single_check", sql`${table.id} = 1`)]);

// Superadmin changes to email and SMS templates; a null body means the default wording.
export const messageTemplatesTable = pgTable("message_templates", {
  event: varchar("event", { length: 40 }).notNull(),
  channel: varchar("channel", { length: 8 }).notNull(),
  subject: varchar("subject", { length: 200 }),
  html: text("html"),
  body: text("body"),
  active: boolean("active").notNull().default(true),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ name: "message_templates_pkey", columns: [table.event, table.channel] }),
  check("message_templates_channel_check", sql`${table.channel} IN ('email', 'sms')`),
]);

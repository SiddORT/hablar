import { sql } from "drizzle-orm";
import { bigint, boolean, check, customType, integer, pgTable, primaryKey, smallint, text, timestamp, uniqueIndex, uuid, varchar } from "drizzle-orm/pg-core";
import { usersTable } from "./auth";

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

// Named SMTP and SMS configurations, one default each. bytea columns are encrypted by the API.
export const smtpSettingsTable = pgTable("smtp_settings", {
  id: smallint("id").primaryKey(),
  name: varchar("name", { length: 100 }).notNull().default("Email (SMTP)"),
  host: varchar("host", { length: 253 }).notNull(),
  port: integer("port").notNull(),
  // NULL: TLS on port 465, otherwise STARTTLS.
  security: varchar("security", { length: 8 }),
  username: bytea("username").notNull(),
  password: bytea("password").notNull(),
  senderName: varchar("sender_name", { length: 100 }).notNull().default("HABLAR"),
  fromAddress: bytea("from_address").notNull(),
  adminAddress: bytea("admin_address"),
  // Defaults to true so the one row saved before configurations existed stays in use.
  isDefault: boolean("is_default").notNull().default(true),
  keyVersion: smallint("key_version").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex("smtp_settings_default_unique").on(table.isDefault).where(sql`${table.isDefault}`),
  check("smtp_settings_port_check", sql`${table.port} BETWEEN 1 AND 65535`),
  check("smtp_settings_security_check", sql`${table.security} IN ('starttls', 'tls')`),
]);

export const smsSettingsTable = pgTable("sms_settings", {
  id: smallint("id").primaryKey(),
  name: varchar("name", { length: 100 }).notNull().default("SMS"),
  providerName: varchar("provider_name", { length: 100 }).notNull(),
  apiUrl: varchar("api_url", { length: 500 }).notNull(),
  apiKey: bytea("api_key").notNull(),
  apiSecret: bytea("api_secret"),
  senderId: bytea("sender_id").notNull(),
  isDefault: boolean("is_default").notNull().default(true),
  keyVersion: smallint("key_version").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex("sms_settings_default_unique").on(table.isDefault).where(sql`${table.isDefault}`),
]);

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

// HABLAR coins for a new caller. Recorded only: nothing grants coins yet.
export const signupCreditTable = pgTable("signup_credit", {
  id: smallint("id").primaryKey().default(1),
  coins: integer("coins").notNull().default(0),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check("signup_credit_single_check", sql`${table.id} = 1`),
  check("signup_credit_coins_check", sql`${table.coins} BETWEEN 0 AND 1000000`),
]);

// Append-only; the triggers that enforce this are in the tracked SQL migration.
export const signupCreditHistoryTable = pgTable("signup_credit_history", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  previousValue: integer("previous_value").notNull(),
  newValue: integer("new_value").notNull(),
  changedBy: uuid("changed_by").notNull().references(() => usersTable.id),
  changedAt: timestamp("changed_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, (table) => [
  check("signup_credit_history_values_check", sql`${table.previousValue} BETWEEN 0 AND 1000000 AND ${table.newValue} BETWEEN 0 AND 1000000 AND ${table.previousValue} <> ${table.newValue}`),
]);

// Talk time per HABLAR coin: a number and its unit; null until first saved. Recorded only: nothing uses it yet.
export const talkTimeRateTable = pgTable("talk_time_rate", {
  id: smallint("id").primaryKey().default(1),
  // The column is still called "minutes"; it holds the number in `unit`.
  value: integer("minutes"),
  unit: varchar("unit", { length: 7 }).notNull().default("minutes"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check("talk_time_rate_single_check", sql`${table.id} = 1`),
  check("talk_time_rate_value_unit_check", sql`${table.unit} IN ('seconds', 'minutes') AND ${table.value} BETWEEN 1 AND CASE ${table.unit} WHEN 'seconds' THEN 86400 ELSE 1440 END`),
]);

// Append-only; the triggers that enforce this are in the tracked SQL migration.
export const talkTimeRateHistoryTable = pgTable("talk_time_rate_history", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  previousValue: integer("previous_value"),
  // Means nothing where previousValue is null.
  previousUnit: varchar("previous_unit", { length: 7 }).default("minutes"),
  newValue: integer("new_value").notNull(),
  newUnit: varchar("new_unit", { length: 7 }).notNull().default("minutes"),
  changedBy: uuid("changed_by").notNull().references(() => usersTable.id),
  changedAt: timestamp("changed_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, (table) => [
  check("talk_time_rate_history_value_unit_check", sql`${table.newUnit} IN ('seconds', 'minutes') AND ${table.newValue} BETWEEN 1 AND CASE ${table.newUnit} WHEN 'seconds' THEN 86400 ELSE 1440 END AND (${table.previousValue} IS NULL OR (${table.previousUnit} IS NOT NULL AND ${table.previousUnit} IN ('seconds', 'minutes') AND ${table.previousValue} BETWEEN 1 AND CASE ${table.previousUnit} WHEN 'seconds' THEN 86400 ELSE 1440 END AND (${table.previousValue} <> ${table.newValue} OR ${table.previousUnit} <> ${table.newUnit})))`),
]);

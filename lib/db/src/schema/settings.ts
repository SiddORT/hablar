import { sql } from "drizzle-orm";
import { bigint, boolean, check, customType, index, integer, jsonb, pgTable, primaryKey, smallint, text, timestamp, uniqueIndex, uuid, varchar } from "drizzle-orm/pg-core";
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

// HABLAR coins credited to a new caller's wallet on registration.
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

// How long new signup coins last (`days` holds the number in `unit`); no row or null means they do not expire.
export const signupCoinValidityTable = pgTable("signup_coin_validity", {
  id: smallint("id").primaryKey().default(1),
  days: integer("days"),
  unit: varchar("unit", { length: 6 }).notNull().default("days"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check("signup_coin_validity_single_check", sql`${table.id} = 1`),
  check("signup_coin_validity_value_unit_check", sql`${table.unit} IN ('days', 'months') AND ${table.days} BETWEEN 1 AND CASE ${table.unit} WHEN 'days' THEN 3650 ELSE 120 END`),
]);

// Append-only; the triggers that enforce this are in the tracked SQL migration.
export const signupCoinValidityHistoryTable = pgTable("signup_coin_validity_history", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  previousValue: integer("previous_value"),
  previousUnit: varchar("previous_unit", { length: 6 }).notNull().default("days"),
  newValue: integer("new_value"),
  newUnit: varchar("new_unit", { length: 6 }).notNull().default("days"),
  changedBy: uuid("changed_by").notNull().references(() => usersTable.id),
  changedAt: timestamp("changed_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, (table) => [
  check("signup_coin_validity_history_value_unit_check", sql`${table.previousUnit} IN ('days', 'months') AND ${table.newUnit} IN ('days', 'months') AND ${table.previousValue} BETWEEN 1 AND CASE ${table.previousUnit} WHEN 'days' THEN 3650 ELSE 120 END AND ${table.newValue} BETWEEN 1 AND CASE ${table.newUnit} WHEN 'days' THEN 3650 ELSE 120 END`),
  check("signup_coin_validity_history_changed_check", sql`${table.previousValue} IS DISTINCT FROM ${table.newValue} OR (${table.newValue} IS NOT NULL AND ${table.previousUnit} <> ${table.newUnit})`),
]);

// Prepaid coin plans. Never deleted (trigger in the SQL migration).
export const coinPlansTable = pgTable("coin_plans", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: varchar("name", { length: 100 }).notNull(),
  priceRupees: integer("price_rupees").notNull(),
  coins: integer("coins").notNull(),
  bonusCoins: integer("bonus_coins").notNull().default(0),
  validityDays: integer("validity_days").notNull(),
  displayOrder: integer("display_order").notNull(),
  status: varchar("status", { length: 8 }).notNull().default("Active"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  createdBy: uuid("created_by").references(() => usersTable.id, { onDelete: "set null" }),
  updatedBy: uuid("updated_by").references(() => usersTable.id, { onDelete: "set null" }),
  updatedAt: timestamp("updated_at", { withTimezone: true }),
}, (table) => [
  uniqueIndex("coin_plans_name_unique").on(sql`lower(btrim(${table.name}))`),
  check("coin_plans_name_check", sql`length(btrim(${table.name})) > 0 AND ${table.name} = btrim(${table.name})`),
  check("coin_plans_price_check", sql`${table.priceRupees} BETWEEN 1 AND 1000000`),
  check("coin_plans_coins_check", sql`${table.coins} BETWEEN 1 AND 1000000`),
  check("coin_plans_bonus_check", sql`${table.bonusCoins} BETWEEN 0 AND 1000000`),
  check("coin_plans_validity_check", sql`${table.validityDays} BETWEEN 1 AND 3650`),
  check("coin_plans_order_check", sql`${table.displayOrder} BETWEEN 0 AND 10000`),
  check("coin_plans_status_check", sql`${table.status} IN ('Active', 'Inactive')`),
]);

export const coinPlanHistoryTable = pgTable("coin_plan_history", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  planId: uuid("plan_id").notNull().references(() => coinPlansTable.id),
  action: varchar("action", { length: 16 }).notNull(),
  changes: jsonb("changes").notNull(),
  changedBy: uuid("changed_by").notNull().references(() => usersTable.id),
  changedAt: timestamp("changed_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, (table) => [
  index("coin_plan_history_plan_idx").on(table.planId, table.id),
  check("coin_plan_history_action_check", sql`${table.action} IN ('created', 'updated', 'activated', 'deactivated')`),
]);

// The HABLAR coin design shown everywhere; no row means the original gold coin.
export const coinDesignTable = pgTable("coin_design", {
  id: smallint("id").primaryKey().default(1),
  design: varchar("design", { length: 16 }).notNull().default("gold"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check("coin_design_single_check", sql`${table.id} = 1`),
  check("coin_design_value_check", sql`${table.design} IN ('gold', 'rainbow-ring', 'petals', 'glass', 'rainbow-arrow')`),
]);

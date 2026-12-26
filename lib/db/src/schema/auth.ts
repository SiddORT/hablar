import { sql } from "drizzle-orm";
import { check, customType, foreignKey, index, pgTable, smallint, timestamp, uuid } from "drizzle-orm/pg-core";
import { agentsTable } from "./agents";

const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType: () => "bytea",
});
// Every encrypted value has its own column; an empty value stays NULL.
const keyVersion = () => smallint("key_version").notNull();
export const rolesTable = pgTable("roles", {
  id: uuid("id").primaryKey(),
  lookupHash: bytea("lookup_hash").notNull().unique(),
  label: bytea("label"),
  createdAt: bytea("created_at"),
  keyVersion: keyVersion(),
});
export const usersTable = pgTable("users", {
  id: uuid("id").primaryKey(),
  roleId: uuid("role_id").notNull().references(() => rolesTable.id),
  emailLookupHash: bytea("email_lookup_hash").notNull().unique(),
  email: bytea("email"),
  name: bytea("name"),
  displayName: bytea("display_name"),
  enabled: bytea("enabled"),
  createdAt: bytea("created_at"),
  passwordAlgorithm: bytea("password_algorithm"),
  passwordSalt: bytea("password_salt"),
  passwordDigest: bytea("password_digest"),
  keyVersion: keyVersion(),
});
export const authSessionsTable = pgTable("auth_sessions", {
  id: uuid("id").primaryKey(),
  // A session belongs to a user or to an agent, never both.
  userId: uuid("user_id").references(() => usersTable.id),
  agentId: uuid("agent_id").references(() => agentsTable.id),
  tokenHash: bytea("token_hash").unique(),
  startTime: bytea("start_time"),
  lastActivity: bytea("last_activity"),
  idleDeadline: bytea("idle_deadline"),
  absoluteDeadline: bytea("absolute_deadline"),
  stopTime: bytea("stop_time"),
  stopReason: bytea("stop_reason"),
  processedAt: bytea("processed_at"),
  loginEventId: bytea("login_event_id"),
  logoutEventId: bytea("logout_event_id"),
  pendingLogoutEvent: bytea("pending_logout_event"),
  pendingLogoutTimestamp: bytea("pending_logout_timestamp"),
  pendingLogoutIp: bytea("pending_logout_ip"),
  pendingLogoutUserAgent: bytea("pending_logout_user_agent"),
  keyVersion: keyVersion(),
}, (table) => [
  index("auth_sessions_user_idx").on(table.userId),
  index("auth_sessions_agent_idx").on(table.agentId),
  check("auth_sessions_owner_check", sql`num_nonnulls(${table.userId}, ${table.agentId}) = 1`),
]);
export const authAuditTable = pgTable("auth_audit", {
  id: uuid("id").primaryKey(),
  userId: uuid("user_id").references(() => usersTable.id),
  agentId: uuid("agent_id").references(() => agentsTable.id),
  sessionId: uuid("session_id").notNull().references(() => authSessionsTable.id),
  event: bytea("event"),
  occurredAt: bytea("occurred_at"),
  ip: bytea("ip"),
  userAgent: bytea("user_agent"),
  keyVersion: keyVersion(),
}, (table) => [
  index("auth_audit_session_idx").on(table.sessionId),
  check("auth_audit_owner_check", sql`num_nonnulls(${table.userId}, ${table.agentId}) = 1`),
]);
// One row per file handed out; append-only.
export const downloadLogsTable = pgTable("download_logs", {
  id: uuid("id").primaryKey(),
  userId: uuid("user_id").references(() => usersTable.id),
  agentId: uuid("agent_id").references(() => agentsTable.id),
  downloadedAt: timestamp("downloaded_at", { withTimezone: true }).notNull(),
  fileName: bytea("file_name"),
  fileType: bytea("file_type"),
  source: bytea("source"),
  recordCount: bytea("record_count"),
  startDate: bytea("start_date"),
  endDate: bytea("end_date"),
  dateRangeRecorded: bytea("date_range_recorded"),
  ip: bytea("ip"),
  userAgent: bytea("user_agent"),
  keyVersion: keyVersion(),
}, (table) => [
  index("download_logs_downloaded_at_idx").on(table.downloadedAt, table.id),
  check("download_logs_owner_check", sql`num_nonnulls(${table.userId}, ${table.agentId}) = 1`),
]);
export const authThrottlesTable = pgTable("auth_throttles", {
  lookupHash: bytea("lookup_hash").primaryKey(),
  keyVersion: keyVersion(),
});
// One encrypted row per recent sign-in attempt.
export const authThrottleAttemptsTable = pgTable("auth_throttle_attempts", {
  id: uuid("id").primaryKey(),
  throttleLookupHash: bytea("throttle_lookup_hash").notNull(),
  attemptedAt: bytea("attempted_at"),
  keyVersion: keyVersion(),
}, (table) => [
  foreignKey({
    name: "auth_throttle_attempts_throttle_lookup_hash_fkey",
    columns: [table.throttleLookupHash],
    foreignColumns: [authThrottlesTable.lookupHash],
  }).onDelete("cascade"),
  index("auth_throttle_attempts_throttle_idx").on(table.throttleLookupHash),
]);

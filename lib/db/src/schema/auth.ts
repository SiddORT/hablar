import { customType, foreignKey, index, pgTable, smallint, uuid } from "drizzle-orm/pg-core";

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
  userId: uuid("user_id").notNull().references(() => usersTable.id),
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
}, (table) => [index("auth_sessions_user_idx").on(table.userId)]);
export const authAuditTable = pgTable("auth_audit", {
  id: uuid("id").primaryKey(),
  userId: uuid("user_id").notNull().references(() => usersTable.id),
  sessionId: uuid("session_id").notNull().references(() => authSessionsTable.id),
  event: bytea("event"),
  occurredAt: bytea("occurred_at"),
  ip: bytea("ip"),
  userAgent: bytea("user_agent"),
  keyVersion: keyVersion(),
}, (table) => [index("auth_audit_session_idx").on(table.sessionId)]);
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

import { customType, index, pgTable, smallint, uuid } from "drizzle-orm/pg-core";

const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType: () => "bytea",
});
const encrypted = () => ({
  payload: bytea("payload").notNull(),
  keyVersion: smallint("key_version").notNull(),
});
export const rolesTable = pgTable("roles", {
  id: uuid("id").primaryKey(),
  lookupHash: bytea("lookup_hash").notNull().unique(),
  ...encrypted(),
});
export const usersTable = pgTable("users", {
  id: uuid("id").primaryKey(),
  roleId: uuid("role_id").notNull().references(() => rolesTable.id),
  emailLookupHash: bytea("email_lookup_hash").notNull().unique(),
  ...encrypted(),
});
export const authSessionsTable = pgTable("auth_sessions", {
  id: uuid("id").primaryKey(),
  userId: uuid("user_id").notNull().references(() => usersTable.id),
  tokenHash: bytea("token_hash").unique(),
  ...encrypted(),
}, (table) => [index("auth_sessions_user_idx").on(table.userId)]);
export const authAuditTable = pgTable("auth_audit", {
  id: uuid("id").primaryKey(),
  userId: uuid("user_id").notNull().references(() => usersTable.id),
  sessionId: uuid("session_id").notNull().references(() => authSessionsTable.id),
  ...encrypted(),
}, (table) => [index("auth_audit_session_idx").on(table.sessionId)]);
export const authThrottlesTable = pgTable("auth_throttles", {
  lookupHash: bytea("lookup_hash").primaryKey(),
  ...encrypted(),
});

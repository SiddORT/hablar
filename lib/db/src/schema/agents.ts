import { sql } from "drizzle-orm";
import { check, customType, index, pgTable, smallint, timestamp, uniqueIndex, uuid, varchar } from "drizzle-orm/pg-core";
import { usersTable } from "./auth";

const bytea = customType<{ data: Buffer }>({ dataType: () => "bytea" });

// Each personal field is encrypted in its own column; see artifacts/api-server/auth_crypto.py.
export const agentsTable = pgTable("agents", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: bytea("name"),
  dateOfBirth: bytea("date_of_birth"),
  pincode: bytea("pincode"),
  city: bytea("city"),
  state: bytea("state"),
  country: bytea("country"),
  addressLine1: bytea("address_line1"),
  addressLine2: bytea("address_line2"),
  email: bytea("email"),
  mobileCountry: bytea("mobile_country"),
  mobile: bytea("mobile"),
  about: bytea("about"),
  keyVersion: smallint("key_version").notNull(),
  emailLookupHash: bytea("email_lookup_hash").notNull(),
  mobileLookupHash: bytea("mobile_lookup_hash").notNull(),
  source: varchar("source", { length: 5 }).notNull(),
  status: varchar("status", { length: 8 }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  createdBy: uuid("created_by").references(() => usersTable.id, { onDelete: "set null" }),
  updatedBy: uuid("updated_by").references(() => usersTable.id, { onDelete: "set null" }),
  // Set only by public self-registration.
  consentAt: timestamp("consent_at", { withTimezone: true }),
  privacyNoticeVersion: varchar("privacy_notice_version", { length: 40 }),
}, (table) => [
  uniqueIndex("agents_email_lookup_hash_unique").on(table.emailLookupHash),
  uniqueIndex("agents_mobile_lookup_hash_unique").on(table.mobileLookupHash),
  index("agents_order_idx").on(table.createdAt, table.id),
  check("agents_source_check", sql`${table.source} IN ('self', 'admin')`),
  check("agents_status_check", sql`${table.status} IN ('Active', 'Inactive')`),
]);

// Agent sign-in. id is the agent's id; bytea values are made by the API.
export const agentCredentialsTable = pgTable("agent_credentials", {
  id: uuid("id").primaryKey().references(() => agentsTable.id, { onDelete: "cascade" }),
  passwordAlgorithm: bytea("password_algorithm"),
  passwordSalt: bytea("password_salt"),
  passwordDigest: bytea("password_digest"),
  firstSetAt: bytea("first_set_at"),
  keyVersion: smallint("key_version").notNull(),
});
export const agentInvitationsTable = pgTable("agent_invitations", {
  id: uuid("id").primaryKey().references(() => agentsTable.id, { onDelete: "cascade" }),
  tokenHash: bytea("token_hash").unique(),
  sentAt: bytea("sent_at"),
  expiresAt: bytea("expires_at"),
  keyVersion: smallint("key_version").notNull(),
});

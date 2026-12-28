import { sql } from "drizzle-orm";
import { boolean, check, customType, index, pgTable, primaryKey, smallint, timestamp, uniqueIndex, uuid, varchar } from "drizzle-orm/pg-core";
import { usersTable } from "./auth";
import { issuesTable } from "./issues";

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
  updatedByAgent: boolean("updated_by_agent").notNull().default(false),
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

// One-time sign-in codes and resend limits. Keyed digests only.
export const agentSignInCodesTable = pgTable("agent_sign_in_codes", {
  lookupHash: bytea("lookup_hash").primaryKey(),
  agentId: uuid("agent_id").references(() => agentsTable.id, { onDelete: "cascade" }),
  codeDigest: bytea("code_digest"),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  attempts: smallint("attempts").notNull().default(0),
  sentAt: timestamp("sent_at", { withTimezone: true }),
  windowStartedAt: timestamp("window_started_at", { withTimezone: true }).notNull(),
  sends: smallint("sends").notNull(),
}, (table) => [
  index("agent_sign_in_codes_agent_idx").on(table.agentId),
]);

// Email and mobile change codes and their limits. Keyed digests only.
export const agentProfileCodesTable = pgTable("agent_profile_codes", {
  emailLookupHash: bytea("email_lookup_hash").primaryKey(),
  codeDigest: bytea("code_digest"),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  attempts: smallint("attempts").notNull().default(0),
  sentAt: timestamp("sent_at", { withTimezone: true }),
  windowStartedAt: timestamp("window_started_at", { withTimezone: true }).notNull(),
  sends: smallint("sends").notNull(),
});

// The issues each agent wants to take calls for.
export const agentIssuesTable = pgTable("agent_issues", {
  agentId: uuid("agent_id").notNull().references(() => agentsTable.id, { onDelete: "cascade" }),
  issueId: uuid("issue_id").notNull().references(() => issuesTable.id, { onDelete: "cascade" }),
}, (table) => [
  primaryKey({ columns: [table.agentId, table.issueId] }),
  index("agent_issues_issue_idx").on(table.issueId),
]);

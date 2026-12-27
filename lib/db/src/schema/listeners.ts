import { sql } from "drizzle-orm";
import { type AnyPgColumn, bigint, check, customType, index, integer, pgTable, smallint, timestamp, uniqueIndex, uuid, varchar } from "drizzle-orm/pg-core";

const bytea = customType<{ data: Buffer }>({ dataType: () => "bytea" });

// Each personal field is encrypted in its own column; see artifacts/api-server/auth_crypto.py.
export const listenersTable = pgTable("listeners", {
  id: uuid("id").primaryKey().defaultRandom(),
  firstName: bytea("first_name"),
  lastName: bytea("last_name"),
  email: bytea("email"),
  mobileCountry: bytea("mobile_country"),
  mobile: bytea("mobile"),
  gender: bytea("gender"),
  dateOfBirth: bytea("date_of_birth"),
  // No foreign key: the preference outlives a deleted language, under the name it had.
  languageId: bytea("language_id"),
  languageName: bytea("language_name"),
  keyVersion: smallint("key_version").notNull(),
  emailLookupHash: bytea("email_lookup_hash").notNull(),
  mobileLookupHash: bytea("mobile_lookup_hash"),
  consentAt: timestamp("consent_at", { withTimezone: true }).notNull(),
  privacyNoticeVersion: varchar("privacy_notice_version", { length: 40 }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex("listeners_email_lookup_hash_unique").on(table.emailLookupHash),
  uniqueIndex("listeners_mobile_lookup_hash_unique").on(table.mobileLookupHash),
  index("listeners_order_idx").on(table.createdAt, table.id),
]);

// One emailed code per address. Keyed digests only, no registration details.
export const listenerVerificationsTable = pgTable("listener_verifications", {
  emailLookupHash: bytea("email_lookup_hash").primaryKey(),
  codeDigest: bytea("code_digest"),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  attempts: smallint("attempts").notNull().default(0),
  sentAt: timestamp("sent_at", { withTimezone: true }),
  windowStartedAt: timestamp("window_started_at", { withTimezone: true }).notNull(),
  sends: smallint("sends").notNull(),
});

// One HABLAR coin wallet per caller.
export const callerWalletsTable = pgTable("caller_wallets", {
  listenerId: uuid("listener_id").primaryKey().references(() => listenersTable.id),
  balance: integer("balance").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check("caller_wallets_balance_check", sql`${table.balance} >= 0`),
]);

// Wallet history: credits and expiries. Append-only; the triggers that enforce this are in the tracked SQL migration.
export const callerWalletCreditsTable = pgTable("caller_wallet_credits", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  listenerId: uuid("listener_id").notNull().references(() => callerWalletsTable.listenerId),
  kind: varchar("kind", { length: 16 }).notNull(),
  coins: integer("coins").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  // Set only on an expiry entry: the credit whose coins expired.
  batchId: bigint("batch_id", { mode: "number" }).references((): AnyPgColumn => callerWalletCreditsTable.id),
}, (table) => [
  uniqueIndex("caller_wallet_credits_one_expiry_unique").on(table.batchId).where(sql`${table.kind} = 'expiry'`),
  check("caller_wallet_credits_batch_check", sql`(${table.kind} = 'expiry') = (${table.batchId} IS NOT NULL)`),
  uniqueIndex("caller_wallet_credits_one_signup_unique").on(table.listenerId).where(sql`${table.kind} = 'signup'`),
  check("caller_wallet_credits_kind_check", sql`${table.kind} IN ('signup', 'expiry')`),
  check("caller_wallet_credits_coins_check", sql`${table.coins} >= 0`),
]);

// What is left of each credit. Expiry is fixed when granted (trigger in the SQL migration).
export const callerCoinBatchesTable = pgTable("caller_coin_batches", {
  creditId: bigint("credit_id", { mode: "number" }).primaryKey().references(() => callerWalletCreditsTable.id),
  listenerId: uuid("listener_id").notNull().references(() => callerWalletsTable.listenerId),
  remaining: integer("remaining").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
}, (table) => [
  index("caller_coin_batches_open_idx").on(table.listenerId, table.expiresAt).where(sql`${table.remaining} > 0`),
  check("caller_coin_batches_remaining_check", sql`${table.remaining} >= 0`),
]);

// Emailed codes for agent registration and caller sign-in, shaped like listener_verifications.
const emailCodeColumns = () => ({
  emailLookupHash: bytea("email_lookup_hash").primaryKey(),
  codeDigest: bytea("code_digest"),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  attempts: smallint("attempts").notNull().default(0),
  sentAt: timestamp("sent_at", { withTimezone: true }),
  windowStartedAt: timestamp("window_started_at", { withTimezone: true }).notNull(),
  sends: smallint("sends").notNull(),
});
export const agentVerificationsTable = pgTable("agent_verifications", emailCodeColumns());
export const callerSignInCodesTable = pgTable("caller_sign_in_codes", emailCodeColumns());

// Caller sign-in. id is the caller's id; bytea values are made by the API.
export const callerCredentialsTable = pgTable("caller_credentials", {
  id: uuid("id").primaryKey().references(() => listenersTable.id, { onDelete: "cascade" }),
  passwordAlgorithm: bytea("password_algorithm"),
  passwordSalt: bytea("password_salt"),
  passwordDigest: bytea("password_digest"),
  keyVersion: smallint("key_version").notNull(),
});
export const callerSessionsTable = pgTable("caller_sessions", {
  tokenHash: bytea("token_hash").primaryKey(),
  listenerId: uuid("listener_id").notNull().references(() => listenersTable.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  idleExpiresAt: timestamp("idle_expires_at", { withTimezone: true }).notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
}, (table) => [
  index("caller_sessions_listener_idx").on(table.listenerId),
]);

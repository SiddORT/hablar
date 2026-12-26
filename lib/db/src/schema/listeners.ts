import { customType, index, pgTable, smallint, timestamp, uniqueIndex, uuid, varchar } from "drizzle-orm/pg-core";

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

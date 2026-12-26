import { execFileSync } from "child_process";
import { defineConfig } from "drizzle-kit";
import path from "path";

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL, ensure the database is provisioned");
}

// A push would drop the old encrypted documents, so refuse until they are converted.
execFileSync(
  "uv",
  ["run", "--locked", "python", path.join(__dirname, "../../artifacts/api-server/migrate.py"), "guard"],
  { stdio: "inherit" },
);

export default defineConfig({
  schema: path.join(__dirname, "./src/schema/index.ts"),
  dialect: "postgresql",
  dbCredentials: {
    url: process.env.DATABASE_URL,
  },
});

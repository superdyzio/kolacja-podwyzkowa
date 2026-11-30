// Vitest setup (own-postgres): after each test file, end the postgres.js pool the file opened through localDb() (if
// it opened one), so no connection outlives its file. Unit tests never open one; this only imports the client factory.
import { afterAll } from "vitest";
import { closeLocalDb } from "../integration/local-pg";

afterAll(async () => {
  await closeLocalDb();
});

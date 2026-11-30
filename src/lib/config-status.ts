import { DATABASE_URL } from "astro:env/server";
import type { Locale } from "@/lib/i18n";

export interface ConfigStatus {
  name: string;
  configured: boolean;
  message: Record<Locale, string>;
}

export const configStatuses: ConfigStatus[] = [
  {
    name: "PostgreSQL",
    configured: Boolean(DATABASE_URL),
    message: {
      pl: "Baza danych nie jest skonfigurowana — ustaw DATABASE_URL (lokalnie: npm run db:up, potem npm run db:setup).",
      en: "The database is not configured — set DATABASE_URL (locally: npm run db:up, then npm run db:setup).",
    },
  },
];

export const missingConfigs = configStatuses.filter((s) => !s.configured);

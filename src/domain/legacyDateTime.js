import { z } from "zod";

const utcDateTime = z.iso.datetime();
const secondsAndUtc = /T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const legacyOffset = /[+-]\d{2}:?\d{2}$/;

/**
 * Keep the persisted Zod 3 datetime contract while using Zod 4 for calendar/time
 * validation. Zod 4 permits minute-only timestamps by default and narrows the
 * offset syntax; existing backups may contain compact or unbounded offsets.
 * Validate the original calendar/time with a UTC suffix, but preserve the input
 * string byte-for-byte and do not reinterpret old offsets or rewrite stored data.
 * Tightening the historical offset contract needs a separate data migration.
 *
 * @param {{ offset?: boolean }} [options]
 */
export function legacyDateTimeSchema({ offset = false } = {}) {
  return z.string().refine(
    (value) => {
      const utc = offset ? value.replace(legacyOffset, "Z") : value;
      return secondsAndUtc.test(utc) && utcDateTime.safeParse(utc).success;
    },
    { message: "Invalid datetime" },
  );
}

import { describe, expect, it } from "vitest";
import { legacyDateTimeSchema } from "../src/domain/legacyDateTime.js";
import {
  browserApplicationExportSchema,
  browserApplicationLifecycleEventSchema,
  browserApplicationSchema,
  browserApplicationV1ExportSchema,
} from "../src/domain/browserApplication.js";
import {
  opportunityEventSchema,
  opportunitySchema,
} from "../src/domain/opportunity.js";
import { auditEntrySchema } from "../src/services/audit.js";

const utc = "2026-01-02T03:04:05.000Z";
const application = {
  id: "synthetic-application",
  company: "Synthetic Co",
  role: "Engineer",
  status: "applied",
  origin: "application_submitted",
  createdAt: utc,
  updatedAt: utc,
};
const event = {
  eventUid: "synthetic-event",
  opportunityUid: "synthetic-opportunity",
  type: "note_added",
  occurredAt: utc,
};
const audit = {
  eventUid: event.eventUid,
  action: "note_added",
  occurredAt: utc,
  createdAt: utc,
};

// Outcomes captured against the original locked Zod 3.23.8 schema. In particular,
// compact and out-of-range offset syntax is historically accepted in backups;
// preserving that grammar here does not normalize or interpret those offsets.
const datetimeCases = [
  ["2026-01-02T03:04:05Z", true, true],
  ["2026-01-02T03:04:05.123456Z", true, true],
  ["2026-01-02T03:04:05+02:00", false, true],
  ["2026-01-02T03:04:05+0200", false, true],
  ["2026-01-02T03:04:05-0430", false, true],
  ["2026-01-02T03:04:05+29:99", false, true],
  ["2026-01-02T03:04:05+02", false, false],
  ["2026-01-02T03:04Z", false, false],
  ["2026-01-02T03:04:05z", false, false],
  ["2026-01-02T03:04:05", false, false],
  ["2024-02-29T03:04:05Z", true, true],
  ["2025-02-29T03:04:05Z", false, false],
  ["2026-02-30T03:04:05Z", false, false],
  ["2026-01-02T24:04:05Z", false, false],
  ["2026-01-02T03:60:05Z", false, false],
  ["2026-01-02T03:04:60Z", false, false],
  ["0000-02-29T00:00:00Z", true, true],
  ["1900-02-29T00:00:00Z", false, false],
  ["2026-01-02", false, false],
  ["", false, false],
  [null, false, false],
  [123, false, false],
];

describe("Zod 4 persisted data compatibility", () => {
  it.each(datetimeCases)(
    "retains the old datetime contract for %j",
    (input, utcAccepted, offsetAccepted) => {
      const utcResult = legacyDateTimeSchema().safeParse(input);
      const offsetResult = legacyDateTimeSchema({ offset: true }).safeParse(
        input,
      );
      expect(utcResult.success).toBe(utcAccepted);
      expect(offsetResult.success).toBe(offsetAccepted);
      if (utcResult.success) expect(utcResult.data).toBe(input);
      if (offsetResult.success) expect(offsetResult.data).toBe(input);
      const appResult = browserApplicationSchema.safeParse({
        ...application,
        createdAt: input,
      });
      expect(appResult.success).toBe(offsetAccepted);
      if (appResult.success) expect(appResult.data.createdAt).toBe(input);
      expect(
        opportunityEventSchema.safeParse({ ...event, occurredAt: input })
          .success,
      ).toBe(utcAccepted);
      expect(
        auditEntrySchema.safeParse({ ...audit, createdAt: input }).success,
      ).toBe(utcAccepted);
    },
  );

  it("preserves compact offset strings and defaults in version 1 and version 2 backups", () => {
    const compactOffset = "2026-01-02T03:04:05+0200";
    const v1Application = { ...application };
    delete v1Application.origin;
    const v1 = browserApplicationV1ExportSchema.parse({
      schemaVersion: 1,
      exportedAt: compactOffset,
      applications: [{ ...v1Application, createdAt: compactOffset }],
      lifecycleEvents: [
        {
          id: "synthetic-old-event",
          applicationId: application.id,
          status: "applied",
          occurredAt: "2026-01-02",
          source: "manual",
          createdAt: compactOffset,
          legacyMetadata: { version: 1 },
        },
      ],
      settings: {
        id: "local",
        schemaVersion: 1,
        createdAt: utc,
        updatedAt: utc,
      },
    });
    expect(v1.exportedAt).toBe(compactOffset);
    expect(v1.applications[0].createdAt).toBe(compactOffset);
    expect(v1.lifecycleEvents[0].legacyMetadata).toEqual({ version: 1 });
    expect(v1.contacts).toEqual([]);
    expect(v1.settings.defaultExportFormat).toBe("json");
    const v2 = browserApplicationExportSchema.parse({
      schemaVersion: 2,
      exportedAt: compactOffset,
      applications: [{ ...application, createdAt: compactOffset }],
      settings: {
        id: "local",
        schemaVersion: 2,
        createdAt: utc,
        updatedAt: utc,
      },
    });
    expect(v2.exportedAt).toBe(compactOffset);
    expect(v2.applications[0].createdAt).toBe(compactOffset);
    expect(v2.lifecycleEvents).toEqual([]);
    expect(v2.settings.defaultExportFormat).toBe("json");
  });

  it("retains lifecycle timestamp precision and validation field paths", () => {
    const lifecycle = {
      id: "synthetic-lifecycle",
      applicationId: application.id,
      status: "applied",
      source: "manual",
      eventType: "application_submitted",
      occurredAt: "2026-01-02",
      occurredAtPrecision: "date",
      inferred: false,
      createdAt: utc,
    };
    expect(
      browserApplicationLifecycleEventSchema.parse(lifecycle).occurredAt,
    ).toBe("2026-01-02");
    const invalid = browserApplicationLifecycleEventSchema.safeParse({
      ...lifecycle,
      occurredAtPrecision: "instant",
    });
    expect(invalid.success).toBe(false);
    expect(invalid.error.flatten().fieldErrors.occurredAt).toEqual(
      expect.any(Array),
    );
    const opportunity = {
      uid: event.opportunityUid,
      company: "Synthetic Co",
      lifecycleState: "recruiter_outreach",
      firstSeenAt: utc,
      lastEventAt: utc,
    };
    expect(opportunitySchema.parse(opportunity)).toEqual(opportunity);
    expect(
      opportunitySchema.safeParse({
        ...opportunity,
        lastEventAt: "2026-01-02T03:04Z",
      }).success,
    ).toBe(false);
  });

  it("retains arbitrary JSON record payloads and rejects non-record values", () => {
    const payload = {
      count: 3,
      flag: false,
      nullable: null,
      list: [1, "x", null],
      nested: { value: true },
    };
    for (const [schema, fixture] of [
      [opportunityEventSchema, event],
      [auditEntrySchema, audit],
    ]) {
      expect(schema.parse({ ...fixture, payload }).payload).toEqual(payload);
      expect(schema.parse(fixture).payload).toBeUndefined();
      expect(schema.parse({ ...fixture, payload: {} }).payload).toEqual({});
      for (const invalid of [[1, 2], 5, null]) {
        const parsed = schema.safeParse({ ...fixture, payload: invalid });
        expect(parsed.success).toBe(false);
        expect(parsed.error.flatten().fieldErrors.payload).toEqual(
          expect.any(Array),
        );
      }
    }
  });
});

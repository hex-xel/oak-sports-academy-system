/** Allowlisted, read-only enrolled Student summary. Missing records are represented by null. */
export type AdminStudentSummary = Readonly<{
  studentId: string;
  registrationId: string;
  name: string;
  studentType: "NEW_WHITE_BELT" | "EXPERIENCED";
  belt: "Yellow Belt" | null;
  promotedAt: string | null;
  package: {
    offerCode: string;
    remainingSessions: number;
    status: "active" | "expired" | "not-started";
  } | null;
}>;

/** Keyset page from the Admin directory. A null cursor indicates the final page. */
export type AdminStudentPage = Readonly<{ items: AdminStudentSummary[]; nextCursor: string | null }>;

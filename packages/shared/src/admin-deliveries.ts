/** Private Admin delivery metadata for a recorded notification. */
export type AdminDeliveryRow = Readonly<{
  id: string;
  sourceId: string;
  kind: "TRIAL" | "RESULT" | "PAYMENT" | "ENROLLMENT_REMINDER";
  state: "PENDING" | "SENT" | "FAILED";
  createdAt: string;
}>;

/** A bounded history page and the cursor for older records. */
export type AdminDeliveryPage = Readonly<{ items: AdminDeliveryRow[]; nextCursor: string | null }>;

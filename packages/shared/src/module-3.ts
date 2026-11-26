/** Student-visible outcome of one completed Module 3 evaluation. */
export type Module3Result = "Passed" | "Failed";

/** Admin request to append an evaluated attempt against the current version. */
export type RecordModule3Evaluation = Readonly<{
  operationId: string;
  expectedVersion: number;
  result: Module3Result;
  confirmed: true;
}>;

/** Explicit promotion against the current passing evaluation. */
export type ConfirmYellowBeltPromotion = Readonly<{
  operationId: string;
  expectedVersion: number;
  evaluationId: string;
  confirmed: true;
}>;

/** Student-visible attempt, ordered by the database-assigned attempt number. */
export type Module3Attempt = Readonly<{
  id: string;
  attempt: number;
  result: Module3Result;
  recordedAt: string;
}>;

/** Authoritative promotion entry tied to the qualifying attempt. */
export type YellowBeltPromotion = Readonly<{
  id: string;
  evaluationId: string;
  fromBelt: "White Belt";
  toBelt: "Yellow Belt";
  promotedAt: string;
}>;

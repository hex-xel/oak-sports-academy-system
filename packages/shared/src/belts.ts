/** Immutable initial first-payment award; no payment, actor or registration identifiers are exposed. */
export type InitialWhiteBeltAward=Readonly<{id:string;awardedAt:string}>;
/** Curated recorded promotion; existing evaluation authority remains unchanged. */
export type RecordedBeltPromotion=Readonly<{id:string;toBelt:"Yellow Belt";promotedAt:string}>;
/** Own belt history projection; a missing award never implies a belt from account classification. */
export type StudentBeltRecord=Readonly<{studentId:string;currentBelt:"White Belt"|"Yellow Belt"|null;
  initialWhiteBelt:InitialWhiteBeltAward|null;promotion:RecordedBeltPromotion|null}>;
/** One own initial-award notification, sharing its immutable history identity and time. */
export type InitialBeltNotification=Readonly<{id:string;createdAt:string;kind:"WhiteBeltAwarded"}>;

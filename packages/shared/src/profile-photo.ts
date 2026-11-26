/** Immutable own-photo save result; a newer replacement may subsequently become current. */
export type ProfilePhotoSaveReceipt=Readonly<{id:string;operationId:string;version:number;savedAt:string}>;
/** Curated own attempt; provider keys, registration IDs and image fingerprints remain server-side. */
export type ProfilePhotoAttempt=Readonly<{id:string;operationId:string;version:number;
  state:"Staged"|"Ready"|"Saved"|"Cancelled";receipt:ProfilePhotoSaveReceipt|null}>;
/** Explicit own attempt decision; the server derives account/application and checks the saved baseline. */
export type ProfilePhotoDecision=Readonly<{operationId:string;photoId:string;expectedVersion:number}>;

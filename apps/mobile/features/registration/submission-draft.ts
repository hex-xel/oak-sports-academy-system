import type { RegistrationProfile } from "@oak/shared";
import { ApiClientError } from "../../lib/api";
import type { RegistrationDraft } from "./types";
import type { SubmissionIntent } from "./submission-state";
import { isMinorRegistration, mobileDigits, validatePersonalInformation, validateContactDetails, validateRequirements, validateTerms } from "./validation";

/**
 * Project only approved final profile fields and local images after all agreements.
 * @param draft Volatile wizard values; credentials are never included in the result.
 * @returns Complete in-memory submission intent, with guardian data only for minors.
 * @throws Safe validation error before transmission if any required field/file is absent.
 * @remarks No I/O or persistence. Server validates all fields and Manila age independently.
 */
export function createSubmissionIntent(draft: RegistrationDraft): SubmissionIntent {
  const errors = { ...validatePersonalInformation(draft), ...validateContactDetails(draft), ...validateRequirements(draft), ...validateTerms(draft) };
  const idType = draft.validIdType;
  if (Object.keys(errors).length || !draft.gender || !draft.dateOfBirth || !draft.uploads.photo2x2 || !draft.uploads.validId || !draft.uploads.validIdBack ||
    !idType || !["philid", "passport", "drivers-license", "school-id", "other"].includes(idType) ||
    [draft.firstName, draft.middleName, draft.surname, draft.barangay, draft.municipality, draft.province].some(value => value.trim().length > 100) ||
    draft.houseAndLot.trim().length > 255 || draft.guardian.name.trim().length > 200) throw new ApiClientError("VALIDATION_ERROR");
  const profile: RegistrationProfile = { firstName: draft.firstName.trim(), middleName: draft.middleName.trim(), surname: draft.surname.trim(),
    gender: draft.gender, dateOfBirth: draft.dateOfBirth, mobile: mobileDigits(draft.mobile), houseAndLot: draft.houseAndLot.trim(),
    barangay: draft.barangay.trim(), municipality: draft.municipality.trim(), province: draft.province.trim(),
    validIdType: idType as RegistrationProfile["validIdType"],
    ...(isMinorRegistration(draft.dateOfBirth) ? { guardian: { name: draft.guardian.name.trim(), relationship: draft.guardian.relationship!,
      occupation: draft.guardian.occupation.trim(), contact: mobileDigits(draft.guardian.contact) } } : {}) };
  if (!draft.trialSlot) throw new ApiClientError("VALIDATION_ERROR");
  return { profile, trialSlot: { id: draft.trialSlot.id, version: draft.trialSlot.version },
    images: { photo2x2: draft.uploads.photo2x2, validId: draft.uploads.validId, validIdBack: draft.uploads.validIdBack } };
}

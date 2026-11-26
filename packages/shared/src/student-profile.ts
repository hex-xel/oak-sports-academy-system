import type { RegistrationProfile } from "./registration.js";

/** Own-profile update payload using the existing registration contact representation. */
export type StudentProfileContact = Pick<RegistrationProfile,
  "mobile" | "houseAndLot" | "barangay" | "municipality" | "province" | "guardian">;

/** Private own-profile projection. An active account can exist without a submitted profile. */
export type StudentProfileSnapshot = Readonly<{
  studentId: string;
  profile: (StudentProfileContact & Pick<RegistrationProfile, "firstName" | "surname" | "dateOfBirth"> & {
    middleName: string | null;
    gender: string;
    age: number;
  }) | null;
}>;

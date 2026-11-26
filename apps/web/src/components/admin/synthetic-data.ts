/**
 * Synthetic Admin UI preview data.
 *
 * This module contains only made-up records for static UI review. It must not be
 * treated as production data, must not be connected to the API, and must never
 * contain real applicant, guardian, contact, credential, or document content.
 */

export type RegistrationStatus =
  | "New"
  | "Free Trial Scheduled"
  | "Approved"
  | "Rejected"
  | "Enrolled";

export interface SyntheticRegistration {
  id: string;
  name: string;
  studentType: string;
  submitted: string;
  status: RegistrationStatus;
  email: string;
  dateOfBirth: string;
  ageOnSubmission: number;
  gender: string;
  address: string;
  guardianName: string | null;
  guardianRelationship: string | null;
  guardianOccupation: string | null;
}

export const SYNTHETIC_REGISTRATIONS: SyntheticRegistration[] = [
  {
    id: "alex-sample",
    name: "Alex Sample",
    studentType: "New White Belt",
    submitted: "6 Nov 2026",
    status: "New",
    email: "alex.sample@example.test · Verified",
    dateOfBirth: "10 March 2010",
    ageOnSubmission: 16,
    gender: "Male",
    address: "Synthetic address, Taguig City, Metro Manila",
    guardianName: "Jamie Sample",
    guardianRelationship: "Parent",
    guardianOccupation: "Teacher",
  },
];

export const ADMIN_MENU = [
  { href: "", label: "Home", key: "home", available: true },
  { href: "/registrations", label: "Registrations", key: "registrations", available: true },
  { href: "/free-trial", label: "Free Trial", key: "trial", available: true },
  { label: "Students", key: "students", available: false },
  { label: "Training", key: "training", available: false },
  { label: "Schedule", key: "schedule", available: false },
  { label: "Attendance", key: "attendance", available: false },
  { label: "Payments", key: "payments", available: false },
  { label: "Notifications", key: "notifications", available: false },
] as const;

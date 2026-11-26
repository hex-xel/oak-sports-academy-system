import type {RegistrationReceipt} from "@oak/shared";

/**
 * Explain a committed registration without claiming provider delivery or account approval.
 * @param receipt Server-validated legacy/scheduled receipt. @param email Verified recipient shown for guidance.
 * @returns Display copy for the approved success/numbered-next-steps layout; no state changes or I/O.
 */
export function registrationSuccessCopy(receipt:RegistrationReceipt,email:string){
  const scheduled=receipt.status==="Free Trial Scheduled";
  return {
    body:scheduled ? `Your selected free trial assessment is scheduled. Check ${email} for the schedule email. If it does not arrive, contact the academy.`
      : `The academy will email your free-trial schedule after review. Check ${email} for updates.`,
    steps:[scheduled ? "Check the selected date and time in your schedule email. No further schedule confirmation is required."
      : "Wait for your free trial schedule in your email.",
      "Attend the free trial. It serves as your assessment.",
      "The academy marks your account Approved or Rejected based on the results.",
      "If approved, follow the academy's enrollment and payment instructions."] as readonly string[],
  };
}

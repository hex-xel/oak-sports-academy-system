import { describe, expect, it } from "vitest";
import { composeSubmissionEmail } from "../../src/modules/registration/submission-email.js";

describe("registration submission email", () => {
  it("uses the selected schedule in Manila and distinguishes pending from confirmed", () => {
    const message = composeSubmissionEmail("synthetic-application", {
      recipient: "student@example.test", applicant: "Student",
      starts_at: new Date("2026-11-21T02:00:00Z"), ends_at: new Date("2026-11-21T03:30:00Z"),
    });
    expect(message.to).toBe("student@example.test");
    expect(message.text).toContain("10:00");
    expect(message.text).toContain("11:30");
    expect(message.text).toContain("awaiting Admin confirmation");
    expect(message.text).toContain("Asia/Manila");
    expect(message.idempotencyKey).toBe("registration-submitted/synthetic-application");
    expect(message.subject).toBe("Oak Sports Academy — Registration Received");
  });
  it("confirms only a committed automatic schedule with independent stable delivery identity",()=>{
    const context={recipient:"student@example.test",applicant:"Student",starts_at:new Date("2026-11-21T02:00:00Z"),
      ends_at:new Date("2026-11-21T03:30:00Z"),automatically_scheduled:true};
    const message=composeSubmissionEmail("synthetic-application",context);
    expect(message.subject).toBe("Oak Sports Academy — Free Trial Scheduled");
    expect(message.text).toContain("your free trial assessment is scheduled");
    expect(message.text).toContain("10:00");expect(message.text).toContain("11:30");expect(message.text).toContain("Asia/Manila");
    expect(message.text).toContain("Registration approval will follow the assessment result");
    expect(message.text).not.toContain("awaiting Admin confirmation");
    expect(message.idempotencyKey).toBe("registration-scheduled/synthetic-application");
    expect(composeSubmissionEmail("synthetic-application",context)).toEqual(message);
    expect(composeSubmissionEmail("synthetic-application",{...context,automatically_scheduled:false}).idempotencyKey)
      .toBe("registration-submitted/synthetic-application");
  });
});

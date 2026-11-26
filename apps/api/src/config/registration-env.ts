import { z } from "zod";

const email = z.string().trim().toLowerCase().min(3).max(254).regex(/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/);
const sender = z.string().trim().max(300).transform(value => {
  const match = /^(?:Oak Sports Academy <([^<>]+)>|([^<>]+))$/.exec(value);
  return match?.[1] ?? match?.[2] ?? "";
}).pipe(email);
const settings = z.object({
  RESEND_API_KEY: z.string().min(10).max(256).regex(/^re_[A-Za-z0-9_-]+$/),
  REGISTRATION_EMAIL_FROM: sender,
  REGISTRATION_OTP_HMAC_KEY: z.string().regex(/^[0-9a-f]{64}$/),
  REGISTRATION_TEST_RECIPIENT: email.optional(),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
});
const validSender = (config: Pick<z.infer<typeof settings>, "REGISTRATION_EMAIL_FROM" | "NODE_ENV" | "REGISTRATION_TEST_RECIPIENT">, context: z.RefinementCtx) => {
  const domain = config.REGISTRATION_EMAIL_FROM.split("@")[1];
  if (domain === "resend.dev" && (config.REGISTRATION_EMAIL_FROM !== "onboarding@resend.dev" ||
    config.NODE_ENV === "production" || !config.REGISTRATION_TEST_RECIPIENT)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["REGISTRATION_EMAIL_FROM"] });
  }
};
const schema = settings.superRefine(validSender);
const reminderSchema = settings.omit({ REGISTRATION_OTP_HMAC_KEY: true }).superRefine(validSender);
const localOtpKey = settings.shape.REGISTRATION_OTP_HMAC_KEY;

/** Validate email-only worker settings without requiring access to the registration OTP key. */
export function parseReminderEmailEnv(source: NodeJS.ProcessEnv = process.env): ResendEnv {
  const config = reminderSchema.safeParse(source);
  if (!config.success) throw new Error("Invalid reminder email configuration.");
  return {
    apiKey: config.data.RESEND_API_KEY, from: `Oak Sports Academy <${config.data.REGISTRATION_EMAIL_FROM}>`,
    testRecipient: config.data.REGISTRATION_TEST_RECIPIENT,
  };
}

/** Private server settings only; never serialize this object or expose public env equivalents. */
type ResendEnv = Readonly<{
  apiKey: string;
  from: string;
  testRecipient: string | undefined;
}>;

/** Private registration settings with a loopback transport available in development. */
export type RegistrationEnv = (ResendEnv | Readonly<{ mailpit: true }>) & Readonly<{ otpKey: string }>;

/**
 * Parse registration settings independently of existing login configuration.
 * @param source Server environment snapshot; defaults to already loaded process variables.
 * @returns Frozen private settings with the fixed academy sender display name.
 * @throws Error naming invalid variables only, never values or nested validator causes.
 * @remarks Pure: no .env reads, provider calls, logging, DB connection or source mutation.
 * The shared test sender is development-only and requires an explicit recipient restriction.
 */
export function parseRegistrationEnv(source: NodeJS.ProcessEnv = process.env): RegistrationEnv {
  if (source.REGISTRATION_EMAIL_TRANSPORT === "mailpit") {
    if (source.NODE_ENV !== "development") throw new Error("Mailpit requires NODE_ENV=development.");
    const otp = localOtpKey.safeParse(source.REGISTRATION_OTP_HMAC_KEY);
    if (!otp.success) throw new Error("Invalid registration environment: REGISTRATION_OTP_HMAC_KEY.");
    return Object.freeze({ mailpit: true, otpKey: otp.data });
  }
  if (source.REGISTRATION_EMAIL_TRANSPORT !== undefined && source.REGISTRATION_EMAIL_TRANSPORT !== "resend") {
    throw new Error("Invalid registration environment: REGISTRATION_EMAIL_TRANSPORT.");
  }
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map(issue => String(issue.path[0] ?? "configuration")))];
    throw new Error(`Invalid registration environment: ${names.join(", ")}.`);
  }
  const config = parsed.data;
  return Object.freeze({ apiKey: config.RESEND_API_KEY,
    from: `Oak Sports Academy <${config.REGISTRATION_EMAIL_FROM}>`,
    otpKey: config.REGISTRATION_OTP_HMAC_KEY, testRecipient: config.REGISTRATION_TEST_RECIPIENT });
}

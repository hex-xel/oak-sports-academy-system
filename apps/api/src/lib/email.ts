import { createHash } from "node:crypto";
import { ApiError } from "../middleware/error-handler.js";
import type { RegistrationOtpMessage } from "../modules/registration/registration.service.js";

const endpoint = "https://api.resend.com/emails";
const maxResponseBytes = 16_384;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const email = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

/** Private adapter settings; fetch/deadline injection is for controlled provider-failure tests. */
export type RegistrationEmailOptions = (Readonly<{
  apiKey: string;
  from: string;
  testRecipient?: string | undefined;
  mailpit?: never;
}> | Readonly<{ mailpit: true; testRecipient?: never }>) & Readonly<{
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}>;

async function providerId(response: Response, mailpit: boolean): Promise<string> {
  if (!response.ok || !response.headers.get("content-type")?.toLowerCase().startsWith("application/json") || !response.body) {
    await response.body?.cancel();
    throw new ApiError("DELIVERY_UNAVAILABLE");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let content = "";
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > maxResponseBytes) {
        await reader.cancel();
        throw new ApiError("DELIVERY_UNAVAILABLE");
      }
      content += decoder.decode(part.value, { stream: true });
    }
    content += decoder.decode();
    const result: unknown = JSON.parse(content);
    if (mailpit && result && typeof result === "object" && "ID" in result &&
      typeof result.ID === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(result.ID)) {
      // Existing outcome storage requires a UUID-shaped provider receipt.
      const hash = createHash("sha256").update(`mailpit/${result.ID}`).digest("hex");
      return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
    }
    if (mailpit || !result || typeof result !== "object" || !("id" in result) ||
      typeof result.id !== "string" || !uuid.test(result.id)) throw new ApiError("DELIVERY_UNAVAILABLE");
    return result.id;
  } finally { reader.releaseLock(); }
}

/**
 * Construct a bounded plain-text transactional OTP sender.
 * @param options Validated private sender/key settings and optional test transport/deadline.
 * @returns Sender returning provider receipt ID only after a valid successful response.
 * @throws Safe configuration error at construction; ApiError/DELIVERY_UNAVAILABLE on send failure.
 * @remarks Uses a fixed endpoint with no redirects, automatic retries or logging.
 * Deadline covers fetch plus body consumption; actual response bytes are bounded. The
 * test recipient is an allowlist, never a destination rewrite that could verify another mailbox.
 * Sources: Resend send-email and idempotency docs (24-hour key retention); see registration guide.
 */
export function createRegistrationEmailSender(options: RegistrationEmailOptions) {
  const send = createAssessmentEmailSender(options);
  const { testRecipient } = options;
  return async function sendRegistrationOtp(message: RegistrationOtpMessage): Promise<Readonly<{ providerId: string }>> {
    if (typeof message.to !== "string" || !email.test(message.to) || message.to.length > 254 ||
      typeof message.code !== "string" || !/^[0-9]{6}$/.test(message.code) ||
      typeof message.challengeId !== "string" || !uuid.test(message.challengeId) ||
      message.idempotencyKey !== `registration-otp/${message.challengeId}` ||
      (testRecipient !== undefined && message.to.toLowerCase() !== testRecipient.toLowerCase())) {
      throw new ApiError("DELIVERY_UNAVAILABLE");
    }
    return send({
      to: message.to, idempotencyKey: message.idempotencyKey, subject: "Your Oak Sports Academy verification code",
      text: `Oak Sports Academy\n\nYour verification code is: ${message.code}\n\n` +
        "This code expires 10 minutes after it was requested. If you requested a newer code, use the newest one.\n\n" +
        "Do not share this code. If you did not request registration, you can ignore this email.",
    });
  };
}

/** Validated message payload for assessment notifications (trials, decisions). */
export type AssessmentNotificationMessage = Readonly<{
  to: string;
  subject: string;
  text: string;
  idempotencyKey: string;
}>;

export type AssessmentEmailSender = (
  message: AssessmentNotificationMessage,
) => Promise<Readonly<{ providerId: string }>>;

/**
 * Construct a bounded transactional sender using Resend or the local Mailpit inbox.
 * Used for trial schedule notifications and assessment outcome decisions.
 *
 * @param options Validated sender options and optional fetch transport.
 * @returns Sender returning provider receipt ID upon success.
 * @throws ApiError DELIVERY_UNAVAILABLE on transport/provider failure or timeout.
 */
export function createAssessmentEmailSender(
  options: RegistrationEmailOptions,
): AssessmentEmailSender {
  const { testRecipient } = options;
  const timeoutMs = options.timeoutMs ?? 3_000;
  const sender = options.mailpit ? "notifications@oak.example.test" : /^Oak Sports Academy <([^<>]+)>$/.exec(options.from)?.[1];
  if (!sender || !email.test(sender) || sender.length > 254 || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 4_000 ||
    (!options.mailpit && (!/^re_[A-Za-z0-9_-]{7,253}$/.test(options.apiKey) ||
      (testRecipient !== undefined && (!email.test(testRecipient) || testRecipient.length > 254)) ||
      (sender.endsWith("@resend.dev") && (sender !== "onboarding@resend.dev" || !testRecipient))))) {
    throw new Error("Registration email configuration is invalid.");
  }
  const fetcher = options.fetch ?? globalThis.fetch;
  if (typeof fetcher !== "function") throw new Error("Registration email transport is unavailable.");

  return async function sendAssessmentNotification(
    message: AssessmentNotificationMessage,
  ): Promise<Readonly<{ providerId: string }>> {
    if (typeof message.to !== "string" || !email.test(message.to) || message.to.length > 254 ||
      typeof message.subject !== "string" || message.subject.length === 0 || message.subject.length > 200 ||
      typeof message.text !== "string" || message.text.length === 0 ||
      typeof message.idempotencyKey !== "string" || message.idempotencyKey.length < 1 || message.idempotencyKey.length > 256 ||
      (testRecipient !== undefined && message.to.toLowerCase() !== testRecipient.toLowerCase())) {
      throw new ApiError("DELIVERY_UNAVAILABLE");
    }

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const request = (async () => {
        const response = await fetcher(options.mailpit ? "http://127.0.0.1:8025/api/v1/send" : endpoint, {
          method: "POST", redirect: "error", credentials: "omit", signal: controller.signal,
          headers: {
            "Content-Type": "application/json",
            ...(options.mailpit ? {} : { Authorization: `Bearer ${options.apiKey}`, "Idempotency-Key": message.idempotencyKey }),
          },
          body: JSON.stringify(options.mailpit ? {
            From: { Email: sender, Name: "Oak Sports Academy" },
            To: [{ Email: message.to }], Subject: message.subject, Text: message.text,
          } : {
            from: options.from,
            to: [message.to],
            subject: message.subject,
            text: message.text,
          }),
        });
        return { providerId: await providerId(response, options.mailpit === true) };
      })();
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new ApiError("DELIVERY_UNAVAILABLE"));
        }, timeoutMs);
      });
      return await Promise.race([request, deadline]);
    } catch {
      controller.abort();
      throw new ApiError("DELIVERY_UNAVAILABLE");
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
}

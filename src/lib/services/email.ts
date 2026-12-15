import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import { Resend } from "resend";

import { getSettings } from "../settings.ts";
import { type EmailTemplateKind } from "../types/domain.ts";
import {
  getEnv,
  isLocalDeployment,
  readEnv,
  type EnvSource,
} from "../utils/env.ts";
import { buildEmailAddresses, type EmailAddresses } from "./email-addresses.ts";
import { CAPTURED_MESSAGE_ID_PREFIX } from "./captured-email.ts";
import {
  assertServiceConfig,
  ServiceConfigurationError,
} from "./service-config.ts";


// The addresses mail is sent from and replied to are not needed here: they
// come from RESEND_FROM_EMAIL and SUPPORT_EMAIL when those are set, and from
// the install's settings otherwise, and are looked up when a message is sent.
const EMAIL_ENV_KEYS = ["RESEND_API_KEY"] as const;
const SENDGRID_ENV_KEYS = ["SENDGRID_API_KEY", "SENDGRID_API_URL"] as const;
const DEFAULT_CAPTURE_DIR = ".data/outbox";
const DEFAULT_CAPTURE_SENDER_ADDRESS = "dev@signudoc.localhost";


/**
 * Extending the support for sendgrid besides the present
 * capture and resend.
 */
export type EmailDriver = "capture" | "resend" | "sendgrid";
export type SendGridFetch = typeof fetch;

export type EmailAttachment = {
  content: Uint8Array;
  contentType: string;
  filename: string;
};

/**
 * Resend accepts up to 40 MB per message once attachments are base64
 * encoded, which makes them a third larger. Above this the message goes out
 * with links only.
 */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

export function fitsAsAttachments(
  attachments: readonly EmailAttachment[],
): boolean {
  return (
    attachments.reduce((total, item) => total + item.content.byteLength, 0) <=
    MAX_ATTACHMENT_BYTES
  );
}

export type TransactionalEmailMessage = {
  /** Not allowed in sendBatch: Resend's batch endpoint takes none. */
  attachments?: EmailAttachment[];
  htmlBody?: string;
  replyTo?: string;
  subject: string;
  template: EmailTemplateKind;
  textBody: string;
  to: string;
};

export type EmailDeliveryResult = {
  accepted: string[];
  messageId?: string;
  rejected: string[];
};

export type EmailSendOptions = {
  idempotencyKey?: string;
};

type CreateEmailServiceOptions = {
  env?: EnvSource;
  /** Replaced in tests, where there is no database to read settings from. */
  resolveAddresses?: () => Promise<EmailAddresses>;
  resendClient?: Resend;
  /** Replaced in tests so SendGrid HTTP calls do not hit the network. */
  sendgridFetch?: SendGridFetch;
  /** Replaced in tests, so that they do not really wait. */
  wait?: (milliseconds: number) => Promise<void>;
};

/** How often a message Resend turned away for rate is tried again. */
const RATE_LIMIT_RETRIES = 3;
const DEFAULT_RATE_LIMIT_WAIT_MS = 1_000;
const MAX_RATE_LIMIT_WAIT_MS = 5_000;

type ResendResult = {
  error: { name: string } | null;
  headers: Record<string, string> | null;
};

/**
 * Helper function to enforce HTTPS encryption in transit and
 * to make sure the signer email contents can never accidentally
 * be transmitted over unencrypted `http://` in production.
 */
function resolveSendGridApiUrl(env: EnvSource): string {
  const configuredUrl = readEnv(env, "SENDGRID_API_URL")!;
  let parsed: URL;

  try {
    parsed = new URL(configuredUrl);
  } catch {
    throw new Error("SENDGRID_API_URL must be a valid URL.");
  }

  const isLocal =
    parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  
  if (env.NODE_ENV === "production" && isLocal) {
    throw new Error("SENDGRID_API_URL cannot point to localhost in production.");
  }

  if (parsed.protocol !== "https:" && !(isLocal && parsed.protocol === "http:")) {
    throw new Error("SENDGRID_API_URL must use https:// (or http:// on localhost).");
  }

  return parsed.toString();
}

function rateLimitWaitMs(headers: Record<string, string> | null): number {
  const seconds = Number(headers?.["retry-after"]);

  return Number.isFinite(seconds) && seconds > 0
    ? Math.min(seconds * 1000, MAX_RATE_LIMIT_WAIT_MS)
    : DEFAULT_RATE_LIMIT_WAIT_MS;
}

/**
 * Resend allows a team so many requests a second, across everything that
 * uses its key. A request over that is refused, not queued, so the message
 * would be lost: a signer would never get their copy. It is tried again
 * after the wait Resend names. A used-up daily or monthly quota is also a
 * 429, and is not retried: a second's wait does not bring it back.
 */
async function sendWithinRateLimit<T extends ResendResult>(
  request: () => Promise<T>,
  wait: (milliseconds: number) => Promise<void>,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    const result = await request();

    if (
      result.error?.name !== "rate_limit_exceeded" ||
      attempt >= RATE_LIMIT_RETRIES
    ) {
      return result;
    }

    await wait(rateLimitWaitMs(result.headers));
  }
}

function waitFor(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

function getResendErrorMessage(error: unknown): string {
  if (
    error &&
    typeof error === "object" &&
    "message" in error &&
    typeof (error as { message?: unknown }).message === "string"
  ) {
    return (error as { message: string }).message;
  }

  return "Email delivery failed.";
}

function buildResendOptions(options?: EmailSendOptions) {
  return options?.idempotencyKey
    ? {
        idempotencyKey: options.idempotencyKey,
      }
    : undefined;
}

function buildResendPayload(
  message: TransactionalEmailMessage,
  config: EmailAddresses,
) {
  return {
    ...(message.attachments?.length
      ? {
          attachments: message.attachments.map((attachment) => ({
            // As it is, not copied: Resend reads it through a view to
            // base64-encode it, and a signed PDF can be tens of megabytes.
            content: attachment.content,
            contentType: attachment.contentType,
            filename: attachment.filename,
          })),
        }
      : {}),
    from: config.senderAddress,
    html: message.htmlBody,
    replyTo: message.replyTo ?? config.supportAddress ?? undefined,
    subject: message.subject,
    tags: [
      {
        name: "category",
        value: message.template,
      },
    ],
    text: message.textBody,
    to: [message.to],
  };
}

export interface EmailService {
  send(
    message: TransactionalEmailMessage,
    options?: EmailSendOptions,
  ): Promise<EmailDeliveryResult>;
  sendBatch(
    messages: readonly TransactionalEmailMessage[],
    options?: EmailSendOptions,
  ): Promise<EmailDeliveryResult[]>;
}

export function resolveEmailDriver(env: EnvSource = process.env): EmailDriver {
  const configuredDriver = env.EMAIL_DRIVER?.trim().toLowerCase();

  if (!configuredDriver) {
    return "resend";
  }

  if (configuredDriver === "capture" || 
      configuredDriver === "resend" ||
      configuredDriver === "sendgrid"
  ) {
    return configuredDriver;
  }

  throw new Error(
    `Unknown EMAIL_DRIVER "${configuredDriver}". Use "resend" or "capture" or "sendgrid".`,
  );
}

export const CAPTURE_IN_PRODUCTION_ERROR_MESSAGE =
  "EMAIL_DRIVER=capture drops every email and cannot be used in production.";

/**
 * Whether EMAIL_DRIVER=capture may be used in this deployment.
 * Allowed in development, and for a production build that is being run on
 * localhost (which is what the end-to-end test does). Never on Vercel or on
 * a deployed production site, because it drops every email.
 */
export function isCaptureEmailDriverAllowed(
  env: EnvSource = process.env,
): boolean {
  if (readEnv(env, "VERCEL") === "1") {
    return false;
  }

  if (env.NODE_ENV !== "production") {
    return true;
  }

  try {
    return isLocalDeployment(env);
  } catch {
    return false;
  }
}

/**
 * Development and test driver: nothing is sent. Each message is written as a
 * JSON file so a person (or the end-to-end test) can read the links in it.
 */
function createCaptureEmailService(
  env: EnvSource,
  resolveAddresses: () => Promise<EmailAddresses>,
): EmailService {
  if (!isCaptureEmailDriverAllowed(env)) {
    throw new Error(CAPTURE_IN_PRODUCTION_ERROR_MESSAGE);
  }

  // The comment stops Turbopack from tracing the whole project into the
  // server bundle because of a path it cannot analyse.
  const captureDir = path.resolve(
    /*turbopackIgnore: true*/ env.EMAIL_CAPTURE_DIR?.trim() ||
      DEFAULT_CAPTURE_DIR,
  );

  async function capture(
    message: TransactionalEmailMessage,
  ): Promise<EmailDeliveryResult> {
    const config = await resolveAddresses();
    const messageId = `${CAPTURED_MESSAGE_ID_PREFIX}${randomUUID()}`;
    const filePath = path.join(
      /*turbopackIgnore: true*/ captureDir,
      `${String(Date.now())}-${messageId}.json`,
    );

    const temporaryPath = `${filePath}.tmp`;

    // Written under a temporary name and renamed, so anything watching the
    // outbox never reads a half-written file.
    await mkdir(captureDir, { recursive: true });
    await writeFile(
      temporaryPath,
      JSON.stringify(
        {
          ...buildResendPayload({ ...message, attachments: undefined }, config),
          // The files themselves are not written out; their names, sizes
          // and fingerprints are enough to check what would have been sent.
          attachments: message.attachments?.map((attachment) => ({
            bytes: attachment.content.byteLength,
            contentType: attachment.contentType,
            filename: attachment.filename,
            sha256: createHash("sha256")
              .update(attachment.content)
              .digest("hex"),
          })),
          capturedAt: new Date().toISOString(),
          messageId,
          template: message.template,
        },
        null,
        2,
      ),
    );
    await rename(temporaryPath, filePath);
    console.info(
      `[email:capture] ${message.template} to ${message.to} -> ${filePath}`,
    );

    return {
      accepted: [message.to],
      messageId,
      rejected: [],
    };
  }

  return {
    send: (message) => capture(message),
    async sendBatch(messages) {
      const results: EmailDeliveryResult[] = [];

      for (const message of messages) {
        results.push(await capture(message));
      }

      return results;
    },
  };
}

/**
 * The added the Sendgrid payload builder
 */
function buildSendGridPayload(
  message: TransactionalEmailMessage,
  config: EmailAddresses,
  options?: EmailSendOptions,
) {
  const replyTo = message.replyTo ?? config.supportAddress ?? undefined;

  return {
    ...(message.attachments?.length
      ? {
          attachments: message.attachments.map((attachment) => ({
            content: Buffer.from(
              attachment.content.buffer,
              attachment.content.byteOffset,
              attachment.content.byteLength,
            ).toString("base64"),
            disposition: "attachment",
            filename: attachment.filename,
            type: attachment.contentType,
          })),
        }
      : {}),
    categories: [message.template],
    content: [
      { type: "text/plain", value: message.textBody },
      ...(message.htmlBody
        ? [{ type: "text/html", value: message.htmlBody }]
        : []),
    ],
    from: parseSendGridAddress(config.senderAddress),
    personalizations: [
      {
        custom_args: {
          template: message.template,
          ...(options?.idempotencyKey
            ? { idempotency_key: options.idempotencyKey }
            : {}),
        },
        subject: message.subject.replace(/[\r\n\0]+/g, " ").trim(),
        to: [parseSendGridAddress(message.to)],
      },
    ],
    ...(replyTo ? { reply_to: parseSendGridAddress(replyTo) } : {}),
  };
}

function parseSendGridAddress(raw: string): { email: string; name?: string} {
  const sanitized = raw.replace(/[\r\n\0]+/g, " ").trim();
  const match = sanitized.match(/^(?:"?([^"]*)"?\s*)?<([^>]+)>$/);
  if (match) {
    const [, name, email] = match;
    const cleanName = name?.replace(/[\r\n\0]+/g, " ").trim();
    const cleanEmail = email.replace(/[\r\n\0]+/g, " ").trim();
    return cleanName ? { email: cleanEmail, name: cleanName } : { email: cleanEmail };
  }
  return { email: sanitized };
}

function getSendGridErrorMessage(rawBody: string, status: number): string {
  try {
    const parsed = JSON.parse(rawBody) as {
      errors?: Array<{ message?: string }>;
    };
    const first = parsed.errors?.[0]?.message;
    if (typeof first === "string" && first.length > 0) {
      return first;
    }
  } catch {
    // Fall back to HTTP status message when body is not JSON.
  }

  return `SendGrid delivery failed (${status}).`;
}


function createSendGridEmailService(
  env: EnvSource,
  resolveAddresses: () => Promise<EmailAddresses>,
  fetchFn: SendGridFetch,
  wait: (milliseconds: number) => Promise<void>,
): EmailService {
  assertServiceConfig("email", SENDGRID_ENV_KEYS, env);
  const apiKey = readEnv(env, "SENDGRID_API_KEY")!;
  const sendgridApiUrl = readEnv(env, "SENDGRID_API_URL") ?? "https://sendgrid.com";

  // ensure the encryption is implemented in production environment
  const parsedUrl = new URL(sendgridApiUrl);
  const isLocal =
    parsedUrl.hostname === "localhost" || parsedUrl.hostname === "127.0.0.1";
  
  if (parsedUrl.protocol !== "https:" && !(isLocal && parsedUrl.protocol === "http:")) {
    throw new Error("SENDGRID_API_URL must use https:// (or http:// on localhost)");
  }

  async function dispatch(
    message: TransactionalEmailMessage,
    config: EmailAddresses,
    options?: EmailSendOptions,
  ): Promise<EmailDeliveryResult> {

    // add the 20 MB attachment fallback, if the size of a file
    // is too big, send link instead, follow default signudoc
    // behavior.
    const attachmentBytes = message.attachments?.reduce(
      (total, item) => total + item.content.byteLength,
      0,
    ) ?? 0;
    const safeMessage = attachmentBytes > 20 * 1024 * 1024
      ? { ...message, attachments: undefined } : message;
    const payload = buildSendGridPayload(safeMessage, config, options);

    for (let attempt = 0; ; attempt += 1) {
      const response = await fetchFn(sendgridApiUrl, {
        body: JSON.stringify(payload),
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        method: "POST",
        signal: AbortSignal.timeout(15_000)
      });

      if (response.status === 429 && attempt < RATE_LIMIT_RETRIES) {
        const retryAfter = response.headers.get("retry-after");
        await wait(
          rateLimitWaitMs(retryAfter ? { "retry-after": retryAfter } : null),
        );
        continue;
      }

      if (!response.ok) {
        const rawBody = await response.text().catch(() => "");
        throw new Error(getSendGridErrorMessage(rawBody, response.status));
      }

      const messageId = response.headers.get("x-message-id") ?? undefined;
      return {
        accepted: [message.to],
        ...(messageId ? { messageId } : {}),
        rejected: [],
      };
    }
  }

  return {
    async send(message, options) {
      const config = await resolveAddresses();
      return dispatch(message, config, options);
    },

    async sendBatch(messages, options) {
      if (messages.length === 0) {
        return [];
      }

      const config = await resolveAddresses();
      const results: EmailDeliveryResult[] = [];

      for (const message of messages) {
        if (message.attachments?.length) {
          throw new Error("Attachments are not supported in sendBatch.");
        }
        results.push(await dispatch(message, config, options));
      }

      return results;
    },
  };
}


/** The addresses this install sends from, as configured right now. */
export async function resolveEmailAddresses(
  env: EnvSource = process.env,
): Promise<EmailAddresses> {
  const settings = await getSettings(env);
  const driver = resolveEmailDriver(env);
  if (driver === "capture" && isCaptureEmailDriverAllowed(env)) {
    return buildEmailAddresses(settings, DEFAULT_CAPTURE_SENDER_ADDRESS);
  }

  const sendgridFromEmail =
    driver === "sendgrid" ? readEnv(env, "SENDGRID_FROM_EMAIL") : undefined;

  return buildEmailAddresses(settings, sendgridFromEmail);

}

/** What a sender is told when an action needs email and none is connected. */
export const EMAIL_NOT_CONNECTED_MESSAGE =
  "Email is not set up yet, so signers can't be emailed. An administrator can finish email setup in Settings, Organization.";

/**
 * Whether an error is createEmailService's refusal for a missing provider
 * key: a known setup state, not a server failure (issue #53).
 */
export function isEmailNotConnectedError(error: unknown): boolean {
  return (
    error instanceof ServiceConfigurationError &&
    error.message.startsWith("email service ")
  );
}

/**
 * Whether this install has an email provider to send with. Without one,
 * a flow that would tell someone to check their inbox says that email is
 * not set up instead (issue #95).
 */
export function canSendEmail(env: EnvSource = process.env): boolean {
  try {
    createEmailService({ env });
    return true;
  } catch {
    // No provider key, or a driver this deployment cannot use: either way
    // nothing would be sent.
    return false;
  }
}

/**
 * An email service that is only built when a message is first sent. A flow
 * that sends email as a side effect after saving its own work (a signer
 * finishing or declining) uses it, so a missing provider key fails the
 * send, which that flow already logs and survives, instead of the whole
 * request (issue #96).
 */
export function createLazyEmailService(
  create: () => EmailService = () => createEmailService(),
): EmailService {
  let service: EmailService | undefined;
  const resolve = () => (service ??= create());

  return {
    send: async (message, options) => resolve().send(message, options),
    sendBatch: async (messages, options) =>
      resolve().sendBatch(messages, options),
  };
}

export function createEmailService({
  env = process.env,
  resolveAddresses = () => resolveEmailAddresses(env),
  resendClient,
  sendgridFetch = fetch,
  wait = waitFor,
}: CreateEmailServiceOptions = {}): EmailService {
  const driver = resolveEmailDriver(env);

  if (driver === "capture") {
    return createCaptureEmailService(env, resolveAddresses);
  }

  if (driver === "sendgrid") {
    return createSendGridEmailService(env, resolveAddresses,
          sendgridFetch, wait
    );
  }

  if (!resendClient && resolveEmailDriver(env) === "capture") {
    return createCaptureEmailService(env, resolveAddresses);
  }

  if (!resendClient) {
    assertServiceConfig("email", EMAIL_ENV_KEYS, env);
  }

  const client = resendClient ?? new Resend(getEnv(env).email.apiKey!);

  return {
    async send(message, options) {
      const config = await resolveAddresses();
      const { data, error } = await sendWithinRateLimit(
        () =>
          client.emails.send(
            buildResendPayload(message, config),
            buildResendOptions(options),
          ),
        wait,
      );

      if (error) {
        throw new Error(getResendErrorMessage(error));
      }

      return {
        accepted: [message.to],
        messageId: data?.id,
        rejected: [],
      };
    },

    async sendBatch(messages, options) {
      if (messages.length === 0) {
        return [];
      }

      if (messages.some((message) => message.attachments?.length)) {
        throw new Error("Messages with attachments must be sent one by one.");
      }

      const config = await resolveAddresses();
      const { data, error } = await sendWithinRateLimit(
        () =>
          client.batch.send(
            messages.map((message) => buildResendPayload(message, config)),
            buildResendOptions(options),
          ),
        wait,
      );

      if (error) {
        throw new Error(getResendErrorMessage(error));
      }

      return messages.map((message, index) => ({
        accepted: [message.to],
        messageId: data?.data[index]?.id,
        rejected: [],
      }));
    },
  };
}

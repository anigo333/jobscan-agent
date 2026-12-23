import { z } from "zod";

export const controlKinds = [
  "text",
  "textarea",
  "select",
  "radio",
  "checkbox-group",
  "file",
  "hidden",
  "submit",
] as const;

export const stableLocatorSchema = z
  .object({
    strategy: z.enum(["test-id", "id", "name", "aria", "role", "css"]),
    value: z.string().min(1),
    frame: z.string().min(1).max(512).optional(),
  })
  .strict();

const optionSchema = z
  .object({
    id: z.string().min(1),
    label: z.string(),
    selected: z.boolean(),
  })
  .strict();

const uploadedFileSchema = z
  .object({
    name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._ -]{0,254}$/),
    size: z.number().int().nonnegative(),
    sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  })
  .strict();

const screenshotNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,250}\.(?:png|jpe?g|webp)$/i);

export const screenshotCaptureSchema = z
  .object({
    name: screenshotNameSchema,
    bytes: z.instanceof(Buffer),
  })
  .strict();

export const uploadedFileReadbackSchema = uploadedFileSchema;

export const pageControlObservationSchema = z
  .object({
    kind: z.enum(controlKinds),
    locator: stableLocatorSchema,
    label: z.string().nullable(),
    required: z.boolean(),
    visible: z.boolean(),
    disabled: z.boolean(),
    checked: z.boolean().optional(),
    groupName: z.string().min(1).max(512).optional(),
    groupLabel: z.string().min(1).max(512).optional(),
    inputType: z.string().min(1).max(64).optional(),
    placeholder: z.string().max(512).optional(),
    widget: z.enum(["native", "react-select"]).optional(),
    options: z.array(optionSchema).max(200).optional(),
    uploadedFile: uploadedFileSchema.optional(),
  })
  .strict();

const networkObservationSchema = z
  .object({
    method: z.string().min(1).max(16),
    redactedUrl: z.string().min(1).max(2048),
    status: z.number().int().min(0).max(999).optional(),
  })
  .strict();

export const pageObservationSchema = z
  .object({
    url: z.url().max(2048),
    title: z.string().max(512),
    redactedText: z.string().max(20_000),
    confirmationSignals: z
      .array(z.string().min(1).max(2000))
      .max(20)
      .optional(),
    formPresent: z.boolean(),
    submitControlPresent: z.boolean(),
    validationErrors: z.array(z.string().max(1000)).max(100),
    network: z.array(networkObservationSchema).max(50),
    screenshots: z.array(screenshotNameSchema).max(20),
    uploadedFiles: z
      .array(
        uploadedFileSchema
          .extend({ locatorId: z.string().min(1).max(512) })
          .strict(),
      )
      .max(20),
    frameUrls: z.array(z.url().max(2048)).max(20).optional(),
    providerMarkers: z.array(z.string().min(1).max(256)).max(50).optional(),
    target: z
      .object({
        company: z.string().min(1).max(512).nullable(),
        title: z.string().min(1).max(512).nullable(),
        requisition: z.string().min(1).max(256).nullable(),
        providerJobId: z.string().min(1).max(256).nullable().optional(),
        active: z.boolean(),
        surfaceKind: z.enum(["direct", "embedded", "branded-wrapper"]),
      })
      .strict()
      .optional(),
  })
  .strict();

export type StableLocator = z.infer<typeof stableLocatorSchema>;
export type PageControlObservation = z.infer<
  typeof pageControlObservationSchema
>;
export type PageObservation = z.infer<typeof pageObservationSchema>;
export type ScreenshotCapture = Readonly<{ name: string; bytes: Buffer }>;
export type UploadedFileReadback = z.infer<typeof uploadedFileSchema>;

const sensitiveKey =
  /(?:value|token|credential|verification(?:code)?|code|cookie|cookies|password|passphrase|api[_-]?key|secret|secret[_-]?access[_-]?key|private[_-]?key|session(?:id)?|path|filepath|contents?|body|authorization)$/i;

export function sanitizeDiagnosticUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError("invalid URL observation");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new TypeError("unsupported URL observation protocol");
  url.username = "";
  url.password = "";
  url.hash = "";
  const search = url.search ? "?[REDACTED]" : "";
  url.search = "";
  return `${url.toString()}${search}`;
}

function redactDiagnostic(value: unknown, key?: string): unknown {
  if (key && sensitiveKey.test(key)) return "[REDACTED]";
  if (key && /url$/i.test(key) && typeof value === "string") {
    try {
      return sanitizeDiagnosticUrl(value);
    } catch {
      return "[REDACTED]";
    }
  }
  if (Array.isArray(value)) return value.map((item) => redactDiagnostic(item));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([entryKey, entryValue]) => [
        entryKey,
        redactDiagnostic(entryValue, entryKey),
      ]),
    );
  return value;
}

export function diagnosticJson(value: unknown): string {
  return JSON.stringify(redactDiagnostic(value));
}

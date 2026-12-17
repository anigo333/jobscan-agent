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
  .object({ name: z.string().min(1), size: z.number().int().nonnegative() })
  .strict();

export const pageControlObservationSchema = z
  .object({
    kind: z.enum(controlKinds),
    locator: stableLocatorSchema,
    label: z.string().nullable(),
    required: z.boolean(),
    visible: z.boolean(),
    disabled: z.boolean(),
    checked: z.boolean().optional(),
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
    url: z.string().min(1).max(2048),
    title: z.string().max(512),
    redactedText: z.string().max(20_000),
    formPresent: z.boolean(),
    submitControlPresent: z.boolean(),
    validationErrors: z.array(z.string().max(1000)).max(100),
    network: z.array(networkObservationSchema).max(50),
    screenshots: z.array(z.string().min(1).max(255)).max(20),
    uploadedFiles: z
      .array(
        uploadedFileSchema
          .extend({ locatorId: z.string().min(1).max(512) })
          .strict(),
      )
      .max(20),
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
  /^(?:value|token|credential|verification(?:code)?|code|cookie|cookies|path|filepath|contents?|body|authorization)$/i;

function redactDiagnostic(value: unknown, key?: string): unknown {
  if (key && sensitiveKey.test(key)) return "[REDACTED]";
  if (key && /url$/i.test(key) && typeof value === "string") {
    try {
      const url = new URL(value);
      url.username = "";
      url.password = "";
      if (url.search) url.search = "?[REDACTED]";
      url.hash = "";
      return url.toString();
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

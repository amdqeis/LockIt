import { z } from "zod";

export const SCREENSHOT_SHORTCUTS = [
  "print_screen",
  "windows_snipping",
  "macos_capture",
] as const;

export type ScreenshotShortcut = (typeof SCREENSHOT_SHORTCUTS)[number];

export const CLIENT_PROCTORING_EVENT_TYPES = [
  "fullscreen_exit",
  "fullscreen_denied",
  "window_blur",
  "tab_switch",
  "copy_attempt",
  "paste_attempt",
  "right_click",
  "devtools",
  "reconnect",
  "screenshot",
  "split_screen",
] as const;

export type ClientProctoringEventType = (typeof CLIENT_PROCTORING_EVENT_TYPES)[number];

export type StoredProctoringEventType = Exclude<ClientProctoringEventType, "split_screen">;

export const violationPolicySchema = z.object({
  max_violations: z.number().int().min(1).max(50).default(3),
  action: z.enum(["warning", "lock", "review", "auto_end"]).default("lock"),
  detect_copy_paste: z.boolean().optional(),
  detect_right_click: z.boolean().default(true),
  detect_devtools: z.boolean().default(true),
  detect_tab_switch: z.boolean().default(true),
  detect_fullscreen_exit: z.boolean().default(true),
  detect_screenshot: z.boolean().default(true),
  detect_ip_change: z.boolean().default(true),
  detect_focus_loss: z.boolean().default(true),
  detect_split_screen: z.boolean().default(true),
});

export const violationPolicyUpdateSchema = z.object({
  max_violations: z.number().int().min(1).max(50).optional(),
  action: z.enum(["warning", "lock", "review", "auto_end"]).optional(),
  detect_copy_paste: z.boolean().optional(),
  detect_right_click: z.boolean().optional(),
  detect_devtools: z.boolean().optional(),
  detect_tab_switch: z.boolean().optional(),
  detect_fullscreen_exit: z.boolean().optional(),
  detect_screenshot: z.boolean().optional(),
  detect_ip_change: z.boolean().optional(),
  detect_focus_loss: z.boolean().optional(),
  detect_split_screen: z.boolean().optional(),
});

export function normalizeProctoringEventForStorage(
  eventType: ClientProctoringEventType,
  metadata?: Record<string, unknown>,
  clientTimestamp?: string
): { storedEventType: StoredProctoringEventType; metadata: Record<string, unknown> | undefined } {
  const base = metadata ? { ...metadata } : {};
  if (clientTimestamp) base.clientTimestamp = clientTimestamp;

  if (eventType === "split_screen") {
    return {
      storedEventType: "window_blur",
      metadata: {
        ...base,
        splitScreenIndication: true,
        reportedEventType: "split_screen",
      },
    };
  }

  return {
    storedEventType: eventType,
    metadata: Object.keys(base).length > 0 ? base : undefined,
  };
}

export function isMetadataWithinLimit(metadata: unknown, maxBytes = 2048): boolean {
  if (metadata === undefined || metadata === null) return true;
  try {
    return Buffer.byteLength(JSON.stringify(metadata), "utf8") <= maxBytes;
  } catch {
    return false;
  }
}

export function isExamEnded(
  exam: { status: string; endTime?: Date | string | null },
  now = new Date()
): boolean {
  if (["ended", "archived"].includes(exam.status)) return true;
  if (!exam.endTime) return false;
  const end = exam.endTime instanceof Date ? exam.endTime : new Date(exam.endTime);
  return Number.isFinite(end.getTime()) && end.getTime() <= now.getTime();
}

export function isScreenshotDetectionEnabled(policy: unknown): boolean {
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) return true;
  return (policy as Record<string, unknown>).detect_screenshot !== false;
}

export function isSupportedScreenshotMetadata(metadata: unknown): metadata is {
  source: "keyboard_shortcut";
  shortcut: ScreenshotShortcut;
} {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return false;
  const value = metadata as Record<string, unknown>;
  return value.source === "keyboard_shortcut" &&
    SCREENSHOT_SHORTCUTS.includes(value.shortcut as ScreenshotShortcut);
}

export function shouldIgnoreLegacyProctoringEvent(eventType: string, metadata?: unknown): boolean {
  if (eventType === "copy_attempt" || eventType === "paste_attempt") return true;
  return eventType === "screenshot" && !isSupportedScreenshotMetadata(metadata);
}

export function isViolation(eventType: string, policy: Record<string, unknown>): boolean {
  switch (eventType) {
    case "right_click":
      return policy.detect_right_click !== false;
    case "devtools":
      return policy.detect_devtools !== false;
    case "tab_switch":
      return policy.detect_tab_switch !== false;
    case "window_blur":
      return policy.detect_focus_loss !== undefined
        ? policy.detect_focus_loss !== false
        : (policy.detect_window_blur !== undefined
            ? policy.detect_window_blur !== false
            : policy.detect_tab_switch !== false);
    case "fullscreen_exit":
      return policy.detect_fullscreen_exit !== false;
    case "fullscreen_denied":
      return false;
    case "screenshot":
      return isScreenshotDetectionEnabled(policy);
    case "ip_change":
      return policy.detect_ip_change !== false;
    case "split_screen":
      return policy.detect_split_screen !== false;
    default:
      return false;
  }
}

export function canResumeStudent(input: {
  studentStatus: string;
  examStatus: string;
  endTime: Date | null;
  now?: Date;
}): boolean {
  const eligibleStudentStatus = ["waiting", "accepted", "active", "disconnected"].includes(input.studentStatus);
  const eligibleExamStatus = ["draft", "active"].includes(input.examStatus);
  const timeExpired = !!input.endTime && input.endTime.getTime() < (input.now ?? new Date()).getTime();
  return eligibleStudentStatus && eligibleExamStatus && !timeExpired;
}

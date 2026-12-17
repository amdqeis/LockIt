import crypto from "crypto";
import type { Prisma } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";

export const BROWSER_IDENTITY_COOKIE = "studentBrowser";
export const BROWSER_IDENTITY_TTL_SECONDS = 60 * 60 * 24 * 180;

export function hashBrowserToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export async function findBrowserIdentity(req: NextRequest) {
  const token = req.cookies.get(BROWSER_IDENTITY_COOKIE)?.value;
  if (!token) return null;

  const identity = await prisma.browserIdentity.findUnique({
    where: { tokenHash: hashBrowserToken(token) },
    select: { id: true, expiresAt: true, lastStudentName: true, lastStudentNisn: true },
  });

  if (!identity || identity.expiresAt.getTime() <= Date.now()) return null;
  return identity;
}

export async function associateStudentWithBrowser(
  req: NextRequest,
  studentId: string,
  response: NextResponse,
  studentName?: string,
  studentNisn?: string
): Promise<void> {
  const existingIdentity = await findBrowserIdentity(req);
  const token = await prisma.$transaction((tx) =>
    linkStudentToBrowser(tx, existingIdentity?.id, studentId, studentName, studentNisn));
  setBrowserIdentityCookie(response, token);
}

export async function linkStudentToBrowser(
  tx: Prisma.TransactionClient,
  browserId: string | undefined,
  studentId: string,
  studentName?: string,
  studentNisn?: string,
): Promise<string | undefined> {
  if (browserId) {
    await tx.browserStudent.upsert({
      where: { browserId_studentId: { browserId, studentId } },
      create: { browserId, studentId },
      update: {},
    });
    if (studentName || studentNisn) {
      await tx.browserIdentity.update({
        where: { id: browserId },
        data: {
          ...(studentName ? { lastStudentName: studentName } : {}),
          ...(studentNisn ? { lastStudentNisn: studentNisn } : {}),
        },
      });
    }
    return undefined;
  }

  const token = crypto.randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + BROWSER_IDENTITY_TTL_SECONDS * 1000);
  await tx.browserIdentity.create({
    data: {
      tokenHash: hashBrowserToken(token),
      expiresAt,
      lastStudentName: studentName || null,
      lastStudentNisn: studentNisn || null,
      students: { create: { studentId } },
    },
  });
  return token;
}

export function setBrowserIdentityCookie(response: NextResponse, token: string | undefined) {
  if (!token) return;
  response.cookies.set(BROWSER_IDENTITY_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    path: "/",
    maxAge: BROWSER_IDENTITY_TTL_SECONDS,
  });
}

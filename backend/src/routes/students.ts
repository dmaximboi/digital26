import { Router } from "express";
import { z } from "zod";
import { AssessmentKind, ProgrammeType, StudentStatus } from "@prisma/client";
import { prisma } from "../db/prisma.js";
import { requireAuth, requireAdmin, requireAdminWrite } from "../middleware/requireAuth.js";
import type { AuthedRequest } from "../middleware/requireAuth.js";
import { compressAndStoreStudentPhoto } from "../lib/studentPhoto.js";
import { authLimiter, otpLimiter } from "../middleware/security.js";
import { sendStudentDecisionEmail } from "../lib/mail.js";
import { writeAudit } from "../lib/audit.js";
import { cacheDelPattern } from "../lib/cache.js";
import { isSafeHttpUrl } from "../lib/safeUrl.js";
import { publicPhotoUrl } from "../lib/studentRecord.js";
import { programmeLabel, programmeWeeks, PROGRAMME_CODES } from "../lib/programme.js";
import multer from "multer";
import path from "node:path";
import { mkdirSync } from "node:fs";
import { env } from "../config/env.js";

function studentDashboardUrl(): string {
  const base = (env.PUBLIC_SITE_URL || env.APP_URL || "https://www.digital26.online").replace(/\/$/, "");
  return `${base}/dashboard`;
}

export const studentsRouter = Router();

const uploadDir = path.resolve(
  env.UPLOAD_DIR || path.resolve(process.cwd(), "uploads"),
  "students",
);
mkdirSync(uploadDir, { recursive: true });

const photoUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadDir),
    filename: (_req, file, cb) => {
      const safe = file.originalname.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
      cb(null, `${Date.now()}-${safe}`);
    },
  }),
  limits: { fileSize: 3 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const allowed = ["image/jpeg", "image/png", "image/webp"];
    if (!allowed.includes(file.mimetype)) {
      cb(new Error("Only JPEG, PNG, or WebP images are allowed"));
      return;
    }
    cb(null, true);
  },
});

// Apply OTP endpoint kept for older clients; Google sign-in already proves email ownership.
studentsRouter.post(
  "/student/apply/otp",
  otpLimiter,
  requireAuth,
  async (req: AuthedRequest, res) => {
    try {
      const email = req.userEmail;
      if (!email) {
        res.status(400).json({ error: "Email not found" });
        return;
      }

      const existing = await prisma.studentProfile.findUnique({
        where: { userId: req.userId! },
      });
      if (existing) {
        res.status(409).json({ error: "You have already submitted an application" });
        return;
      }

      // Prefer Google-verified email - no inbox delivery required to continue apply.
      res.json({
        ok: true,
        skipped: true,
        message: "Email already verified with Google. You can submit your application.",
      });
    } catch (err) {
      console.error("[student.apply.otp]", err);
      res.status(500).json({ error: "Could not verify email status" });
    }
  },
);

const optionalText = (min: number, max: number) =>
  z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.string().min(min).max(max).optional(),
  );

const applySchema = z.object({
  fullName: z.string().min(2).max(120),
  phone: z.string().min(5).max(32),
  parentPhone: optionalText(5, 32),
  address: optionalText(5, 500),
  programme: z.nativeEnum(ProgrammeType),
  classMode: z.enum(["PHYSICAL", "ONLINE"]).default("PHYSICAL"),
  // Optional for backward compatibility; ignored (Google auth already verified email).
  otpCode: z.string().regex(/^\d{6}$/).optional(),
});

studentsRouter.post(
  "/student/apply",
  authLimiter,
  requireAuth,
  (req, res, next) => {
    photoUpload.single("photo")(req, res, (err: unknown) => {
      if (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : "Photo upload failed" });
        return;
      }
      next();
    });
  },
  async (req: AuthedRequest, res) => {
    try {
      const parsed = applySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: "Invalid application data. Make sure all required fields are filled." });
        return;
      }

      const existing = await prisma.studentProfile.findUnique({
        where: { userId: req.userId! },
      });
      if (existing) {
        res.status(409).json({ error: "You have already submitted an application", status: existing.status });
        return;
      }

      const photoFile = req.file;
      if (!photoFile) {
        res.status(400).json({ error: "A passport/portrait photo is required" });
        return;
      }

      // Email ownership is already proven by Google Sign-In (requireAuth + googleId).
      if (!req.userEmail) {
        res.status(400).json({ error: "Signed-in email is required" });
        return;
      }

      const stored = await compressAndStoreStudentPhoto(photoFile.path, uploadDir);
      const data = parsed.data;

      const profile = await prisma.studentProfile.create({
        data: {
          userId: req.userId!,
          fullName: data.fullName.trim(),
          phone: data.phone.trim(),
          photoUrl: stored.publicPath,
          parentPhone: data.parentPhone?.trim() || null,
          address: data.address?.trim() || null,
          programme: data.programme,
          classMode: data.classMode as "PHYSICAL" | "ONLINE",
        },
      });

      res.status(201).json({
        ok: true,
          status: profile.status,
          message: "Application submitted. Pay the $3 registration fee to unlock class.",
      });
    } catch (err) {
      console.error("[student.apply]", err);
      res.status(500).json({ error: "Failed to submit application" });
    }
  },
);

studentsRouter.get("/student/me", requireAuth, async (req: AuthedRequest, res) => {
  try {
    const profile = await prisma.studentProfile.findUnique({
      where: { userId: req.userId! },
      select: {
        id: true, fullName: true, phone: true, photoUrl: true,
        parentPhone: true, address: true, programme: true,
        customMonths: true, classMode: true,
        status: true, rejectionNote: true, startDate: true,
        registrationPaidAt: true,
        createdAt: true,
      },
    });

    res.json({
      profile: profile
        ? {
            ...profile,
            registrationPaid: Boolean(profile.registrationPaidAt),
          }
        : null,
    });
  } catch (err) {
    console.error("[student.me]", err);
    res.json({ profile: null });
  }
});

studentsRouter.get("/student/records", requireAuth, async (req: AuthedRequest, res) => {
  try {
    const profile = await prisma.studentProfile.findUnique({
      where: { userId: req.userId! },
      select: {
        id: true,
        fullName: true,
        photoUrl: true,
        certificates: {
          orderBy: { issueDate: "desc" },
          select: {
            id: true,
            publicId: true,
            type: true,
            course: true,
            issueDate: true,
            status: true,
            photoUrl: true,
            pdfUrl: true,
          },
        },
        assessments: {
          orderBy: [{ takenAt: "desc" }, { createdAt: "desc" }],
          select: {
            id: true,
            kind: true,
            title: true,
            score: true,
            maxScore: true,
            notes: true,
            takenAt: true,
          },
        },
      },
    });

    if (!profile) {
      res.status(404).json({ error: "Student profile not found" });
      return;
    }

    // Submitted papers without a grade-linked StudentAssessment must still appear
    // so students can see that their work was received and is awaiting marking.
    const unlinkedExamSessions = await prisma.examSession.findMany({
      where: {
        studentProfileId: profile.id,
        status: { in: ["SUBMITTED", "GRADED"] },
        assessmentId: null,
      },
      orderBy: [{ submittedAt: "desc" }, { startedAt: "desc" }],
      select: {
        id: true,
        status: true,
        score: true,
        maxScore: true,
        feedback: true,
        submittedAt: true,
        startedAt: true,
        examination: { select: { title: true } },
      },
    });

    const assessmentItems: Array<{
      id: string;
      title: string;
      kind: AssessmentKind;
      score: string | null;
      maxScore: string | null;
      notes: string | null;
      takenAt: Date | null;
      status: string;
    }> = profile.assessments.map((item) => ({
      id: item.id,
      title: item.title,
      kind: item.kind,
      score: item.score,
      maxScore: item.maxScore,
      notes: item.notes,
      takenAt: item.takenAt,
      status: item.score !== null ? "GRADED" : "PUBLISHED",
    }));

    for (const session of unlinkedExamSessions) {
      assessmentItems.push({
        id: session.id,
        title: session.examination.title,
        kind: AssessmentKind.EXAMINATION,
        score: session.score,
        maxScore: session.maxScore,
        notes: session.feedback,
        takenAt: session.submittedAt ?? session.startedAt,
        status: session.status === "GRADED" ? "GRADED" : "AWAITING_GRADE",
      });
    }

    const certificates = profile.certificates.map((certificate) => ({
      ...certificate,
      photoUrl: publicPhotoUrl(certificate.photoUrl || profile.photoUrl, {
        width: 480,
        allowInvalid: true,
      }),
    }));

    res.json({
      student: {
        id: profile.id,
        fullName: profile.fullName,
        photoUrl: publicPhotoUrl(profile.photoUrl, { width: 240, allowInvalid: true }),
      },
      certificates,
      assessments: {
        performance: assessmentItems.filter((item) => item.kind === AssessmentKind.PERFORMANCE)
          .sort((a, b) => (b.takenAt?.getTime() ?? 0) - (a.takenAt?.getTime() ?? 0)),
        tests: assessmentItems.filter((item) => item.kind === AssessmentKind.TEST)
          .sort((a, b) => (b.takenAt?.getTime() ?? 0) - (a.takenAt?.getTime() ?? 0)),
        examinations: assessmentItems.filter((item) => item.kind === AssessmentKind.EXAMINATION)
          .sort((a, b) => (b.takenAt?.getTime() ?? 0) - (a.takenAt?.getTime() ?? 0)),
      },
    });
  } catch (err) {
    console.error("[student.records]", err);
    res.status(500).json({ error: "Failed to load certificates and assessments" });
  }
});

studentsRouter.get("/student/messages", requireAuth, async (req: AuthedRequest, res) => {
  try {
    const profile = await prisma.studentProfile.findUnique({
      where: { userId: req.userId! },
    });
    if (!profile) {
      res.json({ messages: [] });
      return;
    }

    const messages = await prisma.studentMessage.findMany({
      where: { profileId: profile.id },
      orderBy: { createdAt: "asc" },
      take: 100,
    });

    res.json({ messages });
  } catch (err) {
    console.error("[student.messages]", err);
    res.json({ messages: [] });
  }
});

studentsRouter.post("/student/messages", authLimiter, requireAuth, async (req: AuthedRequest, res) => {
  try {
    const profile = await prisma.studentProfile.findUnique({
      where: { userId: req.userId! },
    });
    if (!profile) {
      res.status(404).json({ error: "No profile found" });
      return;
    }

    const body = typeof req.body?.body === "string" ? req.body.body.trim() : "";
    if (!body || body.length > 500) {
      res.status(400).json({ error: "Message required (max 500 chars)" });
      return;
    }

    const msg = await prisma.studentMessage.create({
      data: { profileId: profile.id, fromAdmin: false, body },
    });

    res.status(201).json(msg);
  } catch (err) {
    console.error("[student.messages.post]", err);
    res.status(500).json({ error: "Failed to send message" });
  }
});

studentsRouter.post("/student/attendance", authLimiter, requireAuth, async (req: AuthedRequest, res) => {
  try {
    const profile = await prisma.studentProfile.findUnique({
      where: { userId: req.userId! },
    });
    if (!profile || profile.status !== StudentStatus.APPROVED || !profile.registrationPaidAt) {
      res.status(403).json({
        error: "Pay the $3 registration fee to sign attendance",
      });
      return;
    }
    if (!profile.startDate) {
      res.status(400).json({ error: "Programme start date not set yet. Contact admin." });
      return;
    }

    const totalWeeks = programmeWeeks(profile.programme, profile.customMonths);
    const currentWeek = calendarWeekNumber(profile.startDate);

    if (currentWeek < 1) {
      res.status(400).json({ error: "Programme has not started yet" });
      return;
    }
    if (currentWeek > totalWeeks) {
      res.status(400).json({ error: "Programme has ended" });
      return;
    }

    const existing = await prisma.attendance.findUnique({
      where: { profileId_weekNumber: { profileId: profile.id, weekNumber: currentWeek } },
    });
    if (existing) {
      res.json({ ok: true, alreadySigned: true, weekNumber: currentWeek, signedAt: existing.signedAt });
      return;
    }

    const record = await prisma.attendance.create({
      data: {
        userId: req.userId!,
        profileId: profile.id,
        weekNumber: currentWeek,
      },
    });

    res.status(201).json({ ok: true, alreadySigned: false, weekNumber: currentWeek, signedAt: record.signedAt });
  } catch (err) {
    console.error("[student.attendance]", err);
    res.status(500).json({ error: "Failed to sign attendance" });
  }
});

studentsRouter.get("/student/attendance", requireAuth, async (req: AuthedRequest, res) => {
  try {
    const profile = await prisma.studentProfile.findUnique({
      where: { userId: req.userId! },
    });
    if (!profile) {
      res.json({ records: [], totalWeeks: 0, currentWeek: 0 });
      return;
    }

    const totalWeeks = programmeWeeks(profile.programme, profile.customMonths);
    let currentWeek = 0;
    if (profile.startDate) {
      currentWeek = Math.max(1, calendarWeekNumber(profile.startDate));
    }

    const records = await prisma.attendance.findMany({
      where: { profileId: profile.id },
      orderBy: { weekNumber: "asc" },
      select: { weekNumber: true, signedAt: true },
    });

    res.json({ records, totalWeeks, currentWeek, startDate: profile.startDate });
  } catch (err) {
    console.error("[student.attendance.list]", err);
    res.json({ records: [], totalWeeks: 0, currentWeek: 0 });
  }
});

const CHAT_LIMIT = 10;
const CHAT_WINDOW_MS = 24 * 60 * 60 * 1000;

const chatSchema = z.object({ body: z.string().min(1).max(500) });

studentsRouter.post("/student/chat", authLimiter, requireAuth, async (req: AuthedRequest, res) => {
  try {
    const isAdmin = req.userRole === "ADMIN" || req.userRole === "READONLY";
    if (req.userRole === "READONLY") {
      res.status(403).json({ error: "Read-only admins cannot post to class chat" });
      return;
    }
    if (!isAdmin) {
      const profile = await prisma.studentProfile.findUnique({
        where: { userId: req.userId! },
      });
      if (!profile || profile.status !== StudentStatus.APPROVED || !profile.registrationPaidAt) {
        res.status(403).json({
          error: "Pay the $3 registration fee to use class chat",
        });
        return;
      }
    }

    const parsed = chatSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Message body required (max 500 chars)" });
      return;
    }

    if (!isAdmin) {
      const windowStart = new Date(Date.now() - CHAT_WINDOW_MS);
      const recentCount = await prisma.chatMessage.count({
        where: { userId: req.userId!, createdAt: { gte: windowStart } },
      });

      if (recentCount >= CHAT_LIMIT) {
        res.status(429).json({
          error: `Message limit reached (${CHAT_LIMIT} per 24 hours). Try again later.`,
          remaining: 0,
        });
        return;
      }
    }

    const msg = await prisma.chatMessage.create({
      data: { userId: req.userId!, body: parsed.data.body.trim() },
      select: { id: true, body: true, createdAt: true },
    });

    res.status(201).json(msg);
  } catch (err) {
    console.error("[student.chat.post]", err);
    res.status(500).json({ error: "Failed to send message" });
  }
});

studentsRouter.get("/student/chat", requireAuth, async (req: AuthedRequest, res) => {
  try {
    const isAdmin = req.userRole === "ADMIN" || req.userRole === "READONLY";
    if (!isAdmin) {
      const profile = await prisma.studentProfile.findUnique({ where: { userId: req.userId! } });
      if (!profile || profile.status !== StudentStatus.APPROVED || !profile.registrationPaidAt) {
        res.status(403).json({
          error: "Pay the $3 registration fee to view class chat",
        });
        return;
      }
    }

    const cursor = typeof req.query.before === "string" ? req.query.before : undefined;
    const messages = await prisma.chatMessage.findMany({
      where: cursor ? { createdAt: { lt: new Date(cursor) } } : undefined,
      orderBy: { createdAt: "desc" },
      take: 50,
      select: {
        id: true, body: true, createdAt: true,
        user: { select: { id: true, name: true, avatarUrl: true, role: true } },
      },
    });

    let remaining = CHAT_LIMIT;
    if (!isAdmin) {
      const windowStart = new Date(Date.now() - CHAT_WINDOW_MS);
      const myCount = await prisma.chatMessage.count({
        where: { userId: req.userId!, createdAt: { gte: windowStart } },
      });
      remaining = Math.max(0, CHAT_LIMIT - myCount);
    }

    res.json({ messages: messages.reverse(), remaining });
  } catch (err) {
    console.error("[student.chat.list]", err);
    res.json({ messages: [], remaining: 0 });
  }
});

studentsRouter.get("/ops/students", requireAdmin, async (_req, res) => {
  try {
    const students = await prisma.studentProfile.findMany({
      include: {
        user: { select: { id: true, email: true, name: true, avatarUrl: true } },
        _count: { select: { attendance: true, messages: true } },
      },
      orderBy: { createdAt: "desc" },
      take: 200,
    });

    res.json({
      items: students.map((s) => ({
        id: s.id,
        userId: s.userId,
        fullName: s.fullName,
        phone: s.phone,
        photoUrl: s.photoUrl,
        parentPhone: s.parentPhone,
        address: s.address,
        programme: s.programme,
        customMonths: s.customMonths,
        classMode: s.classMode,
        status: s.status,
        startDate: s.startDate,
        registrationPaidAt: s.registrationPaidAt,
        registrationPaid: Boolean(s.registrationPaidAt),
        reviewedAt: s.reviewedAt,
        reviewedBy: s.reviewedBy,
        rejectionNote: s.rejectionNote,
        createdAt: s.createdAt,
        attendanceCount: s._count.attendance,
        messageCount: s._count.messages,
        user: s.user,
      })),
    });
  } catch (err) {
    console.error("[ops.students]", err);
    res.status(500).json({ error: "Failed to load students" });
  }
});

studentsRouter.post("/ops/students/:id/approve", authLimiter, requireAdminWrite, async (req: AuthedRequest, res) => {
  try {
    const id = String(req.params.id);
    const profile = await prisma.studentProfile.findUnique({
      where: { id },
      include: { user: { select: { email: true } } },
    });
    if (!profile) {
      res.status(404).json({ error: "Student not found" });
      return;
    }

    const startDate = new Date();
    await prisma.studentProfile.update({
      where: { id },
      data: {
        status: StudentStatus.APPROVED,
        reviewedAt: new Date(),
        reviewedBy: req.userEmail,
        startDate,
        rejectionNote: null,
      },
    });

    await writeAudit({ adminEmail: req.userEmail!, action: "student.approve", targetId: id });

    void sendStudentDecisionEmail({
      to: profile.user.email,
      fullName: profile.fullName,
      decision: "approved",
      programmeLabel: programmeLabel(profile.programme, profile.customMonths),
      dashboardUrl: studentDashboardUrl(),
    }).catch((err) => console.error("[ops.students.approve.email]", err));

    res.json({ ok: true, status: "APPROVED", startDate });
  } catch (err) {
    console.error("[ops.students.approve]", err);
    res.status(500).json({ error: "Failed to approve student" });
  }
});

studentsRouter.post("/ops/students/:id/reject", authLimiter, requireAdminWrite, async (req: AuthedRequest, res) => {
  try {
    const id = String(req.params.id);
    const note = typeof req.body?.note === "string" ? req.body.note.trim() : null;
    const profile = await prisma.studentProfile.findUnique({
      where: { id },
      include: { user: { select: { email: true } } },
    });
    if (!profile) {
      res.status(404).json({ error: "Student not found" });
      return;
    }

    await prisma.studentProfile.update({
      where: { id },
      data: {
        status: StudentStatus.REJECTED,
        reviewedAt: new Date(),
        reviewedBy: req.userEmail,
        rejectionNote: note,
      },
    });

    await writeAudit({ adminEmail: req.userEmail!, action: "student.reject", targetId: id });

    void sendStudentDecisionEmail({
      to: profile.user.email,
      fullName: profile.fullName,
      decision: "rejected",
      programmeLabel: programmeLabel(profile.programme, profile.customMonths),
      rejectionNote: note,
      dashboardUrl: studentDashboardUrl(),
    }).catch((err) => console.error("[ops.students.reject.email]", err));

    res.json({ ok: true, status: "REJECTED" });
  } catch (err) {
    console.error("[ops.students.reject]", err);
    res.status(500).json({ error: "Failed to reject student" });
  }
});

studentsRouter.post("/ops/students/:id/reconsider", authLimiter, requireAdminWrite, async (req: AuthedRequest, res) => {
  try {
    const id = String(req.params.id);
    const profile = await prisma.studentProfile.findUnique({ where: { id } });
    if (!profile) {
      res.status(404).json({ error: "Student not found" });
      return;
    }

    await prisma.studentProfile.update({
      where: { id },
      data: {
        status: StudentStatus.PENDING,
        reviewedAt: null,
        reviewedBy: null,
        rejectionNote: null,
      },
    });

    await writeAudit({ adminEmail: req.userEmail!, action: "student.reconsider", targetId: id });

    res.json({ ok: true, status: "PENDING" });
  } catch (err) {
    console.error("[ops.students.reconsider]", err);
    res.status(500).json({ error: "Failed to reconsider student" });
  }
});

studentsRouter.post("/ops/students/:id/revoke", authLimiter, requireAdminWrite, async (req: AuthedRequest, res) => {
  try {
    const id = String(req.params.id);
    const profile = await prisma.studentProfile.findUnique({ where: { id } });
    if (!profile) {
      res.status(404).json({ error: "Student not found" });
      return;
    }

    await prisma.studentProfile.update({
      where: { id },
      data: {
        status: StudentStatus.PENDING,
        reviewedAt: new Date(),
        reviewedBy: req.userEmail,
        startDate: null,
      },
    });

    await writeAudit({ adminEmail: req.userEmail!, action: "student.revoke", targetId: id });

    res.json({ ok: true, status: "PENDING" });
  } catch (err) {
    console.error("[ops.students.revoke]", err);
    res.status(500).json({ error: "Failed to revoke student" });
  }
});

studentsRouter.post("/ops/students/:id/update-programme", authLimiter, requireAdminWrite, async (req: AuthedRequest, res) => {
  try {
    const id = String(req.params.id);
    const { programme, customMonths } = req.body ?? {};
    const profile = await prisma.studentProfile.findUnique({ where: { id } });
    if (!profile) {
      res.status(404).json({ error: "Student not found" });
      return;
    }

    if (!PROGRAMME_CODES.includes(programme as (typeof PROGRAMME_CODES)[number])) {
      res.status(400).json({ error: "Invalid programme type" });
      return;
    }

    const months = programme === "CUSTOM" ? Number(customMonths) || null : null;

    await prisma.studentProfile.update({
      where: { id },
      data: { programme, customMonths: months },
    });

    await writeAudit({
      adminEmail: req.userEmail!,
      action: "student.update_programme",
      targetId: id,
      metadata: { programme, customMonths: months },
    });

    res.json({ ok: true, programme, customMonths: months });
  } catch (err) {
    console.error("[ops.students.update-programme]", err);
    res.status(500).json({ error: "Failed to update programme" });
  }
});

studentsRouter.get("/ops/students/:id/messages", requireAdmin, async (req, res) => {
  try {
    const id = String(req.params.id);
    const messages = await prisma.studentMessage.findMany({
      where: { profileId: id },
      orderBy: { createdAt: "asc" },
      take: 200,
    });
    res.json({ messages });
  } catch (err) {
    console.error("[ops.students.messages]", err);
    res.json({ messages: [] });
  }
});

studentsRouter.post("/ops/students/:id/messages", authLimiter, requireAdminWrite, async (req: AuthedRequest, res) => {
  try {
    const id = String(req.params.id);
    const body = typeof req.body?.body === "string" ? req.body.body.trim() : "";
    if (!body || body.length > 500) {
      res.status(400).json({ error: "Message required (max 500 chars)" });
      return;
    }

    const profile = await prisma.studentProfile.findUnique({ where: { id } });
    if (!profile) {
      res.status(404).json({ error: "Student not found" });
      return;
    }

    const msg = await prisma.studentMessage.create({
      data: { profileId: id, fromAdmin: true, body },
    });

    res.status(201).json(msg);
  } catch (err) {
    console.error("[ops.students.messages.post]", err);
    res.status(500).json({ error: "Failed to send message" });
  }
});

studentsRouter.get("/ops/students/:id/attendance", requireAdmin, async (req, res) => {
  try {
    const id = String(req.params.id);
    const profile = await prisma.studentProfile.findUnique({
      where: { id },
      select: { id: true, fullName: true, programme: true, customMonths: true, startDate: true },
    });
    if (!profile) {
      res.status(404).json({ error: "Student not found" });
      return;
    }

    const records = await prisma.attendance.findMany({
      where: { profileId: profile.id },
      orderBy: { weekNumber: "asc" },
      select: { weekNumber: true, signedAt: true },
    });

    const totalWeeks = programmeWeeks(profile.programme, profile.customMonths);
    res.json({ student: profile, records, totalWeeks });
  } catch (err) {
    console.error("[ops.students.attendance]", err);
    res.status(500).json({ error: "Failed to load attendance" });
  }
});

const httpUrl = z
  .string()
  .trim()
  .max(500)
  .refine(isSafeHttpUrl, "Use a normal https:// link (no login URLs or local addresses)");

const optionalDate = z
  .union([z.string().regex(/^\d{4}-\d{2}-\d{2}$/), z.literal("")])
  .optional()
  .transform((v) => (v ? new Date(`${v}T12:00:00.000Z`) : null));

function parseOptionalDate(raw: unknown): Date | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || raw === "") return null;
  const parsed = optionalDate.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

async function loadStudentRecord(id: string) {
  const profile = await prisma.studentProfile.findUnique({
    where: { id },
    include: {
      user: { select: { email: true, name: true } },
      projects: { orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }] },
      credentials: { orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }] },
      assessments: { orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }] },
      certificates: {
        where: { publicId: { not: null } },
        select: {
          publicId: true,
          type: true,
          course: true,
          issueDate: true,
          status: true,
        },
        orderBy: { issueDate: "desc" },
      },
    },
  });
  return profile;
}

function serializeRecord(profile: NonNullable<Awaited<ReturnType<typeof loadStudentRecord>>>) {
  return {
    student: {
      id: profile.id,
      fullName: profile.fullName,
      email: profile.user.email,
      photoUrl: publicPhotoUrl(profile.photoUrl, { width: 320, allowInvalid: true }),
      programme: profile.programme,
      programmeLabel: programmeLabel(profile.programme, profile.customMonths),
      classMode: profile.classMode,
      headline: profile.headline,
      directorComment: profile.directorComment,
      status: profile.status,
    },
    projects: profile.projects,
    credentials: profile.credentials,
    assessments: profile.assessments,
    certificates: profile.certificates.filter((c) => c.publicId),
  };
}

studentsRouter.get("/ops/students/:id/record", requireAdmin, async (req, res) => {
  try {
    const profile = await loadStudentRecord(String(req.params.id));
    if (!profile) {
      res.status(404).json({ error: "Student not found" });
      return;
    }
    res.json(serializeRecord(profile));
  } catch (err) {
    console.error("[ops.students.record.get]", err);
    res.status(500).json({ error: "Failed to load student record" });
  }
});

const recordMetaSchema = z.object({
  headline: z.string().max(200).optional().nullable(),
  directorComment: z.string().max(4000).optional().nullable(),
});

studentsRouter.post(
  "/ops/students/:id/record",
  authLimiter,
  requireAdminWrite,
  async (req: AuthedRequest, res) => {
    try {
      const id = String(req.params.id);
      const parsed = recordMetaSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: "Invalid profile fields" });
        return;
      }
      const existing = await prisma.studentProfile.findUnique({ where: { id }, select: { id: true } });
      if (!existing) {
        res.status(404).json({ error: "Student not found" });
        return;
      }
      await prisma.studentProfile.update({
        where: { id },
        data: {
          headline: parsed.data.headline?.trim() || null,
          directorComment: parsed.data.directorComment?.trim() || null,
        },
      });
      cacheDelPattern("cert:");
      await writeAudit({
        adminEmail: req.userEmail!,
        action: "student.record.update",
        targetId: id,
      });
      const profile = await loadStudentRecord(id);
      res.json(serializeRecord(profile!));
    } catch (err) {
      console.error("[ops.students.record.post]", err);
      res.status(500).json({ error: "Failed to save student record" });
    }
  },
);

const projectSchema = z.object({
  title: z.string().trim().min(2).max(160),
  url: httpUrl,
  description: z.string().max(1000).optional().nullable(),
  completedAt: z.string().optional().nullable(),
  sortOrder: z.coerce.number().int().min(0).max(999).optional(),
});

studentsRouter.post(
  "/ops/students/:id/projects",
  authLimiter,
  requireAdminWrite,
  async (req: AuthedRequest, res) => {
    try {
      const id = String(req.params.id);
      const parsed = projectSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: "Add a project title and http(s) link" });
        return;
      }
      const existing = await prisma.studentProfile.findUnique({ where: { id }, select: { id: true } });
      if (!existing) {
        res.status(404).json({ error: "Student not found" });
        return;
      }
      const count = await prisma.studentProject.count({ where: { studentProfileId: id } });
      await prisma.studentProject.create({
        data: {
          studentProfileId: id,
          title: parsed.data.title,
          url: parsed.data.url,
          description: parsed.data.description?.trim() || null,
          completedAt: parseOptionalDate(parsed.data.completedAt) ?? null,
          sortOrder: parsed.data.sortOrder ?? count,
        },
      });
      cacheDelPattern("cert:");
      const profile = await loadStudentRecord(id);
      res.status(201).json(serializeRecord(profile!));
    } catch (err) {
      console.error("[ops.students.projects.post]", err);
      res.status(500).json({ error: "Failed to add project" });
    }
  },
);

studentsRouter.post(
  "/ops/students/:id/projects/:itemId/delete",
  authLimiter,
  requireAdminWrite,
  async (req: AuthedRequest, res) => {
    try {
      const id = String(req.params.id);
      const itemId = String(req.params.itemId);
      await prisma.studentProject.deleteMany({ where: { id: itemId, studentProfileId: id } });
      cacheDelPattern("cert:");
      const profile = await loadStudentRecord(id);
      if (!profile) {
        res.status(404).json({ error: "Student not found" });
        return;
      }
      res.json(serializeRecord(profile));
    } catch (err) {
      console.error("[ops.students.projects.delete]", err);
      res.status(500).json({ error: "Failed to remove project" });
    }
  },
);

const credentialSchema = z.object({
  title: z.string().trim().min(2).max(160),
  url: httpUrl,
  issuer: z.string().max(120).optional().nullable(),
  earnedAt: z.string().optional().nullable(),
  sortOrder: z.coerce.number().int().min(0).max(999).optional(),
});

studentsRouter.post(
  "/ops/students/:id/credentials",
  authLimiter,
  requireAdminWrite,
  async (req: AuthedRequest, res) => {
    try {
      const id = String(req.params.id);
      const parsed = credentialSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: "Add a credential title and http(s) link" });
        return;
      }
      const existing = await prisma.studentProfile.findUnique({ where: { id }, select: { id: true } });
      if (!existing) {
        res.status(404).json({ error: "Student not found" });
        return;
      }
      const count = await prisma.studentCredential.count({ where: { studentProfileId: id } });
      await prisma.studentCredential.create({
        data: {
          studentProfileId: id,
          title: parsed.data.title,
          url: parsed.data.url,
          issuer: parsed.data.issuer?.trim() || null,
          earnedAt: parseOptionalDate(parsed.data.earnedAt) ?? null,
          sortOrder: parsed.data.sortOrder ?? count,
        },
      });
      cacheDelPattern("cert:");
      const profile = await loadStudentRecord(id);
      res.status(201).json(serializeRecord(profile!));
    } catch (err) {
      console.error("[ops.students.credentials.post]", err);
      res.status(500).json({ error: "Failed to add credential" });
    }
  },
);

studentsRouter.post(
  "/ops/students/:id/credentials/:itemId/delete",
  authLimiter,
  requireAdminWrite,
  async (req: AuthedRequest, res) => {
    try {
      const id = String(req.params.id);
      const itemId = String(req.params.itemId);
      await prisma.studentCredential.deleteMany({ where: { id: itemId, studentProfileId: id } });
      cacheDelPattern("cert:");
      const profile = await loadStudentRecord(id);
      if (!profile) {
        res.status(404).json({ error: "Student not found" });
        return;
      }
      res.json(serializeRecord(profile));
    } catch (err) {
      console.error("[ops.students.credentials.delete]", err);
      res.status(500).json({ error: "Failed to remove credential" });
    }
  },
);

const assessmentSchema = z.object({
  kind: z.nativeEnum(AssessmentKind),
  title: z.string().trim().min(2).max(160),
  score: z.string().max(40).optional().nullable(),
  maxScore: z.string().max(40).optional().nullable(),
  notes: z.string().max(2000).optional().nullable(),
  takenAt: z.string().optional().nullable(),
  sortOrder: z.coerce.number().int().min(0).max(999).optional(),
});

studentsRouter.post(
  "/ops/students/:id/assessments",
  authLimiter,
  requireAdminWrite,
  async (req: AuthedRequest, res) => {
    try {
      const id = String(req.params.id);
      const parsed = assessmentSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: "Add an assessment title and type" });
        return;
      }
      const existing = await prisma.studentProfile.findUnique({ where: { id }, select: { id: true } });
      if (!existing) {
        res.status(404).json({ error: "Student not found" });
        return;
      }
      const count = await prisma.studentAssessment.count({
        where: { studentProfileId: id, kind: parsed.data.kind },
      });
      await prisma.studentAssessment.create({
        data: {
          studentProfileId: id,
          kind: parsed.data.kind,
          title: parsed.data.title,
          score: parsed.data.score?.trim() || null,
          maxScore: parsed.data.maxScore?.trim() || null,
          notes: parsed.data.notes?.trim() || null,
          takenAt: parseOptionalDate(parsed.data.takenAt) ?? null,
          sortOrder: parsed.data.sortOrder ?? count,
        },
      });
      cacheDelPattern("cert:");
      const profile = await loadStudentRecord(id);
      res.status(201).json(serializeRecord(profile!));
    } catch (err) {
      console.error("[ops.students.assessments.post]", err);
      res.status(500).json({ error: "Failed to add assessment" });
    }
  },
);

studentsRouter.post(
  "/ops/students/:id/assessments/:itemId/delete",
  authLimiter,
  requireAdminWrite,
  async (req: AuthedRequest, res) => {
    try {
      const id = String(req.params.id);
      const itemId = String(req.params.itemId);
      await prisma.studentAssessment.deleteMany({ where: { id: itemId, studentProfileId: id } });
      cacheDelPattern("cert:");
      const profile = await loadStudentRecord(id);
      if (!profile) {
        res.status(404).json({ error: "Student not found" });
        return;
      }
      res.json(serializeRecord(profile));
    } catch (err) {
      console.error("[ops.students.assessments.delete]", err);
      res.status(500).json({ error: "Failed to remove assessment" });
    }
  },
);

function startOfWeekMonday(d: Date): Date {
  const date = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const day = date.getDay();
  const diff = day === 0 ? -6 : 1 - day;
  date.setDate(date.getDate() + diff);
  date.setHours(0, 0, 0, 0);
  return date;
}

function calendarWeekNumber(startDate: Date, now = new Date()): number {
  const startWeek = startOfWeekMonday(startDate);
  const nowWeek = startOfWeekMonday(now);
  const diffMs = nowWeek.getTime() - startWeek.getTime();
  return Math.floor(diffMs / (7 * 24 * 60 * 60 * 1000)) + 1;
}

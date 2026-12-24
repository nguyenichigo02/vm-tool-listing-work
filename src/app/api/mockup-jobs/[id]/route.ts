import { NextResponse } from "next/server";
import { requireFeature } from "@/lib/auth/guards";
import { prisma } from "@/lib/db";
import { isTerminalMockupJobStatus } from "@/lib/mockup/job-sync";
import {
  MOCKUP_JOB_STALL_MESSAGE,
  shouldFailStalledMockupJob,
} from "@/lib/mockup/job-timeout";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { session, response } = await requireFeature("wizard");
  if (response) return response;

  const { id } = await params;

  const job = await prisma.mockupJob.findUnique({
    where: { id },
    include: {
      draft: {
        select: { tenantId: true },
      },
      draftDesign: {
        include: {
          design: true,
        },
      },
      design: true,
      images: {
        orderBy: { sortOrder: 'asc' }
      }
    }
  });

  if (!job || job.draft.tenantId !== session.tenantId) {
    return NextResponse.json({ error: "Job not found" }, { status: 404 });
  }

  if (
    shouldFailStalledMockupJob({
      status: job.status,
      totalImages: job.totalImages,
      createdAt: job.createdAt,
    })
  ) {
    await prisma.mockupJob.update({
      where: { id },
      data: {
        status: "failed",
        errorMessage: MOCKUP_JOB_STALL_MESSAGE,
      },
    });
    job.status = "failed";
    job.errorMessage = MOCKUP_JOB_STALL_MESSAGE;
  }

  const isFinished = job.totalImages > 0 && job.completedImages + job.failedImages >= job.totalImages;
  
  if (isFinished && !isTerminalMockupJobStatus(job.status)) {
    await prisma.mockupJob.update({
      where: { id },
      data: { status: job.failedImages > 0 ? "failed" : "completed" }
    });
    job.status = job.failedImages > 0 ? "failed" : "completed";
  }

  return NextResponse.json(job);
}

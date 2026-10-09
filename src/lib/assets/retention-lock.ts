import { Prisma } from "@prisma/client";

export async function lockWizardAssetRetention(
  tx: Prisma.TransactionClient,
  draftId: string,
): Promise<void> {
  await tx.$executeRaw(
    Prisma.sql`SELECT pg_advisory_xact_lock(hashtext('wizard-asset-retention'), hashtext(${draftId}))`,
  );
  await tx.$queryRaw(Prisma.sql`SELECT id FROM wizard_drafts WHERE id = ${draftId} FOR UPDATE`);
}

export async function lockDesignAssetRetention(
  tx: Prisma.TransactionClient,
  designIds: string[],
): Promise<void> {
  for (const designId of Array.from(new Set(designIds)).sort()) {
    await tx.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtext('listing-asset-retention'), hashtext(${designId}))`,
    );
  }
}

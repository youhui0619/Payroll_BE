import { Prisma } from '@prisma/client';
import { statutoryCatalog } from './data/catalog';

/**
 * Provision the reviewed statutory catalog for one company.
 *
 * This is intentionally idempotent: new catalog entries are added, while
 * existing company rules are left unchanged so a rerun cannot overwrite a
 * company-specific decision or retirement.
 *
 * FUTURE COMPANY-ONBOARDING HOOK:
 * Call provisionStatutoryRules(tx, company.id) inside the same transaction
 * that creates a new company. There is currently no runtime company-create
 * flow, so prisma/seed.ts is the only caller for now.
 */
export async function provisionStatutoryRules(
  tx: Prisma.TransactionClient,
  companyId: string,
) {
  for (const entry of statutoryCatalog) {
    await tx.statutoryRuleset.upsert({
      where: {
        companyId_scheme_category_version: {
          companyId,
          scheme: entry.scheme,
          category: entry.category,
          version: entry.version,
        },
      },
      create: {
        companyId,
        scheme: entry.scheme,
        category: entry.category,
        version: entry.version,
        effectiveFrom: new Date(`${entry.effectiveFrom}T00:00:00.000Z`),
        effectiveTo: entry.effectiveTo
          ? new Date(`${entry.effectiveTo}T00:00:00.000Z`)
          : null,
        sourceUrl: entry.sourceUrl,
        sourceSha256: entry.sourceSha256,
        parameters: {
          ...entry.parameters,
          provenance: {
            catalogKey: entry.key,
            checksumKind: entry.checksumKind,
            sourceArtifact: entry.sourceArtifact,
            supportingSources: entry.supportingSources ?? [],
            limitations: entry.limitations,
          },
        } as Prisma.InputJsonValue,
        active: true,
      },
      update: {},
    });
  }
}

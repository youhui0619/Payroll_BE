import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { fail } from '../common/domain';

export const NUMBERING_COUNTER_TYPES = {
  PAYSLIP: 'PAYSLIP',
  LEAVE: 'LEAVE',
  BASIC_SALARY: 'BASIC_SALARY',
  OVERTIME: 'OVERTIME',
  CLAIMS_ALLOWANCE: 'CLAIMS_ALLOWANCE',
  BONUS: 'BONUS',
  COMMISSION_INCENTIVES: 'COMMISSION_INCENTIVES',
} as const;

export type NumberingCounterType =
  (typeof NUMBERING_COUNTER_TYPES)[keyof typeof NUMBERING_COUNTER_TYPES];

export type NumberFormatTokens = Record<
  string,
  string | number | null | undefined
>;

@Injectable()
export class NumberingService {
  async next(
    tx: Prisma.TransactionClient,
    companyId: string,
    counterType: NumberingCounterType,
    scopeKey = 'GLOBAL',
  ) {
    const counter = await tx.companyNumberCounter.upsert({
      where: {
        companyId_counterType_scopeKey: {
          companyId,
          counterType,
          scopeKey,
        },
      },
      create: { companyId, counterType, scopeKey, currentValue: 1 },
      update: { currentValue: { increment: 1 } },
      select: { currentValue: true },
    });
    return String(counter.currentValue).padStart(4, '0');
  }

  format(template: string, tokens: NumberFormatTokens) {
    return template.replace(/\{([A-Z0-9_]+)\}/g, (full, key: string) => {
      if (!(key in tokens))
        fail(
          'NUMBER_FORMAT_TOKEN_UNSUPPORTED',
          `The number format token ${full} is not supported for this number.`,
          422,
        );
      return tokens[key] === null || tokens[key] === undefined
        ? ''
        : String(tokens[key]);
    });
  }

  async generate(input: {
    tx: Prisma.TransactionClient;
    companyId: string;
    counterType: NumberingCounterType;
    scopeKey?: string;
    format: string;
    tokens?: NumberFormatTokens;
  }) {
    const numbering = input.format.includes('{NUMBERING}')
      ? await this.next(
          input.tx,
          input.companyId,
          input.counterType,
          input.scopeKey,
        )
      : undefined;
    return this.format(input.format, {
      ...(input.tokens ?? {}),
      NUMBERING: numbering,
    });
  }
}
